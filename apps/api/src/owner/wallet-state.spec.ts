import { Keypair, StrKey, xdr } from '@stellar/stellar-sdk';
import { infoScVal, instanceEntryData } from '../../test/owner-fixtures.js';
import { decodeInstanceExtras, decodeWalletInfo, instanceKey } from './wallet-state.js';

const WALLET = StrKey.encodeContract(Buffer.alloc(32, 3));
const TOKEN = StrKey.encodeContract(Buffer.alloc(32, 4));
const OWNER = Keypair.random().publicKey();
const PAYEE = Keypair.random().publicKey();

describe('decodeWalletInfo', () => {
  it('decodes the contract struct', () => {
    const info = decodeWalletInfo(infoScVal({ owner: OWNER, token: TOKEN, keyActive: false, perTx: 10n, daily: 50n, payees: [PAYEE], spentToday: 7n, day: 20_791n }));
    expect(info).toEqual({ owner: OWNER, keyActive: false, token: TOKEN, policy: { perTx: 10n, daily: 50n, payees: [PAYEE] }, spentToday: 7n, day: 20_791 });
  });

  it('refuses other shapes', () => {
    expect(() => decodeWalletInfo(xdr.ScVal.scvVoid())).toThrow(/WalletInfo/);
    expect(() => decodeWalletInfo(xdr.ScVal.scvMap([]))).toThrow();
  });
});

describe('decodeInstanceExtras', () => {
  it('reads the device key and the pending owner from instance storage', () => {
    const key = new Uint8Array(65).fill(0xab);
    key[0] = 0x04;
    const pending = Keypair.random().publicKey();
    const out = decodeInstanceExtras(instanceEntryData(WALLET, { owner: OWNER, p256Key: key, pendingOwner: pending }));
    expect(out).toEqual({ key: { type: 'P256', publicKeyHex: Buffer.from(key).toString('hex') }, pendingOwner: pending });
  });

  it('returns nulls for a revoked key and no pending owner', () => {
    expect(decodeInstanceExtras(instanceEntryData(WALLET, { owner: OWNER }))).toEqual({ key: null, pendingOwner: null });
  });

  it('builds the instance ledger key of a contract', () => {
    const k = instanceKey(WALLET);
    expect(k.type).toBe('contractData');
  });
});
