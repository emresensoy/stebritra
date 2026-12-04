import { HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { DevicesService } from '../devices/devices.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { verifyDeviceSignature } from './entry-validation.js';
import { effectiveStatus } from './invoice-state.js';
import { DatahubRateLimits } from './rate-limits.js';
import { RelayAttemptsService } from './relay-attempts.js';
import { NetworkError, RelayerService } from './relayer.service.js';
import { walletPolicyRejection } from './results.js';

export const DECLINED_PREFIX = 'stebritra/declined/v1:';

/**
 * What the device signs to report a declined payment: the UTF-8 bytes
 * `"stebritra/declined/v1:" + invoiceId + ":" + counter` (counter in decimal, no padding; the
 * digest is their SHA-256). A Soroban authorization
 * payload is the SHA-256 of an XDR `HashIdPreimage`, which starts with a 4-byte envelope type
 * (`00 00 00 xx`), so this ASCII-prefixed preimage can never be one: the signature cannot
 * authorize a payment.
 */
export function declinedPreimage(invoiceId: string, counter: number): Buffer {
  return Buffer.from(`${DECLINED_PREFIX}${invoiceId}:${counter}`, 'utf8');
}

export interface DeclinedInput {
  invoiceId: string;
  counter: number;
  /** Hex of the 64-byte device signature. */
  signature: string;
}

export interface DeclinedAnswer {
  result: number;
  reason: string;
}

function httpError(status: HttpStatus, error: string): HttpException {
  return new HttpException({ error }, status);
}

/**
 * `POST /v1/data/declined` (gateway-api.md): the gateway's wallet preflight refused a quoted
 * payment, so nothing was signed or relayed. The service checks the device's signature over the
 * invoice id and press counter, re-runs the wallet's `preflight(payTo, amount)` itself and stores
 * a wallet policy refusal as a `RelayAttempt`, so the owner panel shows it as blocked. The invoice
 * is left as it is (it expires).
 */
@Injectable()
export class DeclinedService {
  private readonly log = new Logger(DeclinedService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly devices: DevicesService,
    private readonly relayer: RelayerService,
    private readonly attempts: RelayAttemptsService,
    private readonly limits: DatahubRateLimits,
  ) {}

  async report(input: DeclinedInput): Promise<DeclinedAnswer> {
    const inv = await this.prisma.invoice.findUnique({ where: { id: input.invoiceId } });
    if (!inv) throw httpError(HttpStatus.NOT_FOUND, 'unknown_invoice');
    const device = await this.devices.findByWallet(inv.walletId);
    if (!device) throw httpError(HttpStatus.NOT_FOUND, 'unknown_wallet');
    // The canonical (lowercase) id, as the quote gave it to the gateway.
    if (!verifyDeviceSignature(device.publicKey, declinedPreimage(inv.id, input.counter), Buffer.from(input.signature, 'hex'))) {
      throw httpError(HttpStatus.BAD_REQUEST, 'bad_signature');
    }
    // Below the relay's per-wallet limit, so these rows never fill the RelayAttempt hourly cap.
    if (!this.limits.declinedWallet.consume(`wallet:${inv.walletId}`)) throw httpError(HttpStatus.TOO_MANY_REQUESTS, 'rate_limited');

    // Idempotent: a refusal already stored for this invoice (an earlier report, or a 422 relay).
    const prior = await this.prisma.relayAttempt.findFirst({
      where: { walletId: inv.walletId, invoiceId: inv.id },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    if (prior) return { result: prior.result, reason: prior.reason };

    const status = effectiveStatus(inv, new Date());
    if (status !== 'open') {
      if (status === 'expired' && inv.status === 'open') {
        await this.prisma.invoice.updateMany({ where: { id: inv.id, status: 'open' }, data: { status: 'expired' } });
      }
      throw httpError(HttpStatus.CONFLICT, `invoice_${status}`);
    }

    let preflightError: string | null;
    try {
      preflightError = await this.relayer.preflightOrThrow(inv.walletId, inv.payTo, inv.amount);
    } catch (e) {
      if (e instanceof NetworkError) {
        this.log.warn(`declined report: ${e.message}`);
        throw httpError(HttpStatus.SERVICE_UNAVAILABLE, 'rpc_unavailable');
      }
      throw e;
    }
    // Only a wallet policy refusal (limits, payee list, revoked key) is stored; any other failure
    // (archived state, no result, another error) is not something the owner set, so not "declined".
    const rejection = preflightError === null ? null : walletPolicyRejection(preflightError);
    if (!rejection) {
      if (preflightError !== null) this.log.log(`declined report ${inv.id}: not a policy refusal (${preflightError.slice(0, 200)})`);
      throw httpError(HttpStatus.CONFLICT, 'not_declined');
    }
    const stored = await this.attempts.record({
      walletId: inv.walletId,
      to: inv.payTo,
      amount: inv.amount,
      result: rejection.result,
      reason: rejection.reason,
      invoiceId: inv.id,
      counter: input.counter,
      txHash: null,
    });
    this.log.log(`declined payment ${inv.id}: ${rejection.reason}${stored ? '' : ' (not stored: hourly cap or database error)'}`);
    return { result: rejection.result, reason: rejection.reason };
  }
}
