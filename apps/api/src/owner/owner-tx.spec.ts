import { Account, Address, Asset, FeeBumpTransaction, Keypair, Networks, Operation, scValToNative, StrKey, TransactionBuilder, xdr } from '@stellar/stellar-sdk';
import {
  checkOwnerTx,
  describeCall,
  deviceKeyFromHex,
  deviceKeyFromScVal,
  deviceKeyScVal,
  InvalidOwnerTxError,
  MAX_I128,
  ownerOperation,
  OwnerTxBody,
  policyScVal,
  simulationReason,
  toOwnerCall,
  type OwnerTxRequest,
} from './owner-tx.js';

const WALLET = StrKey.encodeContract(Buffer.alloc(32, 7));
const OTHER = StrKey.encodeContract(Buffer.alloc(32, 9));
const OWNER = Keypair.random();
const G = () => Keypair.random().publicKey();
/** A registered P-256 device key (uncompressed point, hex). */
const REG_KEY = '04' + 'ab'.repeat(64);

const parse = (b: unknown) => OwnerTxBody.safeParse(b);
const ok = (b: unknown): OwnerTxRequest => {
  const r = parse(b);
  if (!r.success) throw new Error(JSON.stringify(r.error.issues));
  return r.data;
};

describe('OwnerTxBody', () => {
  const base = { walletId: WALLET, source: OWNER.publicKey() };

  it('accepts the four actions with valid arguments', () => {
    expect(ok({ ...base, action: 'set_policy', args: { perTx: '10000000', daily: '50000000', payees: [G(), OTHER] } }).action).toBe('set_policy');
    expect(ok({ ...base, action: 'revoke_key' }).action).toBe('revoke_key');
    expect(ok({ ...base, action: 'revoke_key', args: {} }).action).toBe('revoke_key');
    expect(ok({ ...base, action: 'withdraw', args: { amount: '1' } }).action).toBe('withdraw');
    expect(ok({ ...base, action: 'accept_owner' }).action).toBe('accept_owner');
    expect(ok({ ...base, action: 'set_policy', args: { perTx: MAX_I128.toString(), daily: MAX_I128.toString(), payees: [] } })).toBeTruthy();
  });

  it('refuses bad amounts, perTx above daily, too many or duplicate payees, bad addresses, unknown actions', () => {
    const policy = (args: object) => parse({ ...base, action: 'set_policy', args: { perTx: '10', daily: '20', payees: [], ...args } }).success;
    expect(policy({ perTx: '0' })).toBe(false);
    expect(policy({ perTx: '-5' })).toBe(false);
    expect(policy({ perTx: '1.5' })).toBe(false);
    expect(policy({ perTx: '010' })).toBe(false);
    expect(policy({ daily: (MAX_I128 + 1n).toString() })).toBe(false);
    expect(policy({ perTx: 10 })).toBe(false); // number, not a string
    expect(policy({ perTx: '21' })).toBe(false); // above daily
    expect(policy({ payees: Array.from({ length: 21 }, G) })).toBe(false);
    expect(policy({ payees: Array.from({ length: 20 }, G) })).toBe(true);
    const dup = G();
    expect(policy({ payees: [dup, dup] })).toBe(false);
    expect(policy({ payees: ['GABC'] })).toBe(false);
    // Muxed addresses are refused.
    expect(policy({ payees: [StrKey.encodeMed25519PublicKey(Buffer.alloc(40, 1))] })).toBe(false);
    expect(policy({ extra: 1 })).toBe(false);

    expect(parse({ ...base, action: 'withdraw', args: { amount: '0' } }).success).toBe(false);
    expect(parse({ ...base, action: 'withdraw', args: { amount: '5', to: 'nope' } }).success).toBe(false);
    expect(parse({ ...base, action: 'revoke_key', args: { x: 1 } }).success).toBe(false);
    expect(parse({ ...base, action: 'upgrade' }).success).toBe(false);
    expect(parse({ ...base, action: 'propose_owner' }).success).toBe(false);
    expect(parse({ ...base, source: WALLET, action: 'revoke_key' }).success).toBe(false); // source must be a G-address
    expect(parse({ ...base, walletId: OWNER.publicKey(), action: 'revoke_key' }).success).toBe(false);
  });

  it('restores the registered device key with rotate_key', () => {
    const call = toOwnerCall(ok({ ...base, action: 'restore_key' }), REG_KEY.toUpperCase());
    expect(call).toEqual({ fn: 'rotate_key', key: { type: 'P256', hex: REG_KEY } });
    expect(describeCall(call)).toEqual({ keyType: 'P256', publicKey: REG_KEY });
    expect(parse({ ...base, action: 'restore_key', args: { key: REG_KEY } }).success).toBe(false);
    expect(() => toOwnerCall(ok({ ...base, action: 'restore_key' }), 'abcd')).toThrow(InvalidOwnerTxError);
  });

  it('defaults the withdraw recipient to the source', () => {
    expect(toOwnerCall(ok({ ...base, action: 'withdraw', args: { amount: '25' } }), REG_KEY)).toEqual({ fn: 'withdraw', to: OWNER.publicKey(), amount: 25n });
    const to = G();
    expect(describeCall(toOwnerCall(ok({ ...base, action: 'withdraw', args: { amount: '25', to } }), REG_KEY))).toEqual({ to, amount: '25' });
  });
});

