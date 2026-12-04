import { scValToNative, type xdr } from '@stellar/stellar-sdk';

export type DeviceKey = { type: 'P256' | 'Ed25519'; publicKeyHex: string };

/**
 * Decodes the device wallet's `key()` result, `Option<DeviceKey>` (`contracts/device-wallet`):
 * `None` is void; `DeviceKey::P256(BytesN<65>)` / `DeviceKey::Ed25519(BytesN<32>)` are
 * `[Symbol, Bytes]` vectors. Returns null for a revoked key; throws on anything else.
 */
export function decodeDeviceKey(val: xdr.ScVal): DeviceKey | null {
  if (val.type === 'scvVoid') return null;
  const native: unknown = scValToNative(val);
  if (!Array.isArray(native) || native.length !== 2) throw new Error('key() is not a DeviceKey');
  const [tag, bytes] = native as [unknown, unknown];
  if (!(bytes instanceof Uint8Array)) throw new Error('key() is not a DeviceKey');
  if (tag === 'P256' && bytes.length === 65 && bytes[0] === 0x04) return { type: 'P256', publicKeyHex: Buffer.from(bytes).toString('hex') };
  if (tag === 'Ed25519' && bytes.length === 32) return { type: 'Ed25519', publicKeyHex: Buffer.from(bytes).toString('hex') };
  throw new Error(`unexpected DeviceKey ${String(tag)}`);
}
