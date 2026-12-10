const assert = require('node:assert');
const { describe, it } = require('node:test');

const authRoutes = require('../src/routes/auth').default;
const publicRoutes = require('../src/routes/public');
const repo = require('../src/repositories/userRepository');
const { hashOtp } = require('../src/utils/otp');
const { validateEmailProviderConfig } = require('../src/utils/email');

function withTemporaryEnv(nextEnv, fn) {
  const previous = {};
  for (const [key, value] of Object.entries(nextEnv)) {
    previous[key] = process.env[key];
    process.env[key] = value;
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const key of Object.keys(nextEnv)) {
        if (previous[key] === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = previous[key];
        }
      }
    });
}

describe('mounted auth router coverage', () => {
  it('registers POST /reset-password', () => {
    const routePaths = authRoutes.stack.filter((layer) => layer.route).map((layer) => layer.route.path);
    assert(routePaths.includes('/reset-password'), 'Missing /reset-password route');
  });

  it('registers PUT /password', () => {
    const routePaths = authRoutes.stack.filter((layer) => layer.route).map((layer) => layer.route.path);
    assert(routePaths.includes('/password'), 'Missing /password route');
  });

  it('registers DELETE /account', () => {
    const routePaths = authRoutes.stack.filter((layer) => layer.route).map((layer) => layer.route.path);
    assert(routePaths.includes('/account'), 'Missing /account route');
  });

  it('registers email verification and recovery routes', () => {
    const routePaths = authRoutes.stack.filter((layer) => layer.route).map((layer) => layer.route.path);
    assert(routePaths.includes('/forgot-password'), 'Missing /forgot-password route');
    assert(routePaths.includes('/reset-password'), 'Missing /reset-password route');
    assert(routePaths.includes('/resend-verification'), 'Missing /resend-verification route');
    assert(routePaths.includes('/verify-email'), 'Missing /verify-email route');
    assert(routePaths.includes('/google'), 'Missing /google route');
  });
});

describe('backend userRepository helper behavior', () => {
  it('updateUserPassword sends correct update payload', async () => {
    let called = false;
    const client = {
      user: {
        update(args) {
          called = true;
          assert.deepStrictEqual(args, { where: { id: 'user-id' }, data: { passwordHash: 'hash123' } });
          return { id: 'user-id' };
        },
      },
    };

    const result = await repo.updateUserPassword('user-id', 'hash123', client);
    assert(called, 'Expected updateUserPassword to call prisma user.update');
    assert.strictEqual(result.id, 'user-id');
  });

  it('softDeleteUser increments tokenVersion and clears refreshTokenHash', async () => {
    let called = false;
    const client = {
      user: {
        update(args) {
          called = true;
          assert.strictEqual(args.where.id, 'user-id');
          assert.strictEqual(args.data.email, 'deleted-user@example.com');
          assert.strictEqual(args.data.username, 'DeletedUser123456');
          assert.strictEqual(args.data.passwordHash, 'hashedpass');
          assert.strictEqual(args.data.refreshTokenHash, null);
          assert(args.data.deletedAt instanceof Date, 'deletedAt should be a Date');
          assert.deepStrictEqual(args.data.tokenVersion, { increment: 1 });
          return { id: 'user-id' };
        },
      },
    };

    const result = await repo.softDeleteUser('user-id', {
      email: 'deleted-user@example.com',
      username: 'DeletedUser123456',
      passwordHash: 'hashedpass',
      deletedAt: new Date(),
      refreshTokenHash: null,
    }, client);
    assert(called, 'Expected softDeleteUser to call prisma user.update');
    assert.strictEqual(result.id, 'user-id');
  });

  it('clearPasswordResetToken resets token fields', async () => {
    let called = false;
    const client = {
      user: {
        update(args) {
          called = true;
          assert.deepStrictEqual(args, {
            where: { id: 'user-id' },
            data: {
              passwordResetTokenHash: null,
              passwordResetExpires: null,
              passwordResetAttempts: 0,
              passwordResetSentAt: null,
            },
          });
          return { id: 'user-id' };
        },
      },
    };

    const result = await repo.clearPasswordResetToken('user-id', client);
    assert(called, 'Expected clearPasswordResetToken to call prisma user.update');
    assert.strictEqual(result.id, 'user-id');
  });

  it('setPasswordResetToken stores only hash metadata and resets attempts', async () => {
    let called = false;
    const expiresAt = new Date(Date.now() + 600000);
    const client = {
      user: {
        update(args) {
          called = true;
          assert.strictEqual(args.where.id, 'user-id');
          assert.strictEqual(args.data.passwordResetTokenHash, 'hashed-otp');
          assert.strictEqual(args.data.passwordResetExpires, expiresAt);
          assert.strictEqual(args.data.passwordResetAttempts, 0);
          assert(args.data.passwordResetSentAt instanceof Date);
          return { id: 'user-id' };
        },
      },
    };

    const result = await repo.setPasswordResetToken('user-id', 'hashed-otp', expiresAt, client);
    assert(called, 'Expected setPasswordResetToken to call prisma user.update');
    assert.strictEqual(result.id, 'user-id');
  });

  it('markEmailVerified clears OTP metadata', async () => {
    let called = false;
    const client = {
      user: {
        update(args) {
          called = true;
          assert.deepStrictEqual(args, {
            where: { id: 'user-id' },
            data: {
              emailVerified: true,
              emailVerificationTokenHash: null,
              emailVerificationExpires: null,
              emailVerificationAttempts: 0,
              emailVerificationSentAt: null,
            },
          });
          return { id: 'user-id' };
        },
      },
    };

    const result = await repo.markEmailVerified('user-id', client);
    assert(called, 'Expected markEmailVerified to call prisma user.update');
    assert.strictEqual(result.id, 'user-id');
  });
});