describe('builders', () => {
  it('encodes Policy as the contract map (sorted symbol keys, i128 amounts)', () => {
    const payee = G();
    const v = policyScVal({ perTx: 10n, daily: 50n, payees: [payee, WALLET] });
    expect(v.type).toBe('scvMap');
    expect(v.type === 'scvMap' && v.map!.map((e) => e.key.type === 'scvSymbol' && e.key.sym.toString())).toEqual(['daily', 'payees', 'per_tx']);
    expect(scValToNative(v)).toEqual({ daily: 50n, payees: [payee, WALLET], per_tx: 10n });
  });

  it('calls the wallet function with its arguments', () => {
    const op = ownerOperation(WALLET, { fn: 'withdraw', to: OWNER.publicKey(), amount: 7n });
    const tx = new TransactionBuilder(new Account(OWNER.publicKey(), '1'), { fee: '100', networkPassphrase: Networks.TESTNET }).addOperation(op).setTimeout(30).build();
    const o = tx.operations[0]!;
    if (o.type !== 'invokeHostFunction' || o.func.type !== 'hostFunctionTypeInvokeContract') throw new Error('not a contract call');
    expect(Address.fromScAddress(o.func.invokeContract.contractAddress).toString()).toBe(WALLET);
    expect(o.func.invokeContract.functionName.toString()).toBe('withdraw');
    expect(o.func.invokeContract.args.map((a) => scValToNative(a))).toEqual([OWNER.publicKey(), 7n]);
    const rev = ownerOperation(WALLET, { fn: 'revoke_key' });
    expect(rev).toBeTruthy();
  });
});

function sourceAuth(contract: string, fn: string, subs: xdr.SorobanAuthorizedInvocation[] = []) {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({ contractAddress: new Address(contract).toScAddress(), functionName: fn, args: [] }),
      ),
      subInvocations: subs,
    }),
  });
}

function addressAuth(contract: string, fn: string) {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: new Address(G()).toScAddress(),
        nonce: 1n,
        signatureExpirationLedger: 10,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: sourceAuth(contract, fn).rootInvocation,
  });
}

interface TxOpts {
  contract?: string;
  fn?: string;
  args?: xdr.ScVal[];
  auth?: xdr.SorobanAuthorizationEntry[];
  fee?: string;
  ops?: number;
  opSource?: string;
  sign?: boolean;
}

function ownerTx(o: TxOpts = {}) {
  const contract = o.contract ?? WALLET;
  const fn = o.fn ?? 'revoke_key';
  const hf = xdr.HostFunction.hostFunctionTypeInvokeContract(
    new xdr.InvokeContractArgs({ contractAddress: new Address(contract).toScAddress(), functionName: fn, args: o.args ?? [] }),
  );
  const b = new TransactionBuilder(new Account(OWNER.publicKey(), '1'), { fee: o.fee ?? '10000', networkPassphrase: Networks.TESTNET });
  for (let i = 0; i < (o.ops ?? 1); i++) {
    b.addOperation(Operation.invokeHostFunction({ func: hf, auth: o.auth ?? [sourceAuth(contract, fn)], ...(o.opSource ? { source: o.opSource } : {}) }));
  }
  const tx = b.setTimeout(300).build();
  if (o.sign ?? true) tx.sign(OWNER);
  return tx;
}

