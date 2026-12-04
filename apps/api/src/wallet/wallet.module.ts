import { Module } from '@nestjs/common';
import { ENV, type Env } from '../config.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { loadKek } from './kek.js';
import { verifyKekCheck } from './kek-check.js';
import { WalletVault } from './wallet-vault.js';
import { WALLET_VAULT, WalletService } from './wallet.service.js';

/**
 * Imported by the API only. The worker never loads the KEK (jobs never sign with user keys, §6.4).
 * At startup the KEK file must exist and be safe (kek.ts), and must match the key check recorded
 * in the database (kek-check.ts); otherwise the API refuses to start.
 */
@Module({
  providers: [
    {
      provide: WALLET_VAULT,
      inject: [ENV, PrismaService],
      useFactory: async (env: Env, prisma: PrismaService) => {
        const kek = loadKek(env.WALLET_KEK_FILE);
        await verifyKekCheck(prisma, kek, env.WALLET_KEK_VERSION);
        return new WalletVault(kek, env.WALLET_KEK_VERSION);
      },
    },
    WalletService,
  ],
  exports: [WalletService],
})
export class WalletModule {}
