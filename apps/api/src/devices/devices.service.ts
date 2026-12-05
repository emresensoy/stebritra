import { Injectable } from '@nestjs/common';
import type { Device } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';

export interface NewDevice {
  walletId: string;
  ttnDeviceIds: string[];
  publicKey: string;
  name: string;
  ownerUserId?: string | null;
}

/** Registered machines (gateway-api.md "Registered devices"). Only these wallets may use the relay. */
@Injectable()
export class DevicesService {
  constructor(private readonly prisma: PrismaService) {}

  findByWallet(walletId: string): Promise<Device | null> {
    return this.prisma.device.findUnique({ where: { walletId } });
  }

  /** Registered devices, oldest first (the owner panel filters them by on-chain owner). */
  list(take: number): Promise<Device[]> {
    return this.prisma.device.findMany({ orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take });
  }

  /** Inserts the device, or updates key, TTN ids and name if the wallet is already registered. */
  register(d: NewDevice): Promise<Device> {
    const data = { ttnDeviceIds: d.ttnDeviceIds, publicKey: d.publicKey, name: d.name, ownerUserId: d.ownerUserId ?? null };
    return this.prisma.device.upsert({ where: { walletId: d.walletId }, create: { walletId: d.walletId, ...data }, update: data });
  }
}