describe('checkOwnerTx', () => {
  it('accepts a signed owner call with source-account authorization', () => {
    for (const fn of ['set_policy', 'revoke_key', 'withdraw', 'accept_owner']) {
      expect(checkOwnerTx(ownerTx({ fn }), { requireSignature: true })).toEqual({ walletId: WALLET, fn, source: OWNER.publicKey() });
    }
    expect(checkOwnerTx(ownerTx({ auth: [] }), { requireSignature: true }).fn).toBe('revoke_key');
    expect(checkOwnerTx(ownerTx({ opSource: OWNER.publicKey() }), { requireSignature: true }).fn).toBe('revoke_key');
  });

  it('returns the new key of a rotate_key call and refuses malformed keys', () => {
    const key = deviceKeyFromHex(REG_KEY);
    const checked = checkOwnerTx(ownerTx({ fn: 'rotate_key', args: [deviceKeyScVal(key)] }), { requireSignature: true });
    expect(checked).toEqual({ walletId: WALLET, fn: 'rotate_key', source: OWNER.publicKey(), rotateKey: key });
    const ed = deviceKeyFromHex('11'.repeat(32));
    expect(deviceKeyFromScVal(deviceKeyScVal(ed))).toEqual({ type: 'Ed25519', hex: '11'.repeat(32) });
    const bad = xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('P256'), xdr.ScVal.scvBytes(Buffer.alloc(32))]);
    expect(() => checkOwnerTx(ownerTx({ fn: 'rotate_key', args: [bad] }), { requireSignature: true })).toThrow(/DeviceKey/);
    expect(() => checkOwnerTx(ownerTx({ fn: 'rotate_key' }), { requireSignature: true })).toThrow(/DeviceKey/);
  });

  const refused = (o: TxOpts, re: RegExp, requireSignature = true) => {
    expect(() => checkOwnerTx(ownerTx(o), { requireSignature })).toThrow(InvalidOwnerTxError);
    expect(() => checkOwnerTx(ownerTx(o), { requireSignature })).toThrow(re);
  };

  it('refuses other functions, extra auth, sub-invocations, high fees, several operations and unsigned envelopes', () => {
    refused({ fn: 'upgrade' }, /not an owner action/);
    refused({ fn: 'propose_owner' }, /not an owner action/);
    refused({ fn: 'withdraw', auth: [addressAuth(WALLET, 'withdraw')] }, /source-account/);
    refused({ fn: 'withdraw', auth: [sourceAuth(WALLET, 'withdraw', [sourceAuth(OTHER, 'transfer').rootInvocation])] }, /sub-invocations/);
    refused({ fn: 'withdraw', auth: [sourceAuth(OTHER, 'withdraw')] }, /does not match/);
    refused({ fn: 'withdraw', auth: [sourceAuth(WALLET, 'set_policy')] }, /does not match/);
    refused({ fee: '10000001' }, /fee/);
    refused({ ops: 2 }, /exactly one operation/);
    refused({ opSource: G() }, /operation source/);
    refused({ sign: false }, /not signed/);
    expect(checkOwnerTx(ownerTx({ sign: false }), { requireSignature: false }).fn).toBe('revoke_key');
  });

  it('refuses fee bumps and non-contract operations', () => {
    const inner = ownerTx();
    const bump = TransactionBuilder.buildFeeBumpTransaction(OWNER, '20000', inner, Networks.TESTNET);
    expect(bump).toBeInstanceOf(FeeBumpTransaction);
    expect(() => checkOwnerTx(bump, { requireSignature: true })).toThrow(/fee-bump/);

    const pay = new TransactionBuilder(new Account(OWNER.publicKey(), '1'), { fee: '100', networkPassphrase: Networks.TESTNET })
      .addOperation(Operation.payment({ destination: G(), asset: Asset.native(), amount: '1' }))
      .setTimeout(30)
      .build();
    pay.sign(OWNER);
    expect(() => checkOwnerTx(pay, { requireSignature: true })).toThrow(/invokeHostFunction/);
  });
});

describe('simulationReason', () => {
  it('names wallet errors, auth failures and withdraw balance errors', () => {
    expect(simulationReason('set_policy', 'HostError: Error(Contract, #7)')).toBe('InvalidPolicy');
    expect(simulationReason('accept_owner', 'HostError: Error(Contract, #10)')).toBe('NoPendingOwner');
    expect(simulationReason('withdraw', 'HostError: Error(Contract, #10) balance is not sufficient')).toBe('InsufficientBalance');
    expect(simulationReason('revoke_key', 'HostError: Error(Auth, InvalidAction)')).toBe('NotAuthorized');
    expect(simulationReason('withdraw', 'HostError: Error(Contract, #3)')).toBe('AmountNotPositive');
    expect(simulationReason('withdraw', 'something else')).toBe('Error');
    expect(simulationReason('withdraw', 'Error(Contract, #99)')).toBe('ContractError99');
  });
});
