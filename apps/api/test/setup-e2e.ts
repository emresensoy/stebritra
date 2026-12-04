// E2E tests run against a dedicated test database only.
const url = process.env.DATABASE_URL ?? '';
const dbName = url ? new URL(url).pathname.slice(1) : '';
if (!/_test/.test(dbName)) throw new Error(`refusing to run e2e against database "${dbName}" (name must contain _test)`);

process.env.NODE_ENV ??= 'test';
