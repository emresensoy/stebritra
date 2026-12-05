import { createHmac } from 'node:crypto';
import { canonicalBody, GaianError, GaianHttpClient, gaianSignature } from './gaian.client.js';

type Call = { url: string; init: RequestInit };

function client(answers: Array<{ status: number; body: unknown }>) {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const a = answers.shift() ?? { status: 500, body: {} };
    return new Response(JSON.stringify(a.body), { status: a.status, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  return { calls, c: new GaianHttpClient({ baseUrl: 'https://sandbox.gaian.network/', apiKey: 'gaian_k', apiSecret: 's3cret', fetchImpl }) };
}

const headers = (c: Call) => c.init.headers as Record<string, string>;

describe('gaianSignature / canonicalBody', () => {
  it('is HMAC-SHA256 in the base64url alphabet with padding kept (SDK 2.0.0)', () => {
    const raw = createHmac('sha256', 's').update('m').digest('base64');
    expect(gaianSignature('s', 'm')).toBe(raw.replace(/\+/g, '-').replace(/\//g, '_'));
    expect(gaianSignature('s', 'm').endsWith('=')).toBe(true);
  });
  it('sorts top-level keys and drops undefined ones', () => {
    expect(canonicalBody({ b: 1, a: 'x', c: undefined })).toBe('{"a":"x","b":1}');
    expect(canonicalBody({})).toBe('');
    expect(canonicalBody(undefined)).toBe('');
  });
});

describe('GaianHttpClient', () => {
  it('signs key + method + path + body + timestamp and sends a request id', async () => {
    const { c, calls } = client([{ status: 200, body: { data: { userId: 'u1' } } }]);
    expect(await c.createUser()).toBe('u1');
    const h = headers(calls[0]!);
    expect(calls[0]!.url).toBe('https://sandbox.gaian.network/api/v2/users');
    expect(h['X-Gaian-Key']).toBe('gaian_k');
    expect(h['X-Request-ID']).toMatch(/^[0-9a-f-]{36}$/);
    expect(h['X-Gaian-Signature']).toBe(gaianSignature('s3cret', `gaian_kPOST/api/v2/users${h['X-Gaian-Timestamp']}`));
  });

  it('keeps only id and KYC status of a user record (no personal data)', async () => {
    const { c } = client([
      { status: 200, body: { data: { id: 'u1', kycStatus: 'APPROVED', firstName: 'A', nationalId: '123', dateOfBirth: '1990-01-01', email: 'a@b.c' } } },
    ]);
    expect(await c.userByWallet('GABC')).toStrictEqual({ userId: 'u1', kycStatus: 'APPROVED' });
  });

  it('answers null for an unknown wallet and retries a 401 once', async () => {
    const { c, calls } = client([
      { status: 404, body: { message: 'user not found' } },
      { status: 401, body: { message: 'Signature verification failed' } },
      { status: 200, body: { data: { markets: { VN: { status: 'APPROVED' } } } } },
    ]);
    expect(await c.userByWallet('GABC')).toBeNull();
    expect(await c.markets('u1')).toStrictEqual({ VN: { status: 'APPROVED' } });
    expect(calls).toHaveLength(3);
  });

  it('reports payment API error codes', async () => {
    const { c } = client([{ status: 403, body: { success: false, error: { code: 'USER_NOT_ELIGIBLE', message: 'complete KYC' } } }]);
    const err = await c.quote({ userId: 'u1', fromAddress: 'GABC', qrString: 'qr', amount: 1 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GaianError);
    expect(err).toMatchObject({ status: 403, code: 'USER_NOT_ELIGIBLE', detail: 'complete KYC' });
  });

  it('parses a Stellar quote and masks the account number', async () => {
    const { c, calls } = client([
      {
        status: 200,
        body: {
          data: {
            quoteId: 'q1',
            fiatAmount: 100000,
            fiatCurrency: 'VND',
            settlementAmount: '4.0689789',
            exchangeRate: '25804.9999',
            protocolFeeUsd: '0.0000000',
            minimumFeeUsd: '0.1937609',
            expiresAt: '2026-12-03T21:57:57.271Z',
            qrInfo: { country: 'VN', accountNumber: '9704000000000018', beneficiaryName: 'NGUYEN VAN A', detailedQrInfo: { bankName: 'Bank' } },
          },
        },
      },
    ]);
    const q = await c.quote({ userId: 'u1', fromAddress: 'GABC', qrString: 'qr', amount: 100000 });
    expect(q).toMatchObject({ quoteId: 'q1', country: 'VN', settlementAmount: '4.0689789', beneficiary: { name: 'NGUYEN VAN A', bank: 'Bank', account: '…0018' } });
    expect(JSON.parse(calls[0]!.init.body as string)).toStrictEqual({
      amount: 100000,
      chainId: 148,
      fromAddress: 'GABC',
      qrString: 'qr',
      settlementCurrency: 'USDC',
      userId: 'u1',
    });
  });
});
