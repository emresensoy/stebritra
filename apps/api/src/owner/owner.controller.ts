import { Body, Controller, Get, HttpCode, HttpException, HttpStatus, Injectable, Param, Post, Query, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { SkipCsrf } from '../common/csrf.guard.js';
import { ipKey, RateLimiter } from '../common/rate-limiter.js';
import { RelayAttemptsService } from '../datahub/relay-attempts.js';
import { FX_CURRENCIES, FxService } from './fx.service.js';
import { ContractAddress, GAddress, OwnerTxBody, type OwnerTxRequest } from './owner-tx.js';
import { OwnerService } from './owner.service.js';

/** Owner panel rate limits (in memory, per API process, per IP). Tests replace them. */
@Injectable()
export class OwnerRateLimits {
  /** Wallet reads and activity. */
  readonly read = new RateLimiter(120, 60_000);
  readonly fx = new RateLimiter(60, 60_000);
  /** `POST /v1/owner/tx` (each one simulates). */
  readonly tx = new RateLimiter(20, 60_000);
  /** `POST /v1/owner/submit`. */
  readonly submit = new RateLimiter(10, 60_000);
}

const ActivityQuery = z.object({ limit: z.coerce.number().int().min(1).max(100).default(50) });
const FxQuery = z.object({ currency: z.enum(FX_CURRENCIES) });
/** A signed envelope with one Soroban operation is a few kB at most. */
const SubmitBody = z.object({ signedXdr: z.string().min(1).max(20_000) }).strict();

function tooMany(): HttpException {
  return new HttpException({ error: 'rate_limited' }, HttpStatus.TOO_MANY_REQUESTS);
}

/**
 * Owner panel API (`docs/protocol/owner-api.md`, D-023). These routes read no cookies or sessions:
 * reads are public chain data, and owner actions are authorized by the owner's own signature on
 * the transaction (Freighter), checked by the chain. So the CSRF header is not required.
 */
@Controller('v1')
@SkipCsrf()
export class OwnerController {
  constructor(
    private readonly owner: OwnerService,
    private readonly fxService: FxService,
    private readonly attempts: RelayAttemptsService,
    private readonly limits: OwnerRateLimits,
  ) {}

  @Get('owner/:address/wallets')
  wallets(@Param('address', { schema: GAddress }) address: string, @Req() req: Request) {
    if (!this.limits.read.consume(ipKey(req.ip))) throw tooMany();
    return this.owner.walletsOf(address);
  }

  @Get('wallets/:walletId')
  async wallet(@Param('walletId', { schema: ContractAddress }) walletId: string, @Req() req: Request) {
    if (!this.limits.read.consume(ipKey(req.ip))) throw tooMany();
    return { wallet: await this.owner.wallet(walletId) };
  }

  @Get('wallets/:walletId/activity')
  async activity(
    @Param('walletId', { schema: ContractAddress }) walletId: string,
    @Query({ schema: ActivityQuery }) q: z.infer<typeof ActivityQuery>,
    @Req() req: Request,
  ) {
    if (!this.limits.read.consume(ipKey(req.ip))) throw tooMany();
    await this.owner.requireDevice(walletId);
    return { items: await this.attempts.activity(walletId, q.limit) };
  }

  @Get('fx')
  fx(@Query({ schema: FxQuery }) q: z.infer<typeof FxQuery>, @Req() req: Request) {
    if (!this.limits.fx.consume(ipKey(req.ip))) throw tooMany();
    return this.fxService.rate(q.currency);
  }

  @Post('owner/tx')
  @HttpCode(200)
  tx(@Body({ schema: OwnerTxBody }) body: OwnerTxRequest, @Req() req: Request) {
    if (!this.limits.tx.consume(ipKey(req.ip))) throw tooMany();
    return this.owner.buildTx(body);
  }

  @Post('owner/submit')
  async submit(@Body({ schema: SubmitBody }) body: z.infer<typeof SubmitBody>, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    if (!this.limits.submit.consume(ipKey(req.ip))) throw tooMany();
    const out = await this.owner.submit(body.signedXdr);
    res.status(out.status);
    return out.body;
  }
}
