/**
 * Registers a device wallet for the relay (gateway-api.md "Registered devices"):
 *
 *   pnpm --filter @stebritra/api device:register -- --wallet C… --ttn heltec-ab02s,nucleo-wl55-b3 --name "HT-M2808 gateway" [--gateway <ttnGatewayId>|-] [--owner <userId>]
 *
 * `--ttn` lists the TTN end devices (sensors) the wallet pays for, comma-separated; it replaces the
 * stored list. `--gateway` sets the TTN gateway id of the board that holds the key, which puts the
 * wallet in the fleet of every sensor it serves (D-026); `-` clears it; omitted keeps it.
 *
 * Reads the wallet's `key()` and `info()` from the chain by simulation (read-only, nothing is
 * signed), checks that the key is active and the wallet's token is USDC_CONTRACT_ID, then inserts
 * the Device (or updates it if the wallet is already registered). Needs DATABASE_URL and the
 * STELLAR_* settings; RELAYER_SECRET is not needed.
 */
import { parseArgs } from 'node:util';
import { scValToNative, StrKey } from '@stellar/stellar-sdk';
import { loadEnv } from '../config.js';
import { DevicesService, isTtnGatewayId } from '../devices/devices.service.js';
import { decodeDeviceKey } from '../devices/wallet-key.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { createRpc, networkPassphrase, readSource, simulateRead } from '../stellar/soroban.js';

function die(msg: string): never {
  console.error(msg);
  process.exit(1);
}

const { values: args } = parseArgs({
  args: process.argv.slice(2).filter((a) => a !== '--'),
  options: {
    wallet: { type: 'string' },
    ttn: { type: 'string' },
    name: { type: 'string' },
    owner: { type: 'string' },
    gateway: { type: 'string' },
  },
});
if (!args.wallet || !args.ttn || !args.name) die('usage: device:register -- --wallet C… --ttn <ttnDeviceId>[,<ttnDeviceId>…] --name <name> [--gateway <ttnGatewayId>|-] [--owner <userId>]');
const ttnGatewayId = args.gateway === undefined ? undefined : args.gateway === '-' ? null : args.gateway;
if (ttnGatewayId && !isTtnGatewayId(ttnGatewayId)) die('--gateway: a TTN gateway id (3–36 characters, a–z, 0–9 and single dashes; not packetbroker)');
const ttnDeviceIds = [...new Set(args.ttn.split(',').map((s) => s.trim()))];
if (ttnDeviceIds.some((id) => !/^[a-z0-9](?:[-]?[a-z0-9]){2,}$/.test(id) || id.length > 36)) die('--ttn: TTN device ids are 3–36 characters, a–z, 0–9 and single dashes');
if (!StrKey.isValidContract(args.wallet)) die('--wallet must be a C-address');
if (args.owner && !/^[0-9a-f-]{36}$/i.test(args.owner)) die('--owner must be a user id (uuid)');

const env = loadEnv();
const server = createRpc(env);
const passphrase = networkPassphrase(env);
const source = readSource(env);

const key = decodeDeviceKey(await simulateRead(server, passphrase, source, args.wallet, 'key', []));
if (!key) die(`wallet ${args.wallet} has no active device key (revoked)`);
const info = scValToNative(await simulateRead(server, passphrase, source, args.wallet, 'info', [])) as { token?: unknown };
if (info.token !== env.USDC_CONTRACT_ID) die(`wallet token ${String(info.token)} is not USDC_CONTRACT_ID ${env.USDC_CONTRACT_ID}`);

const prisma = new PrismaService();
try {
  const device = await new DevicesService(prisma).register({
    walletId: args.wallet,
    ttnDeviceIds,
    publicKey: key.publicKeyHex,
    name: args.name,
    ownerUserId: args.owner ?? null,
    ttnGatewayId,
  });
  console.log(JSON.stringify({ id: device.id, walletId: device.walletId, ttnDeviceIds: device.ttnDeviceIds, ttnGatewayId: device.ttnGatewayId, keyType: key.type, publicKey: device.publicKey }));
} finally {
  await prisma.$disconnect();
}