describe('backend OTP and email safety', () => {
  it('hashOtp does not store raw OTP values and is purpose scoped', async () => {
    await withTemporaryEnv({ JWT_ACCESS_SECRET: 'test-access-secret-with-enough-length-12345' }, () => {
      const resetHash = hashOtp({ userId: 'user-id', otp: '123456', purpose: 'password-reset' });
      const verifyHash = hashOtp({ userId: 'user-id', otp: '123456', purpose: 'email-verification' });
      assert.notStrictEqual(resetHash, '123456');
      assert.notStrictEqual(resetHash, verifyHash);
      assert.match(resetHash, /^[a-f0-9]{64}$/);
    });
  });

  it('validates SMTP config while allowing mock mode', async () => {
    await withTemporaryEnv({ EMAIL_MOCK_MODE: 'true' }, () => {
      assert.deepStrictEqual(validateEmailProviderConfig(), { ok: true, mode: 'mock' });
    });

    await withTemporaryEnv({
      NODE_ENV: 'development',
      EMAIL_PROVIDER: 'smtp',
      EMAIL_MOCK_MODE: 'false',
      SMTP_HOST: '',
      SMTP_USER: '',
      SMTP_PASS: '',
      SMTP_PORT: '',
      SMTP_FROM: '',
      MAIL_FROM: '',
    }, () => {
      const result = validateEmailProviderConfig();
      assert.strictEqual(result.ok, false);
      assert(result.missing.includes('SMTP_HOST'));
      assert(result.missing.includes('SMTP_PASS'));
    });
  });
});

describe('backend public stats route', () => {
  it('registers GET /stats', () => {
    const routePaths = publicRoutes.stack.filter((layer) => layer.route).map((layer) => layer.route.path);
    assert(routePaths.includes('/stats'), 'Missing /stats route');
  });

  it('builds safe aggregate stats without exposing user data', async () => {
    const stats = await publicRoutes.getPublicStats({
      game: {
        count(args) {
          if (args.where?.OR) return 4;
          if (args.where?.whitePlayerId?.not === null) return 3;
          return 7;
        },
      },
      user: {
        count(args) {
          assert.deepStrictEqual(args, { where: { deletedAt: null } });
          return 5;
        },
      },
      puzzleAttempt: {
        count(args) {
          assert.deepStrictEqual(args, { where: { success: true } });
          return 2;
        },
      },
    });

    assert.deepStrictEqual(stats, {
      totalGames: 7,
      registeredUsers: 5,
      aiGames: 4,
      multiplayerGames: 3,
      puzzlesSolved: 2,
      activeRooms: 0,
    });
  });

  it('returns zero for a metric when an aggregate query fails', async () => {
    const stats = await publicRoutes.getPublicStats({
      game: {
        count(args) {
          if (args.where?.OR) throw new Error('database offline');
          if (args.where?.whitePlayerId?.not === null) return 3;
          return 7;
        },
      },
      user: { count: () => 5 },
      puzzleAttempt: { count: () => 2 },
    });

    assert.strictEqual(stats.aiGames, 0);
    assert.strictEqual(stats.totalGames, 7);
    assert.strictEqual(stats.registeredUsers, 5);
    assert.strictEqual(stats.multiplayerGames, 3);
    assert.strictEqual(stats.puzzlesSolved, 2);
    assert.strictEqual(stats.activeRooms, 0);
  });
});
