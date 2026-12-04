import { Address, Contract, FeeBumpTransaction, nativeToScVal, StrKey, xdr, type Transaction } from '@stellar/stellar-sdk';
import { z } from 'zod';

/**
 * Owner actions on a device wallet (D-023), built here and signed in the browser (Freighter).
 * Pure helpers: request validation, the contract call, and the checks on a signed transaction
 * before the service submits it.
 */
export const OWNER_FUNCTIONS = ['set_policy', 'revoke_key', 'rotate_key', 'withdraw', 'accept_owner'] as const;
export type OwnerFunction = (typeof OWNER_FUNCTIONS)[number];

/** `Policy::payees` limit in the contract (MAX_PAYEES). */
export const MAX_PAYEES = 20;
export const MAX_I128 = (1n << 127n) - 1n;
/** Highest total fee (inclusion + resource) of an owner transaction: 1 XLM. */
export const MAX_OWNER_TX_FEE = 10_000_000n;

const isUint = (v: unknown): v is string => typeof v === 'string' && /^[0-9]{1,40}$/.test(v);
const isAccount = (v: string) => StrKey.isValidEd25519PublicKey(v);
const isAnyAddress = (v: string) => StrKey.isValidEd25519PublicKey(v) || StrKey.isValidContract(v);

export const GAddress = z.string().refine(isAccount, 'must be a G-address');
export const ContractAddress = z.string().refine((v) => StrKey.isValidContract(v), 'must be a C-address');
/** A plain G- or C-address (muxed M-addresses are refused). */
export const AnyAddress = z.string().refine(isAnyAddress, 'must be a G- or C-address');
/** A positive i128 in base units, as a decimal string without sign, leading zeros or decimals. */
export const PositiveAmount = z
  .string()
  .regex(/^[1-9][0-9]{0,38}$/, 'must be a positive integer string (base units)')
  // Zod runs every check even after the regex failed, so BigInt only sees decimal numbers here.
  .refine((v) => !isUint(v) || BigInt(v) <= MAX_I128, 'above the i128 range');

const Policy = z
  .object({
    perTx: PositiveAmount,
    daily: PositiveAmount,
    payees: z.array(AnyAddress).max(MAX_PAYEES),
  })
  .strict()
  // Object checks also run when a field failed; compare only well-formed amounts.
  .refine((p) => !isUint(p.perTx) || !isUint(p.daily) || BigInt(p.perTx) <= BigInt(p.daily), {
    path: ['perTx'],
    message: 'perTx must not exceed daily',
  })
  .refine((p) => !Array.isArray(p.payees) || new Set(p.payees).size === p.payees.length, { path: ['payees'], message: 'duplicate payee' });

const NoArgs = z.object({}).strict().optional();

const base = { walletId: ContractAddress, source: GAddress };
export const OwnerTxBody = z.discriminatedUnion('action', [
  z.object({ ...base, action: z.literal('set_policy'), args: Policy }),
  z.object({ ...base, action: z.literal('revoke_key'), args: NoArgs }),
  z.object({
    ...base,
    action: z.literal('withdraw'),
    args: z.object({ amount: PositiveAmount, to: AnyAddress.optional() }).strict(),
  }),
  z.object({ ...base, action: z.literal('accept_owner'), args: NoArgs }),
  // `rotate_key` back to the device key registered with the service (after a revoke). A different
  // key would not match the relay's signature check, so the panel offers only the registered one.
  z.object({ ...base, action: z.literal('restore_key'), args: NoArgs }),
]);
export type OwnerTxRequest = z.infer<typeof OwnerTxBody>;

/** The validated call: function and normalized arguments (withdraw `to` defaults to the source). */
export type OwnerCall =
  | { fn: 'set_policy'; policy: { perTx: bigint; daily: bigint; payees: string[] } }
  | { fn: 'revoke_key' }
  | { fn: 'withdraw'; to: string; amount: bigint }
  | { fn: 'accept_owner' }
  | { fn: 'rotate_key'; key: DeviceKeyValue };

/** `DeviceKey` of the contract: P-256 (65-byte uncompressed point) or Ed25519 (32 bytes). */
export interface DeviceKeyValue {
  type: 'P256' | 'Ed25519';
  hex: string;
}

