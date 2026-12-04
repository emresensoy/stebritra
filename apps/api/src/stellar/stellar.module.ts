import { Global, Module } from '@nestjs/common';
import { ENV, type Env } from '../config.js';
import { createRpc, STELLAR_RPC } from './soroban.js';

/** Soroban RPC client (testnet). Tests override `STELLAR_RPC` with a fake. */
@Global()
@Module({
  providers: [{ provide: STELLAR_RPC, inject: [ENV], useFactory: (env: Env) => createRpc(env) }],
  exports: [STELLAR_RPC],
})
export class StellarModule {}
