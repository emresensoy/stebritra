import { Address, scValToNative, StrKey, xdr } from '@stellar/stellar-sdk';
import { decodeDeviceKey, type DeviceKey } from '../devices/wallet-key.js';

/** The device wallet's `info()` (`contracts/device-wallet`, struct WalletInfo), decoded. */
export interface WalletInfo {
  owner: string;
  keyActive: boolean;
  token: string;
  policy: { perTx: bigint; daily: bigint; payees: string[] };
  spentToday: bigint;
  day: number;
}

/** What the contract instance's storage tells beyond `info()`: the device key and a pending owner. */
export interface InstanceExtras {
  key: DeviceKey | null;
  /** `DataKey::PendingOwner`; the contract has no getter for it, so it is read from the instance. */
  pendingOwner: string | null;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function bigintField(o: Record<string, unknown>, k: string): bigint {
  const v = o[k];
  if (typeof v !== 'bigint') throw new Error(`info().${k} is not an integer`);
  return v;
}

function addressField(v: unknown, what: string): string {
  if (typeof v !== 'string' || !(StrKey.isValidEd25519PublicKey(v) || StrKey.isValidContract(v))) {
    throw new Error(`${what} is not an address`);
  }
  return v;
}

/** Decodes the `info()` return value. Throws on any other shape. */
export function decodeWalletInfo(val: xdr.ScVal): WalletInfo {
  const n: unknown = scValToNative(val);
  if (!isRecord(n) || !isRecord(n.policy)) throw new Error('info() is not a WalletInfo');
  const p = n.policy;
  if (typeof n.key_active !== 'boolean') throw new Error('info().key_active is not a bool');
  if (!Array.isArray(p.payees)) throw new Error('info().policy.payees is not a list');
  return {
    owner: addressField(n.owner, 'info().owner'),
    keyActive: n.key_active,
    token: addressField(n.token, 'info().token'),
    policy: {
      perTx: bigintField(p, 'per_tx'),
      daily: bigintField(p, 'daily'),
      payees: p.payees.map((x, i) => addressField(x, `info().policy.payees[${i}]`)),
    },
    spentToday: bigintField(n, 'spent_today'),
    day: Number(bigintField(n, 'day')),
  };
}

/** Ledger key of a contract's instance entry. */
export function instanceKey(contractId: string): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(contractId).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent,
    }),
  );
}

/** A unit enum variant key such as `DataKey::PendingOwner` = `Vec[Symbol("PendingOwner")]`. */
function variantName(k: xdr.ScVal): string | null {
  if (k.type !== 'scvVec') return null;
  const v = k.vec;
  if (!v || v.length !== 1 || v[0]!.type !== 'scvSymbol') return null;
  return v[0]!.sym.toString();
}

/**
 * Reads `DataKey::Key` and `DataKey::PendingOwner` from the wallet's instance entry (the result of
 * `getLedgerEntries(instanceKey(wallet))`). Missing keys are null.
 */
export function decodeInstanceExtras(data: xdr.LedgerEntryData): InstanceExtras {
  if (data.type !== 'contractData') throw new Error('not a contract data entry');
  const val = data.contractData.val;
  if (val.type !== 'scvContractInstance') throw new Error('not a contract instance');
  const storage = val.instance.storage ?? [];
  const out: InstanceExtras = { key: null, pendingOwner: null };
  for (const e of storage) {
    const name = variantName(e.key);
    if (name === 'Key') out.key = decodeDeviceKey(e.val);
    else if (name === 'PendingOwner') out.pendingOwner = Address.fromScVal(e.val).toString();
  }
  return out;
}
