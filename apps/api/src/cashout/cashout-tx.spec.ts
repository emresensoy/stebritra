import { Account, Asset, Keypair, Memo, Networks, Operation, TransactionBuilder } from '@stellar/stellar-sdk';
import { buildTrustlineTx, checkGaianPayment, checkSignedCashoutTx, InvalidCashoutTxError, toBaseUnits } from './cashout-tx.js';

const PASS = Networks.TESTNET;
const USDC = new Asset('USDC', 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5');
const OWNER = Keypair.random();
const DEPOSIT = Keypair.random().publicKey();
const MEMO = 'fa3308a7b85e';

/** A payment shaped like Gaian's `encodedTransaction`. */
function gaianTx(o: { dest?: string; amount?: string; asset?: Asset; memo?: string; source?: string; extraOp?: boolean; timeout?: number; fee?: string } = {}) {
  const b = new TransactionBuilder(new Account(o.source ?? OWNER.publicKey(), '41'), { fee: o.fee ?? '100', networkPassphrase: PASS })
    .addOperation(Operation.payment({ destination: o.dest ?? DEPOSIT, asset: o.asset ?? USDC, amount: o.amount ?? '4.0689789' }))
    .addMemo(Memo.text(o.memo ?? MEMO))
    .setTimeout(o.timeout ?? 180);
  if (o.extraOp) b.addOperation(Operation.bumpSequence({ bumpTo: '99' }));
  return b.build();
}

const expected = { source: OWNER.publicKey(), depositAddress: DEPOSIT, asset: USDC, amount: 40_689_789n, memo: MEMO, notAfter: 4_000_000_000 };
const fail = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    if (e instanceof InvalidCashoutTxError) return e.detail;
    throw e;
  }
  throw new Error('expected InvalidCashoutTxError');
};

describe('toBaseUnits', () => {
  it('parses Stellar amounts', () => {
    expect(toBaseUnits('4.0689789')).toBe(40_689_789n);
    expect(toBaseUnits('5')).toBe(50_000_000n);
    expect(toBaseUnits('0.1')).toBe(1_000_000n);
    expect(toBaseUnits('922337203685.4775807')).toBe((1n << 63n) - 1n);
  });
  it('refuses malformed amounts', () => {
    for (const v of ['', '-1', '1.12345678', '1e3', ' 1']) expect(() => toBaseUnits(v)).toThrow(InvalidCashoutTxError);
  });
});

describe('checkGaianPayment', () => {
  it('accepts the order payment and answers its hash', () => {
    const tx = gaianTx();
    expect(checkGaianPayment(tx.toXDR(), PASS, expected)).toBe(Buffer.from(tx.hash()).toString('hex'));
  });

  it('refuses anything that differs from the order', () => {
    expect(fail(() => checkGaianPayment(gaianTx({ dest: Keypair.random().publicKey() }).toXDR(), PASS, expected))).toMatch(/deposit address/);
    expect(fail(() => checkGaianPayment(gaianTx({ amount: '4.068979' }).toXDR(), PASS, expected))).toMatch(/amount/);
    expect(fail(() => checkGaianPayment(gaianTx({ asset: new Asset('USDC', Keypair.random().publicKey()) }).toXDR(), PASS, expected))).toMatch(/asset/);
    expect(fail(() => checkGaianPayment(gaianTx({ memo: 'other' }).toXDR(), PASS, expected))).toMatch(/memo/);
    expect(fail(() => checkGaianPayment(gaianTx({ source: Keypair.random().publicKey() }).toXDR(), PASS, expected))).toMatch(/source/);
    expect(fail(() => checkGaianPayment(gaianTx({ extraOp: true }).toXDR(), PASS, expected))).toMatch(/exactly one/);
    expect(fail(() => checkGaianPayment(gaianTx({ timeout: 0 }).toXDR(), PASS, expected))).toMatch(/expiry/);
    expect(fail(() => checkGaianPayment(gaianTx({ fee: '2000000' }).toXDR(), PASS, expected))).toMatch(/fee/);
    expect(fail(() => checkGaianPayment('not xdr', PASS, expected))).toMatch(/envelope/);
    expect(fail(() => checkGaianPayment(gaianTx().toXDR(), PASS, { ...expected, notAfter: 1 }))).toMatch(/valid too long/);
  });

  it('refuses an already signed transaction', () => {
    const tx = gaianTx();
    tx.sign(OWNER);
    expect(fail(() => checkGaianPayment(tx.toXDR(), PASS, expected))).toMatch(/already signed/);
  });
});

describe('checkSignedCashoutTx', () => {
  it('accepts the signed order payment with the stored hash only', () => {
    const tx = gaianTx();
    const hash = Buffer.from(tx.hash()).toString('hex');
    tx.sign(OWNER);
    expect(checkSignedCashoutTx(tx.toXDR(), PASS, { kind: 'payment', source: OWNER.publicKey(), asset: USDC, hash }).hash).toBe(hash);
    const other = gaianTx({ amount: '1' });
    other.sign(OWNER);
    expect(fail(() => checkSignedCashoutTx(other.toXDR(), PASS, { kind: 'payment', source: OWNER.publicKey(), asset: USDC, hash }))).toMatch(/not the transaction/);
  });

  it('refuses an unsigned transaction', () => {
    const tx = gaianTx();
    expect(fail(() => checkSignedCashoutTx(tx.toXDR(), PASS, { kind: 'payment', source: OWNER.publicKey(), asset: USDC, hash: Buffer.from(tx.hash()).toString('hex') }))).toMatch(
      /not signed/,
    );
  });

  it('accepts the USDC trustline it built and nothing else', () => {
    const tx = buildTrustlineTx(new Account(OWNER.publicKey(), '7'), USDC, PASS, 300);
    tx.sign(OWNER);
    expect(checkSignedCashoutTx(tx.toXDR(), PASS, { kind: 'trustline', source: OWNER.publicKey(), asset: USDC }).kind).toBe('trustline');

    const other = buildTrustlineTx(new Account(OWNER.publicKey(), '7'), new Asset('EURC', USDC.getIssuer()), PASS, 300);
    other.sign(OWNER);
    expect(fail(() => checkSignedCashoutTx(other.toXDR(), PASS, { kind: 'trustline', source: OWNER.publicKey(), asset: USDC }))).toMatch(/not for USDC/);

    const remove = new TransactionBuilder(new Account(OWNER.publicKey(), '7'), { fee: '100', networkPassphrase: PASS })
      .addOperation(Operation.changeTrust({ asset: USDC, limit: '0' }))
      .setTimeout(300)
      .build();
    remove.sign(OWNER);
    expect(fail(() => checkSignedCashoutTx(remove.toXDR(), PASS, { kind: 'trustline', source: OWNER.publicKey(), asset: USDC }))).toMatch(/zero limit/);

    const pay = gaianTx();
    pay.sign(OWNER);
    expect(fail(() => checkSignedCashoutTx(pay.toXDR(), PASS, { kind: 'trustline', source: OWNER.publicKey(), asset: USDC }))).toMatch(/changeTrust/);
  });
});