/** The registered device key (`Device.publicKey`, hex) as a `DeviceKey`. */
export function deviceKeyFromHex(publicKeyHex: string): DeviceKeyValue {
  const hex = publicKeyHex.toLowerCase();
  if (/^04[0-9a-f]{128}$/.test(hex)) return { type: 'P256', hex };
  if (/^[0-9a-f]{64}$/.test(hex)) return { type: 'Ed25519', hex };
  throw new InvalidOwnerTxError('the registered device key is not a P-256 or Ed25519 public key');
}

/** `DeviceKey` as the contract expects it: a vec of the variant symbol and the key bytes. */
export function deviceKeyScVal(k: DeviceKeyValue): xdr.ScVal {
  return xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(k.type), xdr.ScVal.scvBytes(Buffer.from(k.hex, 'hex'))]);
}

/** Reads a `DeviceKey` argument back (hex), or null when it has another shape. */
export function deviceKeyFromScVal(v: xdr.ScVal | undefined): DeviceKeyValue | null {
  if (v?.type !== 'scvVec') return null;
  const items = v.vec ?? [];
  const [sym, bytes] = items;
  if (items.length !== 2 || sym?.type !== 'scvSymbol' || bytes?.type !== 'scvBytes') return null;
  const type = sym.sym.toString();
  const hex = Buffer.from(bytes.bytes.value).toString('hex');
  if (type === 'P256' && hex.length === 130) return { type, hex };
  if (type === 'Ed25519' && hex.length === 64) return { type, hex };
  return null;
}

/** The validated call. `registeredKeyHex` is the wallet's registered device key (for `restore_key`). */
export function toOwnerCall(r: OwnerTxRequest, registeredKeyHex: string): OwnerCall {
  switch (r.action) {
    case 'set_policy':
      return { fn: 'set_policy', policy: { perTx: BigInt(r.args.perTx), daily: BigInt(r.args.daily), payees: [...r.args.payees] } };
    case 'withdraw':
      return { fn: 'withdraw', to: r.args.to ?? r.source, amount: BigInt(r.args.amount) };
    case 'restore_key':
      return { fn: 'rotate_key', key: deviceKeyFromHex(registeredKeyHex) };
    default:
      return { fn: r.action };
  }
}

/** JSON-friendly arguments of a call (amounts as strings), for the simulation summary. */
export function describeCall(c: OwnerCall): Record<string, unknown> {
  switch (c.fn) {
    case 'set_policy':
      return { perTx: c.policy.perTx.toString(), daily: c.policy.daily.toString(), payees: c.policy.payees };
    case 'withdraw':
      return { to: c.to, amount: c.amount.toString() };
    case 'rotate_key':
      return { keyType: c.key.type, publicKey: c.key.hex };
    default:
      return {};
  }
}

/** `Policy` as the contract expects it: a map with symbol keys in sorted order. */
export function policyScVal(p: { perTx: bigint; daily: bigint; payees: string[] }): xdr.ScVal {
  return xdr.ScVal.scvMap([
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('daily'), val: nativeToScVal(p.daily, { type: 'i128' }) }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('payees'), val: xdr.ScVal.scvVec(p.payees.map((a) => new Address(a).toScVal())) }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('per_tx'), val: nativeToScVal(p.perTx, { type: 'i128' }) }),
  ]);
}

/** The `invokeHostFunction` operation calling `c` on the wallet. */
export function ownerOperation(walletId: string, c: OwnerCall): xdr.Operation {
  const w = new Contract(walletId);
  switch (c.fn) {
    case 'set_policy':
      return w.call('set_policy', policyScVal(c.policy));
    case 'withdraw':
      return w.call('withdraw', new Address(c.to).toScVal(), nativeToScVal(c.amount, { type: 'i128' }));
    case 'rotate_key':
      return w.call('rotate_key', deviceKeyScVal(c.key));
    default:
      return w.call(c.fn);
  }
}

export class InvalidOwnerTxError extends Error {
  constructor(readonly detail: string) {
    super(detail);
  }
}

function fail(detail: string): never {
  throw new InvalidOwnerTxError(detail);
}

