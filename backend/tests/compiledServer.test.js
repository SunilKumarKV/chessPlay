const assert = require('node:assert/strict');
const { randomBytes, createHmac } = require('node:crypto');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const net = require('node:net');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { after, test } = require('node:test');

const frontendOrigin = 'http://127.0.0.1:4173';
const backendDir = join(__dirname, '..');
after(() => require('../dist/lib/prisma').disconnectPrisma());

const accessSecret = 'integration-test-access-secret-1234567890';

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
      JWT_ACCESS_SECRET: accessSecret,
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

function request(baseURL, path, { body, cookie, token, method, prefix = '/api/auth' } = {}) {
  return fetch(`${baseURL}${prefix}${path}`, {
    method: method || (body ? 'POST' : 'GET'),
    headers: {
      origin: frontendOrigin,
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}

function account() {
  const username = `player${randomBytes(5).toString('hex')}`;
  return { username, email: `${username}@gmail.com`, password: 'Initial-Password1!' };
}

test('signup and protected profile work with OTP disabled', async (t) => {
  const baseURL = await startServer(t, { EMAIL_OTP_ENABLED: 'false' });
  const { prisma } = require('../dist/lib/prisma');
  const registration = await request(baseURL, '/register', { body: account() });
  assert.equal(registration.status, 201);
  const { user, socketToken } = await registration.json();
  t.after(() => prisma.documentRecord.delete({ where: { id: user.id } }));
  assert.equal(user.emailVerified, false);
  assert.equal(user.emailVerificationRequired, false);
  assert.equal((await request(baseURL, '/profile', { token: socketToken })).status, 200);
  assert.equal((await request(baseURL, '/forgot-password', { body: { email: user.email } })).status, 503);
});

test('verification and recovery consume codes once and revoke the old session', async (t) => {
  const baseURL = await startServer(t, { EMAIL_OTP_ENABLED: 'true' });
  const { prisma } = require('../dist/lib/prisma');
  const credentials = account();
  const registration = await request(baseURL, '/register', { body: credentials });
  assert.equal(registration.status, 201);
  const { user, socketToken: token } = await registration.json();
  const oldCookies = registration.headers.getSetCookie().map((header) => header.split(';')[0]).join('; ');
  const where = { id: user.id };
  t.after(() => prisma.documentRecord.delete({ where }));
  assert.equal(user.emailVerificationRequired, true);
  assert.equal((await request(baseURL, '/profile', { token })).status, 403);
  const original = await prisma.documentRecord.findUniqueOrThrow({ where });
  assert.match(original.data.emailVerificationTokenHash, /^[a-f0-9]{64}$/);
  assert.equal((await request(baseURL, '/resend-verification', { token, body: {} })).status, 429);

  async function seedCode(purpose, prefix, code) {
    const { data } = await prisma.documentRecord.findUniqueOrThrow({ where });
    const digest = createHmac('sha256', accessSecret).update(`${purpose}:${user.id}:${code}`).digest('hex');
    await prisma.documentRecord.update({ where, data: { data: { ...data, [`${prefix}TokenHash`]: digest } } });
  }
  async function statuses(responses) {
    return (await Promise.all(responses)).map((response) => response.status).sort();
  }
  const otp = '012345';
  await seedCode('email-verification', 'emailVerification', otp);
  const verify = () => request(baseURL, '/verify-email', { token, body: { otp } });
  assert.equal((await request(baseURL, '/verify-email', { token, body: { otp: '999999' } })).status, 400);
  assert.equal((await prisma.documentRecord.findUniqueOrThrow({ where })).data.emailVerificationAttempts, 1);
  assert.deepEqual(await statuses([verify(), verify()]), [200, 400]);
  assert.equal((await request(baseURL, '/profile', { token, method: 'PUT', body: { bio: 'Updated' } })).status, 200);
  const verified = await prisma.documentRecord.findUniqueOrThrow({ where });
  assert.equal(verified.data.password, original.data.password);
  assert.equal(verified.data.bio, 'Updated');
  const refresh = () => request(baseURL, '/refresh', { cookie: oldCookies, body: {} });
  assert.deepEqual(await statuses([refresh(), refresh()]), [200, 200]);

  const recovery = await request(baseURL, '/forgot-password', { body: { email: credentials.email } });
  assert.equal(recovery.status, 200);
  await seedCode('password-reset', 'passwordReset', otp);
  const password = 'New-Password2!';
  const reset = () => request(baseURL, '/reset-password', { body: { email: credentials.email, otp, password } });
  assert.deepEqual(await statuses([reset(), reset()]), [200, 400]);
  assert.equal((await refresh()).status, 401);
  assert.equal((await request(baseURL, '/profile', { token })).status, 401);
  assert.equal((await request(baseURL, '/login', { body: { ...credentials, password } })).status, 200);
});

test('two players finish a match with one result, replayable moves and one rating change each', async (t) => {
  const baseURL = await startServer(t, { EMAIL_OTP_ENABLED: 'false' });
  const { io } = require('../../frontend/node_modules/socket.io-client');
  const { prisma } = require('../dist/lib/prisma');
  const { createHistoryGame, saveOnlineGame } = require('../dist/repositories/gameHistoryRepository');
  const registered = await Promise.all([account(), account()].map(async (credentials) => {
    const response = await request(baseURL, '/register', { body: credentials });
    assert.equal(response.status, 201);
    return response.json();
  }));
  const [white, black] = registered;

  function socketEvent(socket, event) {
    return once(socket, event, { signal: AbortSignal.timeout(5000) }).then(([payload]) => payload);
  }

  const sockets = registered.map(({ socketToken }) => io(baseURL, {
    autoConnect: false,
    auth: { accessToken: socketToken },
    extraHeaders: { Origin: frontendOrigin },
    transports: ['websocket'],
  }));
  t.after(() => sockets.forEach((socket) => socket.disconnect()));
  const [whiteSocket, blackSocket] = sockets;
  await Promise.all(sockets.map((socket) => {
    const connected = socketEvent(socket, 'connect');
    socket.connect();
    return connected;
  }));

  const created = socketEvent(whiteSocket, 'roomCreated');
  whiteSocket.emit('createRoom', { playerName: white.user.username });
  const { roomId } = await created;
  const joined = socketEvent(blackSocket, 'joinedRoom');
  blackSocket.emit('joinRoom', { roomId, playerName: black.user.username });
  await joined;
  const activeRoom = await request(baseURL, '/active-room', { token: white.socketToken, prefix: '/api/games' });
  const active = (await activeRoom.json()).activeRoom;
  assert.equal(active.roomId, roomId);
  const gameId = active.gameState.gameId;

  const play = async (socket, fromRow, fromCol, toRow, toCol) => {
    const moved = sockets.map((playerSocket) => socketEvent(playerSocket, 'moveMade'));
    socket.emit('makeMove', { fromRow, fromCol, toRow, toCol });
    return (await Promise.all(moved))[0];
  };
  await play(whiteSocket, 6, 5, 5, 5); // f3
  await play(blackSocket, 1, 4, 3, 4); // e5
  await play(whiteSocket, 6, 6, 4, 6); // g4
  const finish = await play(blackSocket, 0, 3, 4, 7); // Qh4#
  assert.equal(finish.gameState.status, 'checkmate');
  assert.deepEqual(await Promise.all([
    saveOnlineGame(gameId, undefined, { result: 'white', status: 'resigned' }),
    saveOnlineGame(gameId, undefined, { result: 'draw', status: 'draw' }),
  ]), [false, false]);

  async function gameRequest(path, token) {
    const response = await request(baseURL, path, { token, prefix: '/api/games' });
    assert.equal(response.status, 200);
    return response.json();
  }
  for (const player of registered) {
    const history = await gameRequest('/history', player.socketToken);
    assert.equal(history.pagination.total, 1);
    assert.equal(history.games[0].id, gameId);
    assert.equal(history.games[0].winner.id, black.user.id);
    assert.deepEqual(history.games[0].moves.map((move) => move.to), ['f3', 'e5', 'g4', 'h4']);
  }
  const game = await gameRequest(`/${gameId}`, white.socketToken);
  assert.equal(game.game.result, 'black');
  for (const [player, rating, counter] of [[white, 1184, 'losses'], [black, 1216, 'wins']]) {
    const { leaderboard } = await gameRequest(`/leaderboard?search=${player.user.username}`, player.socketToken);
    assert.equal(leaderboard.length, 1);
    assert.equal(leaderboard[0].rating, rating);
    assert.equal(leaderboard[0].gamesPlayed, 1);
    assert.equal(leaderboard[0][counter], 1);
  }

  // A migrated Game can still be found via its original user and game identifiers.
  const legacyUser = await prisma.user.create({
    data: { mongoUserId: white.user.id, username: white.user.username, email: white.user.email },
  });
  const legacy = await prisma.game.create({
    data: { whitePlayerId: legacyUser.id, result: 'DRAW', status: 'COMPLETED', endedAt: new Date() },
  });
  t.after(async () => {
    await prisma.game.delete({ where: { id: legacy.id } });
    await prisma.user.delete({ where: { id: legacyUser.id } });
    await prisma.documentRecord.deleteMany({ where: { id: { in: [gameId, white.user.id, black.user.id] } } });
  });
  const combined = await gameRequest('/history', white.socketToken);
  assert.deepEqual(new Set(combined.games.map(({ id }) => id)), new Set([legacy.id, gameId]));
  assert.equal((await gameRequest(`/${legacy.id}`, white.socketToken)).game.result, 'draw');

  const local = await request(baseURL, '/record', {
    token: white.socketToken,
    prefix: '/api/games',
    body: { playerColor: 'w', result: 'white', aiOpponent: true, aiDifficulty: 8, moves: [{ from: 'e2', to: 'e4' }] },
  });
  assert.equal(local.status, 201);
  const localGame = (await local.json()).game;
  assert.equal(localGame.aiOpponent, true);
  t.after(() => prisma.documentRecord.delete({ where: { id: localGame.id } }));
  const { leaderboard } = await gameRequest(`/leaderboard?search=${white.user.username}`, white.socketToken);
  assert.equal(leaderboard[0].rating, 1184);
  assert.equal(leaderboard[0].gamesPlayed, 1);

  const draw = await createHistoryGame({ whitePlayer: white.user.id, blackPlayer: black.user.id });
  t.after(() => prisma.documentRecord.delete({ where: { id: draw.id } }));
  const finalizeDraw = () => saveOnlineGame(draw.id, undefined, { result: 'draw', status: 'draw' });
  assert.deepEqual((await Promise.all([finalizeDraw(), finalizeDraw()])).sort(), [false, true]);
  const afterDraw = await gameRequest(`/leaderboard?search=${white.user.username}`, white.socketToken);
  assert.equal(afterDraw.leaderboard[0].gamesPlayed, 2);
  assert.equal(afterDraw.leaderboard[0].draws, 1);
});
