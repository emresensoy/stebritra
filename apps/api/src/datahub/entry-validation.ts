import { createHash, createPublicKey, verify, type KeyObject } from 'node:crypto';
import { Address, buildAuthorizationEntryPreimage, xdr } from '@stellar/stellar-sdk';

/** Largest allowed `signatureExpirationLedger - latestLedger` (gateway-api.md: ≤ current ledger + 120). */
export const MAX_EXPIRY_LEDGERS = 120;
/** Base64 of a single-transfer entry is ~400 bytes; anything far larger is not ours. */
export const MAX_ENTRY_BASE64 = 4096;

export class InvalidEntryError extends Error {
  constructor(readonly detail: string) {
    super(detail);
  }
}

/** A device payment authorization that passed every static check. */
export interface ValidEntry {
  entry: xdr.SorobanAuthorizationEntry;
  /** The device wallet (C-address) = credentials address = `from`. */
  wallet: string;
  /** Recipient (G- or C-address). */
  to: string;
  amount: bigint;
  expirationLedger: number;
  /** The root invocation as a host function, to submit as is. */
  hostFunction: xdr.HostFunction;
  /** SHA-256 (hex) of the entry's canonical XDR: identifies this exact signed payment. */
  entryHash: string;
}

export interface EntryRules {
  /** Token contract the device may pay with (USDC SAC). */
  token: string;
  latestLedger: number;
}

function fail(detail: string): never {
  throw new InvalidEntryError(detail);
}

function plainAddress(addr: xdr.ScAddress, what: string): string {
  if (addr.type !== 'scAddressTypeAccount' && addr.type !== 'scAddressTypeContract') {
    fail(`${what} must be a plain account or contract address`);
  }
  return Address.fromScAddress(addr).toString();
}

function addressArg(v: xdr.ScVal, what: string): string {
  if (v.type !== 'scvAddress') fail(`${what} must be an address`);
  return plainAddress(v.address, what);
}

function i128Arg(v: xdr.ScVal, what: string): bigint {
  if (v.type !== 'scvI128') fail(`${what} must be i128`);
  return (BigInt.asIntN(64, v.i128.hi) << 64n) | BigInt.asUintN(64, v.i128.lo);
}

/**
 * Static checks of a device-signed `SorobanAuthorizationEntry` before the relayer pays a fee for
 * it (gateway-api.md §2). It accepts exactly one shape:
 * - address credentials (`address` or `addressV2`; testnet simulation returns V2 since protocol 26)
 *   for a contract address, with a 64-byte signature; `addressWithDelegates` is refused;
 * - root invocation `transfer(from = that address, to, amount > 0)` on `rules.token`;
 * - no sub-invocations;
 * - latest ledger ≤ signature expiration ≤ latest ledger + 120.
 * Registration of the wallet and the invoice are checked by the caller; the signature against the
 * registered device key by `verifyEntrySignature` (and again by the chain's `__check_auth`).
 */
export function validateAuthEntry(base64: string, rules: EntryRules): ValidEntry {
  const v = parseAuthEntry(base64, rules);
  checkExpiration(v, rules.latestLedger);
  return v;
}

/** The expiration rule: latest ledger ≤ signature expiration ≤ latest ledger + 120. */
export function checkExpiration(v: Pick<ValidEntry, 'expirationLedger'>, latestLedger: number): void {
  const exp = v.expirationLedger;
  if (exp < latestLedger) fail(`signature expired at ledger ${exp} (latest ${latestLedger})`);
  if (exp > latestLedger + MAX_EXPIRY_LEDGERS) {
    fail(`signature expiration ${exp} is more than ${MAX_EXPIRY_LEDGERS} ledgers after ${latestLedger}`);
  }
}

