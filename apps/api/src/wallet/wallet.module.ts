import { Module } from '@nestjs/common';
import { ENV, type Env } from '../config.js';
import { loadOrCreateKek } from './kek.js';
import { WalletVault } from './wallet-vault.js';
import { WALLET_VAULT, WalletService } from './wallet.service.js';

/**
 * Imported by the API only. The worker never loads the KEK (jobs never sign with user keys, §6.4).
 * The KEK is read at startup; the app refuses to start if the file is unsafe (see kek.ts).
 */
@Module({
  providers: [
    {
      provide: WALLET_VAULT,
      inject: [ENV],
      useFactory: (env: Env) => new WalletVault(loadOrCreateKek(env.WALLET_KEK_FILE), env.WALLET_KEK_VERSION),
    },
    WalletService,
  ],
  exports: [WalletService],
})
export class WalletModule {}
