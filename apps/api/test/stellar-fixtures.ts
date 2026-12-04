import { createPrivateKey, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { Address, authorizeEntry, Keypair, nativeToScVal, Networks, rpc, SorobanDataBuilder, StrKey, xdr } from '@stellar/stellar-sdk';

/** Test helpers: device-wallet authorization entries built with the SDK, and RPC answers. */

export const USDC = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';

export function randomContractId(): string {
  return StrKey.encodeContract(Buffer.from(Keypair.random().rawPublicKey()));
}

export interface EntryOptions {
  wallet: string;
  to: string;
  amount: bigint;
  token?: string;
  fn?: string;
  /** Overrides the `from` argument (default: wallet). */
  from?: string;
  args?: xdr.ScVal[];
  subInvocations?: xdr.SorobanAuthorizedInvocation[];
  expirationLedger: number;
  /** Signature bytes (default 64 zero bytes). `null` leaves the entry unsigned (void). */
  signature?: Uint8Array | null;
  /** Sign the real payload with this P-256 key (raw r‖s, low-S), like the chip. */
  p256Key?: KeyObject;
  credentials?: 'address' | 'addressV2' | 'sourceAccount';
  networkPassphrase?: string;
}

export function invocation(contract: string, fn: string, args: xdr.ScVal[], subs: xdr.SorobanAuthorizedInvocation[] = []) {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({ contractAddress: new Address(contract).toScAddress(), functionName: fn, args }),
    ),
    subInvocations: subs,
  });
}

const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

/** ECDSA P-256 over sha256(preimage) = the Soroban payload; raw r‖s with low-S. */
export function p256Sign(key: KeyObject, preimage: Uint8Array): Uint8Array {
  const sig = sign('sha256', preimage, { key, dsaEncoding: 'ieee-p1363' });
  let s = BigInt('0x' + sig.subarray(32).toString('hex'));
  if (s > P256_N / 2n) s = P256_N - s;
  return Buffer.concat([sig.subarray(0, 32), Buffer.from(s.toString(16).padStart(64, '0'), 'hex')]);
}

export function newP256Key(): { privateKey: KeyObject; publicKeySec1: Buffer } {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const pub = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, 'base64url'), Buffer.from(jwk.y!, 'base64url')]);
  return { privateKey: createPrivateKey(privateKey.export({ format: 'pem', type: 'pkcs8' })), publicKeySec1: pub };
}

/** A signed (by default) device payment entry, as base64 XDR. */
export async function makeEntry(o: EntryOptions): Promise<string> {
  const args = o.args ?? [
    new Address(o.from ?? o.wallet).toScVal(),
    new Address(o.to).toScVal(),
    nativeToScVal(o.amount, { type: 'i128' }),
  ];
  const root = invocation(o.token ?? USDC, o.fn ?? 'transfer', args, o.subInvocations ?? []);
  if (o.credentials === 'sourceAccount') {
    return new xdr.SorobanAuthorizationEntry({ credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(), rootInvocation: root }).toXDR(
      'base64',
    );
  }
  const addrCreds = new xdr.SorobanAddressCredentials({
    address: new Address(o.wallet).toScAddress(),
    nonce: BigInt(Math.floor(Math.random() * 1e12)),
    signatureExpirationLedger: 0,
    signature: xdr.ScVal.scvVoid(),
  });
  const unsigned = new xdr.SorobanAuthorizationEntry({
    credentials:
      o.credentials === 'addressV2'
        ? xdr.SorobanCredentials.sorobanCredentialsAddressV2(addrCreds)
        : xdr.SorobanCredentials.sorobanCredentialsAddress(addrCreds),
    rootInvocation: root,
  });
  if (o.signature === null) {
    const c = unsigned.credentials as xdr.SorobanCredentialsAddress;
    return new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
        new xdr.SorobanAddressCredentials({
          address: c.address.address,
          nonce: c.address.nonce,
          signatureExpirationLedger: o.expirationLedger,
          signature: xdr.ScVal.scvVoid(),
        }),
      ),
      rootInvocation: root,
    }).toXDR('base64');
  }
  const signed = await authorizeEntry(
    unsigned,
    async (preimage) => ({
      signatureScVal: xdr.ScVal.scvBytes(o.p256Key ? p256Sign(o.p256Key, preimage.toXDR()) : (o.signature ?? new Uint8Array(64))),
      address: o.wallet,
    }),
    o.expirationLedger,
    o.networkPassphrase ?? Networks.TESTNET,
    o.wallet,
  );
  return signed.toXDR('base64');
}

/** Parsed `simulateTransaction` answers as `rpc.Server` returns them. */
export function simSuccess(retval: xdr.ScVal = xdr.ScVal.scvVoid(), minResourceFee = '50000'): rpc.Api.SimulateTransactionResponse {
  return rpc.parseRawSimulation({
    id: 'x',
    latestLedger: 1000,
    minResourceFee,
    transactionData: new SorobanDataBuilder().build().toXDR('base64'),
    results: [{ auth: [], xdr: retval.toXDR('base64') }],
    cost: { cpuInsns: '0', memBytes: '0' },
  } as unknown as rpc.Api.RawSimulateTransactionResponse);
}

export function simError(error: string): rpc.Api.SimulateTransactionResponse {
  return rpc.parseRawSimulation({ id: 'x', latestLedger: 1000, error, events: [] } as unknown as rpc.Api.RawSimulateTransactionResponse);
}

/** The contract function a simulated transaction calls, e.g. `transfer` or `preflight`. */
export function calledFunction(tx: { operations: unknown[] }): string {
  const op = tx.operations[0] as { func?: xdr.HostFunction };
  const hf = op.func;
  if (!hf || hf.type !== 'hostFunctionTypeInvokeContract') return '?';
  return hf.invokeContract.functionName.toString();
}