/** Every check of `validateAuthEntry` that needs no chain data (all but the expiration rule). */
export function parseAuthEntry(base64: string, rules: Pick<EntryRules, 'token'>): ValidEntry {
  if (base64.length > MAX_ENTRY_BASE64) fail('entry too large');
  let entry: xdr.SorobanAuthorizationEntry;
  try {
    entry = xdr.SorobanAuthorizationEntry.fromXDR(base64, 'base64');
  } catch {
    fail('not a base64 XDR SorobanAuthorizationEntry');
  }

  const cred = entry.credentials;
  let creds: xdr.SorobanAddressCredentials;
  if (cred.type === 'sorobanCredentialsAddress') creds = cred.address;
  else if (cred.type === 'sorobanCredentialsAddressV2') creds = cred.addressV2;
  else fail(`credentials must be address credentials, got ${cred.type}`);
  if (creds.address.type !== 'scAddressTypeContract') fail('credentials address must be a contract (device wallet)');
  const wallet = Address.fromScAddress(creds.address).toString();
  if (creds.signature.type !== 'scvBytes' || creds.signature.bytes.value.length !== 64) {
    fail('signature must be 64 bytes (unsigned entry?)');
  }

  const exp = creds.signatureExpirationLedger;

  const root = entry.rootInvocation;
  if (root.subInvocations.length > 0) fail('sub-invocations are not allowed');
  const fn = root.function;
  if (fn.type !== 'sorobanAuthorizedFunctionTypeContractFn') fail('root invocation must be a contract call');
  const call = fn.contractFn;
  if (call.contractAddress.type !== 'scAddressTypeContract') fail('root invocation must call a contract');
  const contract = Address.fromScAddress(call.contractAddress).toString();
  if (contract !== rules.token) fail(`root invocation must call the token ${rules.token}, not ${contract}`);
  let fnName: string;
  try {
    fnName = call.functionName.toStringStrict();
  } catch {
    fail('function name is not valid UTF-8');
  }
  if (fnName !== 'transfer') fail(`function must be transfer, not ${fnName}`);
  if (call.args.length !== 3) fail(`transfer takes 3 arguments, got ${call.args.length}`);
  const [fromArg, toArg, amountArg] = call.args as [xdr.ScVal, xdr.ScVal, xdr.ScVal];
  const from = addressArg(fromArg, 'from');
  if (from !== wallet) fail('from must be the signing wallet');
  const to = addressArg(toArg, 'to');
  if (to === wallet) fail('to must not be the wallet itself');
  const amount = i128Arg(amountArg, 'amount');
  if (amount <= 0n) fail('amount must be positive');

  return {
    entry,
    wallet,
    to,
    amount,
    expirationLedger: exp,
    hostFunction: xdr.HostFunction.hostFunctionTypeInvokeContract(call),
    entryHash: createHash('sha256').update(entry.toXDR()).digest('hex'),
  };
}

const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

/** Node key object of a registered device key (hex: SEC1 uncompressed P-256, or raw Ed25519). */
function deviceKeyObject(publicKeyHex: string): { kind: 'P256' | 'Ed25519'; key: KeyObject } {
  const raw = Buffer.from(publicKeyHex, 'hex');
  if (raw.length === 65 && raw[0] === 0x04) {
    const jwk = { kty: 'EC', crv: 'P-256', x: raw.subarray(1, 33).toString('base64url'), y: raw.subarray(33).toString('base64url') };
    return { kind: 'P256', key: createPublicKey({ key: jwk, format: 'jwk' }) };
  }
  if (raw.length === 32) {
    return { kind: 'Ed25519', key: createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: raw.toString('base64url') }, format: 'jwk' }) };
  }
  throw new Error('unsupported device key');
}

/**
 * Checks the device's signature off-chain against the registered device key, as the wallet's
 * `__check_auth` will on chain. The payload is sha256 of the entry's HashIdPreimage (the
 * `WithAddress` form for `addressV2` credentials, CAP-71). P-256: ECDSA over that payload, raw
 * r‖s, low-S only (Soroban rejects high-S). Ed25519: over the 32-byte payload. Throws
 * `bad_signature` otherwise, so forged entries cost no simulation and are not recorded.
 */
export function verifyEntrySignature(
  v: Pick<ValidEntry, 'entry' | 'expirationLedger'>,
  publicKeyHex: string,
  networkPassphrase: string,
): void {
  const cred = v.entry.credentials;
  const creds =
    cred.type === 'sorobanCredentialsAddress' ? cred.address : cred.type === 'sorobanCredentialsAddressV2' ? cred.addressV2 : null;
  if (!creds || creds.signature.type !== 'scvBytes') fail('bad_signature');
  const sig = Buffer.from(creds.signature.bytes.value);
  const preimage = Buffer.from(buildAuthorizationEntryPreimage(v.entry, v.expirationLedger, networkPassphrase).toXDR());
  if (!verifyDeviceSignature(publicKeyHex, preimage, sig)) fail('bad_signature');
}

/**
 * The device's signature over the digest sha256(`preimage`), checked against the registered
 * device key the way the wallet's `__check_auth` checks it: P-256 is ECDSA over that 32-byte
 * digest, raw r‖s, low-S only (Soroban rejects high-S); Ed25519 signs the 32-byte digest itself.
 * False for a malformed key or signature.
 */
export function verifyDeviceSignature(publicKeyHex: string, preimage: Uint8Array, sig: Uint8Array): boolean {
  if (sig.length !== 64) return false;
  let device: ReturnType<typeof deviceKeyObject>;
  try {
    device = deviceKeyObject(publicKeyHex);
  } catch {
    return false;
  }
  const signature = Buffer.from(sig);
  if (device.kind === 'P256') {
    const r = BigInt('0x' + signature.subarray(0, 32).toString('hex'));
    const s = BigInt('0x' + signature.subarray(32).toString('hex'));
    if (r === 0n || s === 0n || r >= P256_N || s > P256_N / 2n) return false;
    // ECDSA-SHA256 over the preimage = ECDSA over its digest (what `secp256r1_verify` checks).
    return verify('sha256', preimage, { key: device.key, dsaEncoding: 'ieee-p1363' }, signature);
  }
  return verify(null, createHash('sha256').update(preimage).digest(), device.key, signature);
}
