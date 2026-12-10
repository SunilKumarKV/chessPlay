const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const net = require('node:net');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { test } = require('node:test');

const frontendOrigin = 'http://127.0.0.1:4173';
const backendDir = join(__dirname, '..');

async function startServer(t, env = {}) {
  assert.ok(process.env.DATABASE_URL, 'Set DATABASE_URL to a migrated test database');
  const listener = net.createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const { port } = listener.address();
  await new Promise((resolve, reject) => {
    listener.close((error) => error ? reject(error) : resolve());
  });

  const child = spawn(process.execPath, [require('../package.json').main], {
    cwd: backendDir,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PORT: String(port),
      FRONTEND_ORIGINS: frontendOrigin,
      JWT_ACCESS_SECRET: 'integration-test-access-secret-1234567890',
      JWT_REFRESH_SECRET: 'integration-test-refresh-secret-1234567890',
      EMAIL_MOCK_MODE: 'true',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let log = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => { log += chunk; });
  }
  const closed = once(child, 'close');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
  });

  const baseURL = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline && child.exitCode === null) {
    if (log.includes('Connected to PostgreSQL with Prisma')) {
      const ready = await fetch(`${baseURL}/healthz`, {
        signal: AbortSignal.timeout(500),
      }).catch(() => null);
      if (ready?.ok) return baseURL;
    }
    await delay(100);
  }
  assert.fail(`Compiled server did not become ready:\n${log}`);
}

async function assertOriginBoundary(baseURL) {
  const blocked = await fetch(`${baseURL}/api/auth/logout`, {
    method: 'POST',
    headers: { cookie: 'accessToken=test-session' },
  });
  assert.equal(blocked.status, 403);
  assert.deepEqual(await blocked.json(), { message: 'Origin is required' });

  const allowed = await fetch(`${baseURL}/api/auth/logout`, {
    method: 'POST',
    headers: { origin: frontendOrigin },
  });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.headers.get('access-control-allow-origin'), frontendOrigin);
  assert.deepEqual(await allowed.json(), { message: 'Logged out' });
}

test('compiled production server connects to PostgreSQL and serves auth routes', async (t) => {
  await assertOriginBoundary(await startServer(t));
});

test('compiled Render server enforces production origins with NODE_ENV set to development', async (t) => {
  await assertOriginBoundary(await startServer(t, { NODE_ENV: 'development', RENDER: 'true' }));
});
