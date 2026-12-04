import { createServer } from 'node:http';
import { Writable } from 'node:stream';
import { pinoHttp } from 'pino-http';
import request from 'supertest';
import { pinoHttpOptions } from './logging.js';

/** Runs one request through pino-http with our options and returns what it logged. */
async function logFor(send: (r: ReturnType<typeof request>) => request.Test, respond: (res: import('node:http').ServerResponse) => void) {
  let out = '';
  const stream = new Writable({
    write(chunk: Buffer, _enc, cb) {
      out += chunk.toString();
      cb();
    },
  });
  const logger = pinoHttp(pinoHttpOptions({ LOG_LEVEL: 'info', NODE_ENV: 'test' }), stream);
  const server = createServer((req, res) => {
    logger(req, res);
    respond(res);
  });
  await send(request(server));
  await new Promise((r) => setImmediate(r));
  return out;
}

describe('request log redaction', () => {
  it('does not log a token carried in the Referer header', async () => {
    const out = await logFor(
      (r) => r.get('/auth/email/peek').set('Referer', 'https://app.test/auth/verify?token=LIVE_MAGIC_TOKEN_abc'),
      (res) => res.end('ok'),
    );
    expect(out).toContain('"referer":"[Redacted]"');
    expect(out).not.toContain('LIVE_MAGIC_TOKEN_abc');
  });

  it('does not log OAuth state from Location, cookies, Set-Cookie, or tokens in the URL', async () => {
    const out = await logFor(
      (r) => r.get('/auth/google/callback?state=SECRETSTATE&code=SECRETCODE').set('Cookie', '__Host-stebritra_session=SESSIONTOK'),
      (res) => {
        res.setHeader('Location', 'https://accounts.google.com/o?state=SECRETSTATE2&nonce=N1');
        res.setHeader('Set-Cookie', '__Host-stebritra_session=NEWSESSIONTOK; HttpOnly');
        res.statusCode = 302;
        res.end();
      },
    );
    expect(out.length).toBeGreaterThan(0);
    for (const secret of ['SECRETSTATE', 'SECRETCODE', 'SESSIONTOK', 'NEWSESSIONTOK', 'SECRETSTATE2']) {
      expect(out).not.toContain(secret);
    }
  });
});
