import { Body, Controller, Get, HttpCode, HttpException, HttpStatus, Post, Query, Req, Res } from '@nestjs/common';
import { StrKey } from '@stellar/stellar-sdk';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { SkipCsrf } from '../common/csrf.guard.js';
import { ipKey } from '../common/rate-limiter.js';
import { DevicesService, TTN_GATEWAY_ID_RE } from '../devices/devices.service.js';
import { DatahubService } from './datahub.service.js';
import { DeclinedService } from './declined.service.js';
import { MAX_ENTRY_BASE64 } from './entry-validation.js';
import { DatahubRateLimits } from './rate-limits.js';

const WalletId = z.string().refine((v) => StrKey.isValidContract(v), 'must be a C-address');

const QuoteBody = z.object({
  wallet: WalletId,
  kind: z.string().regex(/^[a-z][a-z0-9_]{0,31}$/),
  bytes: z.number().int().min(0).max(65_536),
  issuedAt: z.number().int().min(0).max(1e14),
  signature: z.string().regex(/^[0-9a-fA-F]{128}$/),
});

const RecordBody = z.object({
  ttnDeviceId: z.string().min(1).max(64),
  counter: z.number().int().min(0).max(65_535),
  lat: z.number().min(-90).max(90).nullable().optional(),
  lon: z.number().min(-180).max(180).nullable().optional(),
  fix: z.boolean(),
  receivedAt: z.iso.datetime({ offset: true }),
  /** Gateways that received the uplink (TTN rx_metadata), best first; shown in the owner panel. */
  reception: z
    .array(
      z.object({
        gatewayId: z.string().regex(TTN_GATEWAY_ID_RE),
        rssi: z.number().min(-200).max(50).nullable().optional(),
        snr: z.number().min(-50).max(50).nullable().optional(),
      }),
    )
    .max(16)
    .optional(),
});

const RelayBody = z
  .object({
    authEntry: z.string().min(1).max(MAX_ENTRY_BASE64),
    invoiceId: z.uuid().optional(),
    record: RecordBody.optional(),
  })
  // A paid invoice buys storage of a record, so the record comes with it.
  .refine((b) => !b.invoiceId || b.record, { path: ['record'], message: 'required with invoiceId' });

const DeclinedBody = z.object({
  invoiceId: z.uuid(),
  counter: z.number().int().min(0).max(65_535),
  // Raw 64 bytes for both device key types: P-256 r‖s, or Ed25519.
  signature: z.string().regex(/^[0-9a-fA-F]{128}$/),
});

const FleetQuery = z.object({ wallet: WalletId });

const DataQuery = z.object({
  wallet: WalletId,
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

function tooMany(): HttpException {
  return new HttpException({ error: 'rate_limited' }, HttpStatus.TOO_MANY_REQUESTS);
}

/**
 * Gateway ↔ service API (`docs/protocol/gateway-api.md`). Machine-to-machine JSON: no cookies or
 * sessions are read here, so a cross-site request carries no ambient authority and the CSRF
 * header is not required (`@SkipCsrf`). A relay is authenticated by the device's signature inside
 * the auth entry (checked on-chain); a quote only creates a short-lived open invoice; a declined
 * report by the device's signature over the invoice id, and the service re-checks the refusal.
 */
@Controller('v1')
@SkipCsrf()
export class DatahubController {
  constructor(
    private readonly datahub: DatahubService,
    private readonly declinedReports: DeclinedService,
    private readonly limits: DatahubRateLimits,
    private readonly devices: DevicesService,
  ) {}

  /** The wallet's fleet: which gateways arbitrate each of its sensors (D-026). Public, like the wallet's activity. */
  @Get('fleet')
  async fleet(@Query({ schema: FleetQuery }) q: z.infer<typeof FleetQuery>, @Req() req: Request) {
    if (!this.limits.data.consume(ipKey(req.ip))) throw tooMany();
    const view = await this.devices.fleetOf(q.wallet);
    if (!view) throw new HttpException({ error: 'unknown_wallet' }, HttpStatus.NOT_FOUND);
    return view;
  }

  @Post('data/quote')
  @HttpCode(200)
  quote(@Body({ schema: QuoteBody }) body: z.infer<typeof QuoteBody>, @Req() req: Request) {
    if (!this.limits.quote.consume(ipKey(req.ip))) throw tooMany();
    return this.datahub.quote(body);
  }

  /** The gateway's wallet preflight refused a quoted payment; shown as blocked in the owner panel. */
  @Post('data/declined')
  @HttpCode(200)
  declined(@Body({ schema: DeclinedBody }) body: z.infer<typeof DeclinedBody>, @Req() req: Request) {
    if (!this.limits.declined.consume(ipKey(req.ip))) throw tooMany();
    return this.declinedReports.report(body);
  }

  @Post('relay')
  async relay(
    @Body({ schema: RelayBody }) body: z.infer<typeof RelayBody>,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    if (!this.limits.relay.consume(ipKey(req.ip))) throw tooMany();
    const out = await this.datahub.relay(body);
    res.status(out.status);
    return out.body;
  }

  /** Paid records, newest first. Public in the demo; lat/lon rounded to 2 decimals. */
  @Get('data')
  records(@Query({ schema: DataQuery }) q: z.infer<typeof DataQuery>, @Req() req: Request) {
    if (!this.limits.data.consume(ipKey(req.ip))) throw tooMany();
    return this.datahub.records(q.wallet, q.limit);
  }
}
