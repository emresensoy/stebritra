import { isProxyEntry, loadEnv } from './config.js';

const base = { DATABASE_URL: 'postgresql://u:p@localhost:5442/db' };

describe('loadEnv', () => {
  it('applies safe defaults for local development', () => {
    const env = loadEnv({ ...base, NODE_ENV: 'development' });
    expect(env.APP_BASE_URL).toBe('http://localhost:3110');
    expect(env.COOKIE_SECURE).toBe(true);
    expect(env.WALLET_KEK_FILE).toBe('/root/secrets/stebritra/wallet-kek');
    expect(env.GOOGLE_CLIENT_ID).toBeUndefined();
  });
  it('listens on loopback and trusts only loopback proxies by default', () => {
    const env = loadEnv(base);
    expect(env.HOST).toBe('127.0.0.1');
    expect(env.TRUST_PROXY).toEqual(['loopback']);
    expect(env.SESSION_IDLE_DAYS).toBe(14);
  });
  it('accepts an explicit TRUST_PROXY list and refuses true / hop counts / hostnames', () => {
    expect(loadEnv({ ...base, TRUST_PROXY: '127.0.0.1, 10.0.0.0/8 ,::1,fd00::/8' }).TRUST_PROXY).toEqual([
      '127.0.0.1',
      '10.0.0.0/8',
      '::1',
      'fd00::/8',
    ]);
    for (const bad of ['true', '1', '*', 'nginx', '10.0.0.0/33', '', ' , ']) {
      expect(() => loadEnv({ ...base, TRUST_PROXY: bad }), bad).toThrow('TRUST_PROXY');
    }
    expect(isProxyEntry('uniquelocal')).toBe(true);
    expect(() => loadEnv({ ...base, HOST: 'localhost' })).toThrow('HOST');
  });
  it('refuses an idle timeout longer than the session lifetime', () => {
    expect(() => loadEnv({ ...base, SESSION_TTL_DAYS: '7', SESSION_IDLE_DAYS: '14' })).toThrow('SESSION_IDLE_DAYS');
  });
  it('parses COOKIE_SECURE=false for local http', () => {
    expect(loadEnv({ ...base, COOKIE_SECURE: 'false' }).COOKIE_SECURE).toBe(false);
  });
  it('reads SMTP_SECURE as implicit TLS or STARTTLS', () => {
    expect(loadEnv(base).SMTP_SECURE).toBe(false);
    expect(loadEnv({ ...base, SMTP_SECURE: 'starttls' }).SMTP_SECURE).toBe(false);
    expect(loadEnv({ ...base, SMTP_SECURE: 'tls' }).SMTP_SECURE).toBe(true);
    expect(() => loadEnv({ ...base, SMTP_SECURE: 'maybe' })).toThrow('SMTP_SECURE');
  });
  it('requires APP_BASE_URL and Secure cookies in production', () => {
    expect(() => loadEnv({ ...base, NODE_ENV: 'production' })).toThrow('APP_BASE_URL');
    expect(() => loadEnv({ ...base, NODE_ENV: 'production', APP_BASE_URL: 'https://app.example', COOKIE_SECURE: 'false' })).toThrow(
      'COOKIE_SECURE',
    );
  });
  it('requires all Google settings or none, and treats empty strings as unset', () => {
    expect(() => loadEnv({ ...base, GOOGLE_CLIENT_ID: 'x' })).toThrow('GOOGLE_CLIENT_ID');
    expect(loadEnv({ ...base, GOOGLE_CLIENT_ID: '', GOOGLE_CLIENT_SECRET: '', GOOGLE_REDIRECT_URL: '' }).GOOGLE_CLIENT_ID).toBeUndefined();
  });
  it('names fields but never echoes values on error', () => {
    try {
      loadEnv({ DATABASE_URL: 'mysql://secret-password@host/db' });
      expect.unreachable();
    } catch (e) {
      expect((e as Error).message).toContain('DATABASE_URL');
      expect((e as Error).message).not.toContain('secret-password');
    }
  });
});
