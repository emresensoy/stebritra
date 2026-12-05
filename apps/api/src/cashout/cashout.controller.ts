import { Body, Controller, Get, Headers, HttpCode, HttpException, HttpStatus, Injectable, Param, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { SkipCsrf } from '../common/csrf.guard.js';
import { ipKey, RateLimiter } from '../common/rate-limiter.js';
import { GAddress } from '../owner/owner-tx.js';
import { CashoutService } from './cashout.service.js';

/** Cash-out rate limits (in memory, per API process, per IP). Tests replace them. */
@Injectable()
export class CashoutRateLimits {
  /** Challenge and session. */
  readonly auth = new RateLimiter(20, 60_000);
  /** Account, orders and order status reads. */
  readonly read = new RateLimiter(60, 60_000);
  /** Link, KYC link, trustline, quote and order (each calls Gaian or simulates). */
  readonly write = new RateLimiter(20, 60_000);
  readonly submit = new RateLimiter(10, 60_000);
}

const ChallengeBody = z.object({ address: GAddress }).strict();
const SessionBody = z.object({ address: GAddress, message: z.string().min(1).max(500), signature: z.string().min(1).max(200) }).strict();
const QuoteBody = z
  .object({
    qrString: z.string().trim().min(10).max(1000),
    /** Local currency amount, as on the QR's market (e.g. VND). */
    amount: z.number().positive().finite().max(1e12),
    country: z.string().regex(/^[A-Z]{2}$/).optional(),
  })
  .strict();
const OrderBody = z.object({ quoteId: z.string().min(1).max(100) }).strict();
const SubmitBody = z
  .object({
    kind: z.enum(['trustline', 'payment']),
    signedXdr: z.string().min(1).max(20_000),
    orderId: z.string().min(1).max(100).optional(),
  })
  .strict()
  .refine((b) => b.kind !== 'payment' || b.orderId, { path: ['orderId'], message: 'required for a payment' });
const OrderId = z.string().min(1).max(100);

function tooMany(): HttpException {
  return new HttpException({ error: 'rate_limited' }, HttpStatus.TOO_MANY_REQUESTS);
}

/**
 * Cash-out API (`docs/protocol/cashout-api.md`, D-024). Authorized by a bearer token that proves
 * control of a Stellar account (signed challenge); no cookies, so no CSRF header.
 */
@Controller('v1/cashout')
@SkipCsrf()
export class CashoutController {
  constructor(
    private readonly cashout: CashoutService,
    private readonly limits: CashoutRateLimits,
  ) {}

  @Post('challenge')
  @HttpCode(200)
  challenge(@Body({ schema: ChallengeBody }) b: z.infer<typeof ChallengeBody>, @Req() req: Request) {
    if (!this.limits.auth.consume(ipKey(req.ip))) throw tooMany();
    return this.cashout.challenge(b.address);
  }

  @Post('session')
  @HttpCode(200)
  session(@Body({ schema: SessionBody }) b: z.infer<typeof SessionBody>, @Req() req: Request) {
    if (!this.limits.auth.consume(ipKey(req.ip))) throw tooMany();
    return this.cashout.session(b.address, b.message, b.signature);
  }

  @Get('account')
  account(@Headers('authorization') auth: string | undefined, @Req() req: Request) {
    if (!this.limits.read.consume(ipKey(req.ip))) throw tooMany();
    return this.cashout.account(this.cashout.requireSession(auth));
  }

  @Post('link')
  @HttpCode(200)
  link(@Headers('authorization') auth: string | undefined, @Req() req: Request) {
    if (!this.limits.write.consume(ipKey(req.ip))) throw tooMany();
    return this.cashout.link(this.cashout.requireSession(auth));
  }

  @Post('kyc-link')
  @HttpCode(200)
  kycLink(@Headers('authorization') auth: string | undefined, @Req() req: Request) {
    if (!this.limits.write.consume(ipKey(req.ip))) throw tooMany();
    return this.cashout.kycLink(this.cashout.requireSession(auth));
  }

  @Post('trustline')
  @HttpCode(200)
  trustline(@Headers('authorization') auth: string | undefined, @Req() req: Request) {
    if (!this.limits.write.consume(ipKey(req.ip))) throw tooMany();
    return this.cashout.trustlineTx(this.cashout.requireSession(auth));
  }

  @Post('quote')
  @HttpCode(200)
  quote(@Body({ schema: QuoteBody }) b: z.infer<typeof QuoteBody>, @Headers('authorization') auth: string | undefined, @Req() req: Request) {
    if (!this.limits.write.consume(ipKey(req.ip))) throw tooMany();
    return this.cashout.quote(this.cashout.requireSession(auth), b);
  }

  @Post('order')
  @HttpCode(200)
  order(@Body({ schema: OrderBody }) b: z.infer<typeof OrderBody>, @Headers('authorization') auth: string | undefined, @Req() req: Request) {
    if (!this.limits.write.consume(ipKey(req.ip))) throw tooMany();
    return this.cashout.order(this.cashout.requireSession(auth), b.quoteId);
  }

  @Post('submit')
  async submit(
    @Body({ schema: SubmitBody }) b: z.infer<typeof SubmitBody>,
    @Headers('authorization') auth: string | undefined,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    if (!this.limits.submit.consume(ipKey(req.ip))) throw tooMany();
    const out = await this.cashout.submit(this.cashout.requireSession(auth), b);
    res.status(out.status);
    return out.body;
  }

  @Get('orders')
  orders(@Headers('authorization') auth: string | undefined, @Req() req: Request) {
    if (!this.limits.read.consume(ipKey(req.ip))) throw tooMany();
    return this.cashout.orders(this.cashout.requireSession(auth));
  }

  @Get('orders/:orderId')
  orderStatus(@Param('orderId', { schema: OrderId }) orderId: string, @Headers('authorization') auth: string | undefined, @Req() req: Request) {
    if (!this.limits.read.consume(ipKey(req.ip))) throw tooMany();
    return this.cashout.orderStatus(this.cashout.requireSession(auth), orderId);
  }
}
