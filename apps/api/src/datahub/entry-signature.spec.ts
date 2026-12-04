import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { Address, authorizeEntry, Keypair, nativeToScVal, Networks, xdr } from '@stellar/stellar-sdk';
import { invocation, makeEntry, newP256Key, randomContractId, USDC } from '../../test/stellar-fixtures.js';
import { InvalidEntryError, parseAuthEntry, verifyEntrySignature } from './entry-validation.js';

const WALLET = randomContractId();
const TO = Keypair.random().publicKey();
const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

const parsed = (b64: string) => parseAuthEntry(b64, { token: USDC });
const check = (b64: string, keyHex: string, passphrase = Networks.TESTNET) => () => verifyEntrySignature(parsed(b64), keyHex, passphrase);

describe('verifyEntrySignature', () => {
  const device = newP256Key();
  const keyHex = device.publicKeySec1.toString('hex');
  const entry = (o: Partial<Parameters<typeof makeEntry>[0]> = {}) =>
    makeEntry({ wallet: WALLET, to: TO, amount: 500_000n, expirationLedger: 1000, p256Key: device.privateKey, ...o });

  it('accepts a P-256 signature of the device key, for address and addressV2 credentials', async () => {
    expect(check(await entry(), keyHex)).not.toThrow();
    expect(check(await entry({ credentials: 'addressV2' }), keyHex)).not.toThrow();
  });

  it('refuses another key, another network, a high-S signature and a zero signature', async () => {
    expect(check(await entry({ p256Key: newP256Key().privateKey }), keyHex)).toThrow(InvalidEntryError);
    expect(check(await entry(), keyHex, Networks.PUBLIC)).toThrow(/bad_signature/);
    expect(check(await entry({ p256Key: undefined }), keyHex)).toThrow(/bad_signature/);

    const e = xdr.SorobanAuthorizationEntry.fromXDR(await entry(), 'base64');
    if (e.credentials.type !== 'sorobanCredentialsAddress') throw new Error('shape');
    const c = e.credentials.address;
    const sigVal = c.signature;
    if (sigVal.type !== 'scvBytes') throw new Error('unsigned');
    const sig = Buffer.from(sigVal.bytes.value);
    const s = BigInt('0x' + sig.subarray(32).toString('hex'));
    const high = Buffer.concat([sig.subarray(0, 32), Buffer.from((P256_N - s).toString(16).padStart(64, '0'), 'hex')]);
    const withSig = (signature: Buffer, root = e.rootInvocation) =>
      new xdr.SorobanAuthorizationEntry({
        credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
          new xdr.SorobanAddressCredentials({ address: c.address, nonce: c.nonce, signatureExpirationLedger: c.signatureExpirationLedger, signature: xdr.ScVal.scvBytes(signature) }),
        ),
        rootInvocation: root,
      }).toXDR('base64');
    // The high-S twin is mathematically valid ECDSA, but Soroban refuses it.
    expect(check(withSig(high), keyHex)).toThrow(/bad_signature/);
    expect(check(withSig(sig), keyHex)).not.toThrow();
    // Tampered amount, same signature.
    const tampered = invocation(USDC, 'transfer', [new Address(WALLET).toScVal(), new Address(TO).toScVal(), nativeToScVal(500_001n, { type: 'i128' })]);
    expect(check(withSig(sig, tampered), keyHex)).toThrow(/bad_signature/);
  });

  it('verifies Ed25519 device keys over the 32-byte payload', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url');
    const unsigned = xdr.SorobanAuthorizationEntry.fromXDR(await entry({ signature: null }), 'base64');
    const signed = await authorizeEntry(
      new xdr.SorobanAuthorizationEntry({
        credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
          unsigned.credentials.type === 'sorobanCredentialsAddress' ? unsigned.credentials.address : (undefined as never),
        ),
        rootInvocation: unsigned.rootInvocation,
      }),
      async (preimage) => ({
        signatureScVal: xdr.ScVal.scvBytes(sign(null, createHash('sha256').update(preimage.toXDR()).digest(), privateKey)),
        address: WALLET,
      }),
      1000,
      Networks.TESTNET,
      WALLET,
    );
    const b64 = signed.toXDR('base64');
    expect(check(b64, raw.toString('hex'))).not.toThrow();
    expect(check(b64, Buffer.alloc(32, 1).toString('hex'))).toThrow(/bad_signature/);
    // A P-256 key registered for an Ed25519-signed entry fails too.
    expect(check(b64, keyHex)).toThrow(/bad_signature/);
  });
});
