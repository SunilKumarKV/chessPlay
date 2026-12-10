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

async function startServer(t, env = {}, onChild) {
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

  onChild?.(child);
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

test('a timed match survives disconnect and restart, and an expired clock is finalized once', async (t) => {
  const { io } = require('../../frontend/node_modules/socket.io-client');
  const { prisma } = require('../dist/lib/prisma');
  let child;
  const start = () => startServer(t, { EMAIL_OTP_ENABLED: 'false' }, (process) => { child = process; });
  let baseURL = await start();
  const sessions = await Promise.all([account(), account()].map(async (credentials) => {
    const response = await request(baseURL, '/register', { body: credentials });
    assert.equal(response.status, 201);
    return response.json();
  }));
  const [white, black] = sessions;
  t.after(() => prisma.documentRecord.deleteMany({ where: { id: { in: sessions.map(({ user }) => user.id) } } }));

  const event = (socket, name) => once(socket, name, { signal: AbortSignal.timeout(5000) }).then(([payload]) => payload);
  async function connect({ socketToken }) {
    const socket = io(baseURL, {
      autoConnect: false,
      auth: { accessToken: socketToken },
      extraHeaders: { Origin: frontendOrigin },
      transports: ['websocket'],
      reconnection: false,
    });
    t.after(() => socket.disconnect());
    const ready = event(socket, 'connect');
    socket.connect();
    await ready;
    return socket;
  }
  let [whiteSocket, blackSocket] = await Promise.all(sessions.map(connect));

  const created = event(whiteSocket, 'roomCreated');
  whiteSocket.emit('createRoom', { playerName: white.user.username, timeControlIndex: 1 });
  const { roomId, gameState } = await created;
  const { gameId } = gameState;
  t.after(() => prisma.documentRecord.delete({ where: { id: gameId } }));
  assert.equal(gameState.clock.runningSince, null);
  const joined = event(blackSocket, 'joinedRoom');
  const announced = event(whiteSocket, 'playerJoined');
  blackSocket.emit('joinRoom', { roomId, playerName: black.user.username });
  const initial = (await joined).gameState.clock;
  assert.equal(initial.activeColor, 'w');
  await announced;

  async function move(socket, fromRow, fromCol, toRow, toCol, promotion) {
    const delivered = [whiteSocket, blackSocket].map((client) => event(client, 'moveMade'));
    socket.emit('makeMove', { fromRow, fromCol, toRow, toCol, promotion });
    return (await Promise.all(delivered))[0].gameState;
  }
  const afterWhite = await move(whiteSocket, 6, 4, 4, 4);
  assert.equal(afterWhite.clock.activeColor, 'b');
  assert.equal(afterWhite.clock.remainingMs.w, 121_000 - (afterWhite.clock.runningSince - initial.runningSince));

  const disconnected = event(whiteSocket, 'playerDisconnected');
  blackSocket.disconnect();
  assert.equal((await disconnected).color, 'b');
  blackSocket = await connect(black);
  const rejoin = async (socket) => {
    const message = event(socket, 'rejoinedRoom');
    socket.emit('rejoinRoom', { roomId });
    return message;
  };
  assert.deepEqual((await rejoin(blackSocket)).gameState.clock, afterWhite.clock);

  async function stop() {
    const exited = once(child, 'exit');
    child.kill('SIGKILL');
    await exited;
  }
  await stop();
  baseURL = await start();
  const discovery = await request(baseURL, '/active-room', { token: white.socketToken, prefix: '/api/games' });
  assert.equal((await discovery.json()).activeRoom.roomId, roomId);
  [whiteSocket, blackSocket] = await Promise.all(sessions.map(connect));
  const recovered = (await rejoin(whiteSocket)).gameState;
  assert.equal(recovered.gameId, gameId);
  assert.deepEqual(recovered.board, afterWhite.board);
  assert.deepEqual(recovered.moveHistory, afterWhite.moveHistory);
  assert.deepEqual(recovered.clock, afterWhite.clock);
  assert.equal((await rejoin(blackSocket)).color, 'b');

  const afterBlack = await move(blackSocket, 1, 4, 3, 4);
  assert.equal(afterBlack.clock.activeColor, 'w');
  assert.equal(afterBlack.moveHistory.length, 2);
  await stop();
  const { data } = await prisma.documentRecord.findUniqueOrThrow({ where: { id: gameId } });
  data.live.clock.runningSince = Date.now() - data.live.clock.remainingMs.w - 1000;
  await prisma.documentRecord.update({ where: { id: gameId }, data: { data } });
  baseURL = await start();
  [whiteSocket, blackSocket] = await Promise.all(sessions.map(connect));
  const [whiteResult, blackResult] = await Promise.all([rejoin(whiteSocket), rejoin(blackSocket)]);
  for (const { gameState: final } of [whiteResult, blackResult]) {
    assert.equal(final.status, 'timeout');
    assert.equal(final.winnerColor, 'b');
    assert.equal(final.clock.remainingMs.w, 0);
    assert.equal(final.moveHistory.length, 2);
  }
  const completed = await prisma.documentRecord.findUniqueOrThrow({ where: { id: gameId } });
  assert.equal(completed.data.result, 'black');
  const users = await prisma.documentRecord.findMany({ where: { id: { in: sessions.map(({ user }) => user.id) } } });
  assert.deepEqual(users.map(({ data: player }) => player.gamesPlayed), [1, 1]);

  async function leaveFinishedRoom() {
    const left = [whiteSocket, blackSocket].map((socket) => event(socket, 'leftRoom'));
    whiteSocket.emit('leaveRoom');
    blackSocket.emit('leaveRoom');
    await Promise.all(left);
  }
  async function createUntimedRoom() {
    const roomCreated = event(whiteSocket, 'roomCreated');
    whiteSocket.emit('createRoom', { playerName: white.user.username, timeControlIndex: 7 });
    const room = await roomCreated;
    t.after(() => prisma.documentRecord.delete({ where: { id: room.gameState.gameId } }));
    const events = [event(blackSocket, 'joinedRoom'), event(whiteSocket, 'playerJoined')];
    blackSocket.emit('joinRoom', { roomId: room.roomId, playerName: black.user.username });
    await Promise.all(events);
    return room;
  }

  await leaveFinishedRoom();
  const promotionGame = await createUntimedRoom();
  await move(whiteSocket, 6, 0, 4, 0); // a4
  await move(blackSocket, 1, 7, 3, 7); // h5
  await move(whiteSocket, 4, 0, 3, 0); // a5
  await move(blackSocket, 3, 7, 4, 7); // h4
  await move(whiteSocket, 3, 0, 2, 0); // a6
  await move(blackSocket, 4, 7, 5, 7); // h3
  await move(whiteSocket, 2, 0, 1, 1); // axb7
  await move(blackSocket, 5, 7, 6, 6); // hxg2
  const promoted = await move(whiteSocket, 1, 1, 0, 0, 'n'); // bxa8=N
  assert.equal(promoted.board[0][0], 'wN');
  const offered = event(whiteSocket, 'drawOffer');
  blackSocket.emit('drawOffer');
  await offered;
  const drawn = event(blackSocket, 'drawAccepted');
  whiteSocket.emit('drawAccepted');
  assert.equal((await drawn).gameState.status, 'draw');
  const promotionRecord = await prisma.documentRecord.findUniqueOrThrow({ where: { id: promotionGame.gameState.gameId } });
  assert.equal(promotionRecord.data.moves.at(-1).promotion, 'n');
  assert.equal(promotionRecord.data.live.board[0][0], 'wN');

  await leaveFinishedRoom();
  await createUntimedRoom();
  const resigned = event(whiteSocket, 'playerResigned');
  blackSocket.emit('resign');
  const result = await resigned;
  assert.equal(result.winnerColor, 'w');
  assert.equal(result.gameState.status, 'resigned');

});

test('manual payment proof retries and concurrent approvals grant one plan and one referral reward', async (t) => {
  const admin = account();
  const buyer = account();
  const referrer = account();
  const baseURL = await startServer(t, {
    EMAIL_OTP_ENABLED: 'false', ADMIN_EMAILS: admin.email, UPI_ID: 'chessplay@testbank',
  });
  const { prisma } = require('../dist/lib/prisma');
  const sessions = await Promise.all([admin, buyer, referrer].map(async (credentials) => {
    const response = await request(baseURL, '/register', { body: credentials });
    assert.equal(response.status, 201);
    return response.json();
  }));
  const [reviewer, payer, friend] = sessions;
  const referral = await prisma.documentRecord.create({ data: { collection: 'Referral', data: {
    referred: payer.user.id, referrer: friend.user.id, status: 'joined',
  } } });
  t.after(() => prisma.documentRecord.deleteMany({ where: {
    OR: [
      { id: { in: [referral.id, ...sessions.map(({ user }) => user.id)] } },
      ...sessions.map(({ user }) => ({ data: { path: ['user'], equals: user.id } })),
    ],
  } }));

  const body = { plan: 'pro', paymentMethod: 'upi', amount: 99, utr: `UTR${randomBytes(6).toString('hex')}` };
  const submit = () => request(baseURL, '/upi-request', { prefix: '/api/billing', token: payer.socketToken, body });
  const submitted = await Promise.all([submit(), submit()]);
  assert.deepEqual(submitted.map(({ status }) => status).sort(), [200, 201]);
  const [first, retry] = await Promise.all(submitted.map((response) => response.json()));
  assert.equal(first.request.id, retry.request.id);
  assert.equal(first.request.status, 'pending');

  const review = (action, payload = {}) => request(baseURL, `/admin/requests/${first.request.id}/${action}`, {
    prefix: '/api/billing', token: reviewer.socketToken, method: 'PATCH', body: payload,
  });
  const approved = await Promise.all([review('approve'), review('approve')]);
  assert.deepEqual(approved.map(({ status }) => status), [200, 200]);
  const grants = await Promise.all(approved.map((response) => response.json()));
  assert.equal(grants[0].billing.planExpiresAt, grants[1].billing.planExpiresAt);
  assert.equal(grants[0].billing.isPremium, true);
  assert.equal((await review('reject', { reason: 'Test receipt cannot be checked' })).status, 409);
  const subscriptions = await prisma.documentRecord.findMany({ where: { collection: 'Subscription', data: {
    path: ['user'], equals: payer.user.id,
  } } });
  assert.equal(subscriptions.length, 1);
  const rewarded = await prisma.documentRecord.findUniqueOrThrow({ where: { id: friend.user.id } });
  assert.equal(rewarded.data.coins, 500);
  assert.equal((await prisma.documentRecord.findUniqueOrThrow({ where: { id: referral.id } })).data.status, 'rewarded');
  const trial = await request(baseURL, '/trial/start', { prefix: '/api/payments', token: friend.socketToken, body: {} });
  assert.equal(trial.status, 201);
  assert.equal((await trial.json()).subscription.status, 'trialing');
  const secondTrial = await request(baseURL, '/trial/start', { prefix: '/api/payments', token: friend.socketToken, body: {} });
  assert.equal(secondTrial.status, 409);
});

test('signed Razorpay capture retries atomically and paid access ends at expiry', async (t) => {
  const webhookSecret = 'test-fixture-webhook-secret-00001';
  const baseURL = await startServer(t, { EMAIL_OTP_ENABLED: 'false', RAZORPAY_WEBHOOK_SECRET: webhookSecret });
  const { prisma } = require('../dist/lib/prisma');
  const response = await request(baseURL, '/register', { body: account() });
  assert.equal(response.status, 201);
  const { user, socketToken } = await response.json();
  const suffix = randomBytes(8).toString('hex');
  const orderId = `order_${suffix}`;
  const paymentId = `pay_${suffix}`;
  const eventId = `event_${suffix}`;
  const order = await prisma.documentRecord.create({ data: { collection: 'Payment', data: {
    provider: 'razorpay', providerOrderId: orderId, amount: 99, currency: 'INR',
    status: 'created', plan: 'pro', user: 'unavailable-account',
  } } });
  t.after(() => prisma.documentRecord.deleteMany({ where: {
    OR: [
      { id: { in: [user.id, order.id] } },
      { data: { path: ['user'], equals: user.id } },
      { data: { path: ['eventId'], equals: eventId } },
    ],
  } }));

  const event = { event: 'payment.captured', payload: { payment: { entity: {
    id: paymentId, order_id: orderId, amount: 9900, currency: 'INR', status: 'captured',
  } } } };
  function send(payload = event, validSignature = true) {
    const raw = JSON.stringify(payload, null, 2);
    const signature = createHmac('sha256', webhookSecret).update(raw).digest('hex');
    return fetch(`${baseURL}/api/payments/webhook`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json', 'x-razorpay-event-id': eventId,
        'x-razorpay-signature': validSignature ? signature : 'invalid-test-signature',
      },
      body: raw,
    });
  }
  assert.equal((await send(event, false)).status, 401);
  assert.equal((await send()).status, 409);
  const pending = await prisma.documentRecord.findUniqueOrThrow({ where: { id: order.id } });
  assert.equal(pending.data.status, 'created');
  assert.equal(await prisma.documentRecord.count({ where: { collection: 'WebhookEvent', data: { path: ['eventId'], equals: eventId } } }), 0);
  await prisma.documentRecord.update({ where: { id: order.id }, data: { data: { ...pending.data, user: user.id } } });
  const wrongAmount = structuredClone(event);
  wrongAmount.payload.payment.entity.amount = 9800;
  assert.equal((await send(wrongAmount)).status, 409);

  // Force the order write to fail after the transaction has attempted the entitlement grant.
  await prisma.$executeRaw`ALTER TABLE document_records ADD CONSTRAINT test_reject_paid_write
    CHECK (collection <> 'Payment' OR data->>'status' <> 'paid') NOT VALID`;
  try {
    assert.equal((await send()).status, 503);
    const rolledBack = await prisma.documentRecord.findUniqueOrThrow({ where: { id: user.id } });
    assert.equal(rolledBack.data.plan, 'free');
    assert.equal(await prisma.documentRecord.count({ where: { collection: 'Subscription', data: {
      path: ['user'], equals: user.id,
    } } }), 0);
  } finally {
    await prisma.$executeRaw`ALTER TABLE document_records DROP CONSTRAINT test_reject_paid_write`;
  }


  const delivered = await Promise.all([send(), send()]);
  assert.deepEqual(delivered.map((result) => result.status), [200, 200]);
  const receipts = await Promise.all(delivered.map((result) => result.json()));
  assert.deepEqual(receipts.map(({ duplicate }) => duplicate).sort(), [false, true]);
  assert.equal(await prisma.documentRecord.count({ where: { collection: 'Subscription', data: { path: ['user'], equals: user.id } } }), 1);
  assert.equal(await prisma.documentRecord.count({ where: { collection: 'EmailEvent', AND: [
    { data: { path: ['user'], equals: user.id } }, { data: { path: ['type'], equals: 'payment_success' } },
  ] } }), 1);

  const cancel = await request(baseURL, '/subscription/cancel', { prefix: '/api/payments', token: socketToken, body: {} });
  assert.equal(cancel.status, 200);
  assert.equal((await cancel.json()).subscription.cancelAtPeriodEnd, true);
  async function access() {
    const result = await request(baseURL, '/entitlements', { prefix: '/api/me', token: socketToken });
    assert.equal(result.status, 200);
    return result.json();
  }
  assert.equal((await access()).plan, 'pro');
  const current = await prisma.documentRecord.findUniqueOrThrow({ where: { id: user.id } });
  await prisma.documentRecord.update({ where: { id: user.id }, data: { data: {
    ...current.data, planExpiresAt: new Date(Date.now() - 5000).toISOString(),
  } } });
  const expired = await access();
  assert.equal(expired.plan, 'free');
  assert.deepEqual(expired.entitlements, {});
  assert.equal(expired.planStatus, 'expired');

  const paidDowngrade = await request(baseURL, '/subscription/downgrade', {
    prefix: '/api/payments', token: socketToken, body: { plan: 'pro' },
  });
  assert.equal(paidDowngrade.status, 400);

  const unsupported = await request(baseURL, '/webhooks/stripe', { prefix: '/api/billing', body: {} });
  assert.equal(unsupported.status, 503);
});