export interface CheckedOwnerTx {
  walletId: string;
  fn: OwnerFunction;
  source: string;
  /** For `rotate_key`: the new device key (the caller checks it is the registered one). */
  rotateKey?: DeviceKeyValue;
}

/**
 * Checks a (signed) owner transaction before submission. It must be exactly one
 * `invokeHostFunction` calling one of OWNER_FUNCTIONS on a contract, from the transaction source,
 * with only source-account authorization entries for that same call (no sub-invocations), a fee
 * of at most 1 XLM and, with `requireSignature`, at least one signature. Whether the wallet is
 * registered is checked by the caller.
 */
export function checkOwnerTx(tx: Transaction | FeeBumpTransaction, opts: { requireSignature: boolean }): CheckedOwnerTx {
  if (tx instanceof FeeBumpTransaction) fail('fee-bump transactions are not accepted');
  if (tx.operations.length !== 1) fail('exactly one operation is required');
  const op = tx.operations[0]!;
  if (op.type !== 'invokeHostFunction') fail('the operation must be invokeHostFunction');
  if (op.source !== undefined && op.source !== tx.source) fail('the operation source must be the transaction source');
  if (!StrKey.isValidEd25519PublicKey(tx.source)) fail('the source must be a G-address');
  const hf = op.func;
  if (hf.type !== 'hostFunctionTypeInvokeContract') fail('the host function must invoke a contract');
  const call = hf.invokeContract;
  if (call.contractAddress.type !== 'scAddressTypeContract') fail('the target must be a contract');
  const walletId = Address.fromScAddress(call.contractAddress).toString();
  const fn = call.functionName.toString();
  if (!(OWNER_FUNCTIONS as readonly string[]).includes(fn)) fail(`function ${fn} is not an owner action`);

  for (const entry of op.auth ?? []) {
    if (entry.credentials.type !== 'sorobanCredentialsSourceAccount') fail('only source-account authorization is accepted');
    const root = entry.rootInvocation;
    if (root.subInvocations.length > 0) fail('authorization must not have sub-invocations');
    const f = root.function;
    if (f.type !== 'sorobanAuthorizedFunctionTypeContractFn') fail('authorization must be for the contract call');
    const a = f.contractFn;
    if (Address.fromScAddress(a.contractAddress).toString() !== walletId || a.functionName.toString() !== fn) {
      fail('authorization does not match the call');
    }
  }
  if (BigInt(tx.fee) > MAX_OWNER_TX_FEE) fail(`fee ${tx.fee} is above ${MAX_OWNER_TX_FEE} stroops`);
  if (opts.requireSignature && tx.signatures.length === 0) fail('the transaction is not signed');
  if (fn === 'rotate_key') {
    const key = deviceKeyFromScVal(call.args[0]);
    if (call.args.length !== 1 || !key) fail('rotate_key needs one DeviceKey argument');
    return { walletId, fn, source: tx.source, rotateKey: key };
  }
  return { walletId, fn: fn as OwnerFunction, source: tx.source };
}

/** Device wallet contract errors (`contracts/device-wallet`, enum Error) by number. */
export const WALLET_ERROR_NAMES: Record<number, string> = {
  1: 'ContextNotAllowed',
  2: 'BadArguments',
  3: 'AmountNotPositive',
  4: 'PayeeNotAllowed',
  5: 'OverPerTxLimit',
  6: 'OverDailyLimit',
  7: 'InvalidPolicy',
  8: 'KeyRevoked',
  9: 'InvalidKey',
  10: 'NoPendingOwner',
};

/**
 * A readable reason for a failed owner-action simulation. The token (SAC) also uses error #10
 * (balance), so for `withdraw` a balance error wins over the wallet's #10.
 */
export function simulationReason(fn: OwnerFunction, error: string): string {
  if (/Error\(Auth, /.test(error)) return 'NotAuthorized';
  if (fn === 'withdraw' && /balance is not sufficient|resulting balance is not within|Error\(Contract, #10\)/i.test(error)) {
    return 'InsufficientBalance';
  }
  const m = /Error\(Contract, #(\d+)\)/.exec(error);
  if (m) return WALLET_ERROR_NAMES[Number(m[1])] ?? `ContractError${m[1]}`;
  return 'Error';
}
