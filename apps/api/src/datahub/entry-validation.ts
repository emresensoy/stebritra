import { createHash } from 'node:crypto';
import { Address, xdr } from '@stellar/stellar-sdk';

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
 * Registration of the wallet and the invoice are checked by the caller. The signature itself is
 * checked by the chain (`__check_auth`), not here.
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
