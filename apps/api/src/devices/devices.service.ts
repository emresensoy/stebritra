import { Injectable } from '@nestjs/common';
import type { Device } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';

export interface NewDevice {
  walletId: string;
  ttnDeviceIds: string[];
  publicKey: string;
  name: string;
  ownerUserId?: string | null;
  /** TTN gateway id of the board holding the key (fleet member). Undefined: keep the stored value; null: clear. */
  ttnGatewayId?: string | null;
}

/** TTN gateway id syntax (the TTS id rule); `packetbroker` is TTS's name for Packet Broker traffic, never a gateway. */
export const TTN_GATEWAY_ID_RE = /^(?=.{3,36}$)[a-z0-9](?:-?[a-z0-9])+$/;
export const isTtnGatewayId = (id: string) => TTN_GATEWAY_ID_RE.test(id) && id !== 'packetbroker';

/**
 * A wallet's fleet (D-026): for each sensor it pays for, the TTN gateway ids of every registered
 * wallet that serves that sensor and has a gateway id. The gateway daemons arbitrate with it.
 */
export interface FleetView {
  wallet: string;
  /** This wallet's own gateway id; null when it is not in a fleet (it then pays every press it gets). */
  self: string | null;
  /** Sensor → fleet gateway ids, sorted. Only sensors of this wallet; empty when `self` is null. */
  sensors: Record<string, string[]>;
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

  async fleetOf(walletId: string): Promise<FleetView | null> {
    const own = await this.findByWallet(walletId);
    if (!own) return null;
    if (!own.ttnGatewayId) return { wallet: walletId, self: null, sensors: {} };
    const peers = await this.prisma.device.findMany({
      where: { ttnGatewayId: { not: null }, ttnDeviceIds: { hasSome: own.ttnDeviceIds } },
      select: { ttnGatewayId: true, ttnDeviceIds: true },
    });
    const sensors: Record<string, string[]> = {};
    for (const sensor of own.ttnDeviceIds) {
      sensors[sensor] = peers
        .filter((p) => p.ttnDeviceIds.includes(sensor))
        .map((p) => p.ttnGatewayId!)
        .sort();
    }
    return { wallet: walletId, self: own.ttnGatewayId, sensors };
  }

  /** Registered devices whose TTN gateway id is one of `ids` (for naming receivers in the panel). */
  byGatewayIds(ids: string[]): Promise<Pick<Device, 'walletId' | 'name' | 'ttnGatewayId'>[]> {
    if (ids.length === 0) return Promise.resolve([]);
    return this.prisma.device.findMany({ where: { ttnGatewayId: { in: ids } }, select: { walletId: true, name: true, ttnGatewayId: true } });
  }

  /** Inserts the device, or updates key, TTN ids, name and gateway id if the wallet is already registered. */
  register(d: NewDevice): Promise<Device> {
    const data = { ttnDeviceIds: d.ttnDeviceIds, publicKey: d.publicKey, name: d.name, ownerUserId: d.ownerUserId ?? null, ttnGatewayId: d.ttnGatewayId };
    return this.prisma.device.upsert({ where: { walletId: d.walletId }, create: { walletId: d.walletId, ...data }, update: data });
  }
}
