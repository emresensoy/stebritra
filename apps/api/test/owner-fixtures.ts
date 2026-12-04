import { Address, nativeToScVal, rpc, xdr } from '@stellar/stellar-sdk';
import { instanceKey } from '../src/owner/wallet-state.js';

/** Test helpers for the owner panel: device wallet `info()` values and instance entries. */

export interface InfoFixture {
  owner: string;
  keyActive?: boolean;
  token: string;
  perTx?: bigint;
  daily?: bigint;
  payees?: string[];
  spentToday?: bigint;
  day?: bigint;
}

const sym = (s: string) => xdr.ScVal.scvSymbol(s);
const entry = (key: xdr.ScVal, val: xdr.ScVal) => new xdr.ScMapEntry({ key, val });

/** `WalletInfo` as the contract returns it (map with sorted symbol keys). */
export function infoScVal(f: InfoFixture): xdr.ScVal {
  const policy = xdr.ScVal.scvMap([
    entry(sym('daily'), nativeToScVal(f.daily ?? 50_000_000n, { type: 'i128' })),
    entry(sym('payees'), xdr.ScVal.scvVec((f.payees ?? []).map((a) => new Address(a).toScVal()))),
    entry(sym('per_tx'), nativeToScVal(f.perTx ?? 10_000_000n, { type: 'i128' })),
  ]);
  return xdr.ScVal.scvMap([
    entry(sym('day'), nativeToScVal(f.day ?? 20_791n, { type: 'u64' })),
    entry(sym('key_active'), xdr.ScVal.scvBool(f.keyActive ?? true)),
    entry(sym('owner'), new Address(f.owner).toScVal()),
    entry(sym('policy'), policy),
    entry(sym('spent_today'), nativeToScVal(f.spentToday ?? 0n, { type: 'i128' })),
    entry(sym('token'), new Address(f.token).toScVal()),
  ]);
}

const variant = (name: string) => xdr.ScVal.scvVec([sym(name)]);

/** The wallet's instance entry data, with an optional P-256 key and pending owner. */
export function instanceEntryData(walletId: string, o: { p256Key?: Uint8Array | null; pendingOwner?: string | null; owner: string }): xdr.LedgerEntryData {
  const storage: xdr.ScMapEntry[] = [];
  if (o.p256Key) storage.push(entry(variant('Key'), xdr.ScVal.scvVec([sym('P256'), xdr.ScVal.scvBytes(o.p256Key)])));
  storage.push(entry(variant('Owner'), new Address(o.owner).toScVal()));
  if (o.pendingOwner) storage.push(entry(variant('PendingOwner'), new Address(o.pendingOwner).toScVal()));
  const instance = new xdr.ScContractInstance({ executable: xdr.ContractExecutable.contractExecutableWasm(new Uint8Array(32)), storage });
  return xdr.LedgerEntryData.contractData(
    new xdr.ContractDataEntry({
      ext: xdr.ExtensionPoint.v0(),
      contract: new Address(walletId).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent,
      val: xdr.ScVal.scvContractInstance(instance),
    }),
  );
}

/** A `getLedgerEntries` answer with the wallet's instance entry (or none). */
export function ledgerEntries(walletId: string, data: xdr.LedgerEntryData | null): rpc.Api.GetLedgerEntriesResponse {
  return { latestLedger: 1000, entries: data ? [{ key: instanceKey(walletId), val: data }] : [] };
}