test('daily puzzles resume from server progress and charge quota and solves once', async (t) => {
  const { Chess } = require('chess.js');
  const { prisma } = require('../dist/lib/prisma');
  const baseURL = await startServer(t, { EMAIL_OTP_ENABLED: 'false' });
  const players = await Promise.all([account(), account()].map(async (credentials) => {
    const registration = await request(baseURL, '/register', { body: credentials });
    assert.equal(registration.status, 201);
    return registration.json();
  }));
  const [first, second] = players;
  const freshIds = [];
  t.after(async () => {
    await prisma.documentRecord.deleteMany({ where: { OR: [
      { id: { in: [...freshIds, first.user.id, second.user.id] } },
      ...players.map(({ user }) => ({ data: { path: ['user'], equals: user.id } })),
      ...freshIds.map((id) => ({ collection: 'PuzzleDailySelection', data: { path: ['puzzle'], equals: id } })),
    ] } });
  });
  async function seed() {
    const puzzleId = `test-${randomBytes(6).toString('hex')}`;
    const row = await prisma.documentRecord.create({ data: {
      collection: 'Puzzle', data: {
        puzzleId, fen: new Chess().fen(), moves: ['e2e4', 'e7e5', 'g1f3', 'b8c6'],
        difficulty: 'beginner', rating: 850, isActive: true, isPremium: false, themes: ['fork'],
      },
    } });
    freshIds.push(row.id);
    return row;
  }
  const seeds = await Promise.all(Array.from({ length: 7 }, seed));
  const puzzles = (path, token = first.socketToken, body) => request(baseURL, path, {
    prefix: '/api/puzzles', token, body,
  });
  const json = async (response, status = 200) => {
    const payload = await response.json();
    assert.equal(response.status, status, JSON.stringify(payload));
    return payload;
  };

  const dailyResponses = await Promise.all([puzzles('/daily'), puzzles('/daily')]);
  const [initial, repeat] = await Promise.all(dailyResponses.map((r) => json(r)));
  assert.equal(initial.puzzle.id, repeat.puzzle.id);
  assert.equal(initial.limits.used, 1);
  assert.equal(repeat.limits.used, 1);
  assert.equal(initial.dailyDate, new Date().toISOString().slice(0, 10));
  await seed(); // A catalog import during the day must not change a published selection.
  const otherDaily = await json(await puzzles('/daily', second.socketToken));
  assert.equal(otherDaily.puzzle.id, initial.puzzle.id);

  const puzzle = initial.puzzle;
  const unissued = seeds.find((row) => row.id !== puzzle.id);
  await json(await puzzles(`/${unissued.id}/hint`, second.socketToken, { moveIndex: 1 }), 409);
  await json(await puzzles(`/${puzzle.id}/submit`, first.socketToken, { move: 'b8c6', moveIndex: 3, revision: 0 }), 409);

  const tips = await Promise.all([
    puzzles(`/${puzzle.id}/hint`, first.socketToken, { moveIndex: 1, revision: 0 }),
    puzzles(`/${puzzle.id}/hint`, first.socketToken, { moveIndex: 1, revision: 0 }),
  ]);
  assert.deepEqual(tips.map((r) => r.status).sort(), [200, 429]);
  const tip = await json(tips.find((r) => r.status === 200));
  assert.equal(tip.hint.type, 'piece');
  assert.equal(tip.hint.from, 'e7');
  assert.equal(tip.hint.to, undefined);

  const submit = (move, moveIndex, revision) => puzzles(`/${puzzle.id}/submit`, first.socketToken, { move, moveIndex, revision });
  const moved = await json(await submit('e7e5', 1, 0));
  assert.equal(moved.opponentMove, 'g1f3');
  assert.equal(moved.moveIndex, 3);
  const resumed = await json(await puzzles('/daily'));
  assert.equal(resumed.puzzle.fen, moved.fen);
  assert.equal(resumed.puzzle.moveIndex, 3);
  assert.equal(resumed.puzzle.revision, moved.revision);
  assert.equal(resumed.puzzle.hintsUsed, 1);
  assert.equal(resumed.limits.used, 1);

  const completions = await Promise.all([submit('b8c6', 3, moved.revision), submit('b8c6', 3, moved.revision)]);
  const [solved, duplicate] = await Promise.all(completions.map((r) => json(r)));
  assert.equal(solved.completed, true);
  assert.deepEqual(duplicate, solved);
  const completedDaily = await json(await puzzles('/daily?fresh=1'));
  assert.equal(completedDaily.puzzle.completed, true);
  const replay = await json(await puzzles(`/${puzzle.id}/reset`, first.socketToken, { moveIndex: 4, revision: solved.revision }));
  assert.equal(replay.puzzle.moveIndex, 1);
  assert.equal(replay.puzzle.hintsUsed, 1);
  const oldAttempt = await prisma.documentRecord.findFirstOrThrow({ where: {
    collection: 'PuzzleAttempt', AND: [
      { data: { path: ['user'], equals: first.user.id } },
      { data: { path: ['puzzleId'], equals: puzzle.puzzleId } },
    ],
  } });
  // Older restarted attempts kept completedAt without an explicit first-solve marker.
  await prisma.documentRecord.update({ where: { id: oldAttempt.id }, data: {
    data: { ...oldAttempt.data, firstSolvedAt: null },
  } });
  const repeatedMove = await json(await submit('e7e5', 1, replay.puzzle.revision));
  assert.equal((await json(await submit('b8c6', 3, repeatedMove.revision))).completed, true);
  const scored = await prisma.documentRecord.findUniqueOrThrow({ where: { id: puzzle.id } });
  assert.equal(scored.data.solves, 1);
  const user = await prisma.documentRecord.findUniqueOrThrow({ where: { id: first.user.id } });
  assert.equal(user.data.puzzlesSolved, 1);
  assert.equal((await json(await puzzles('/stats/me'))).stats.solved, 1);

  const training = await Promise.all(Array.from({ length: 7 }, () => puzzles('/next?fresh=1')));
  assert.equal(training.filter((r) => r.status === 200).length, 4);
  assert.equal(training.filter((r) => r.status === 429).length, 3);
  const quota = await json(await puzzles('/limits/me'));
  assert.equal(quota.limits.used, 5);
  assert.equal(quota.limits.remaining, 0);
  const active = await json(await puzzles('/next'));
  assert.ok(active.puzzle);
  assert.equal(active.limits.used, 5);
});
