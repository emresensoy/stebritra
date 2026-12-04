import { Inject, Injectable, Logger } from '@nestjs/common';
import { Keypair } from '@stellar/stellar-sdk';
import { AuditService } from '../audit/audit.service.js';
import { isUniqueViolation } from '../common/prisma-errors.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { WalletVault } from './wallet-vault.js';

export const WALLET_VAULT = Symbol('WALLET_VAULT');

/**
 * User G-account keys (ADR-0003). This task covers key creation only: no funding, no trustline,
 * no network calls. Secrets never leave this module, are never logged and never appear in
 * responses or error messages.
 */
@Injectable()
export class WalletService {
  private readonly log = new Logger(WalletService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    @Inject(WALLET_VAULT) private readonly vault: WalletVault,
  ) {}

  async getPublicKey(userId: string): Promise<string | null> {
    const w = await this.prisma.wallet.findUnique({ where: { userId }, select: { publicKey: true } });
    return w?.publicKey ?? null;
  }

  /**
   * Creates the user's wallet if it does not exist. Idempotent and safe under concurrent calls:
   * the unique index on `Wallet.userId` lets exactly one insert win; the others read the winner.
   */
  async ensureWallet(userId: string): Promise<{ publicKey: string; created: boolean }> {
    const existing = await this.getPublicKey(userId);
    if (existing) return { publicKey: existing, created: false };

    const kp = Keypair.random();
    const publicKey = kp.publicKey();
    const seed = kp.rawSecretKey();
    let sealed: { encryptedSecret: Buffer; keyVersion: number };
    try {
      sealed = this.vault.seal(userId, publicKey, seed);
    } finally {
      seed.fill(0);
    }

    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.wallet.create({
          data: {
            userId,
            publicKey,
            encryptedSecret: new Uint8Array(sealed.encryptedSecret),
            keyVersion: sealed.keyVersion,
            provider: 'local',
          },
          select: { id: true },
        });
        await this.audit.record(
          {
            actorKind: 'system',
            actorId: userId,
            action: 'wallet.created',
            entityType: 'user',
            entityId: userId,
            data: { publicKey, provider: 'local', keyVersion: sealed.keyVersion },
          },
          tx,
        );
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        const winner = await this.getPublicKey(userId);
        if (winner) return { publicKey: winner, created: false };
      }
      // Prisma errors may echo query arguments; log only the error code, never the payload.
      this.log.error(`wallet creation failed for user ${userId} (${errorCode(err)})`);
      throw new Error('wallet creation failed');
    }
    this.log.log(`wallet created for user ${userId}: ${publicKey}`);
    return { publicKey, created: true };
  }
}

function errorCode(err: unknown): string {
  const code = typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined;
  return typeof code === 'string' ? code : 'unknown';
}
