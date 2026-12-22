import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../../config.js';
import type { DatabasePool } from '../../db/pool.js';
import { withTransaction } from '../../db/transaction.js';
import {
  createSessionToken,
  hashPassword,
  hashSessionToken,
  verifyPassword,
} from '../../lib/crypto.js';
import { badRequest, unauthorized } from '../../lib/errors.js';
import {
  clearSessionCookie,
  readSessionToken,
  setSessionCookie,
} from '../../lib/http.js';
import { requireAuth } from './service.js';

interface AuthRoutesDependencies {
  pool: DatabasePool;
  config: AppConfig;
}

const credentialsSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['username', 'password'],
  properties: {
    username: { type: 'string', minLength: 1, maxLength: 64 },
    password: { type: 'string', minLength: 8, maxLength: 200 },
  },
} as const;

export async function registerAuthRoutes(
  app: FastifyInstance,
  dependencies: AuthRoutesDependencies
): Promise<void> {
  const { pool, config } = dependencies;

  app.post(
    '/api/auth/login',
    { schema: { body: credentialsSchema } },
    async (request, reply) => {
      const body = request.body as { username: string; password: string };
      const result = await pool.query<{
        id: string;
        username: string;
        password_hash: string;
        role: 'ADMIN' | 'OWNER';
      }>(
        `SELECT id, username, password_hash, role
         FROM users
         WHERE lower(username) = lower($1) AND active = true`,
        [body.username.trim()]
      );
      const user = result.rows[0];
      if (!user || !(await verifyPassword(body.password, user.password_hash))) {
        throw unauthorized('Username atau password salah');
      }

      const token = createSessionToken();
      const tokenHash = hashSessionToken(token);
      await pool.query(
        `INSERT INTO sessions (token_hash, user_id, expires_at)
         VALUES ($1, $2, now() + ($3 * interval '1 hour'))`,
        [tokenHash, user.id, config.sessionTtlHours]
      );
      setSessionCookie(reply, token, config);
      return {
        user: { id: Number(user.id), username: user.username, role: user.role },
      };
    }
  );

  app.get('/api/auth/me', async (request) => {
    const user = await requireAuth(pool, request);
    return { user };
  });

  app.post('/api/auth/logout', async (request, reply) => {
    const token = readSessionToken(request);
    if (token) {
      await pool.query('DELETE FROM sessions WHERE token_hash = $1', [
        hashSessionToken(token),
      ]);
    }
    clearSessionCookie(reply, config);
    return { success: true };
  });

  app.post(
    '/api/auth/password',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['currentPassword', 'newPassword'],
          properties: {
            currentPassword: { type: 'string', minLength: 8, maxLength: 200 },
            newPassword: { type: 'string', minLength: 8, maxLength: 200 },
          },
        },
      },
    },
    async (request, reply) => {
      const user = await requireAuth(pool, request);
      const body = request.body as {
        currentPassword: string;
        newPassword: string;
      };
      if (body.currentPassword === body.newPassword) {
        throw badRequest(
          'PASSWORD_UNCHANGED',
          'Password baru harus berbeda dari password lama'
        );
      }

      await withTransaction(pool, async (client) => {
        const current = await client.query<{ password_hash: string }>(
          'SELECT password_hash FROM users WHERE id = $1 FOR UPDATE',
          [user.id]
        );
        const row = current.rows[0];
        if (!row || !(await verifyPassword(body.currentPassword, row.password_hash))) {
          throw unauthorized('Password lama salah');
        }
        const nextHash = await hashPassword(body.newPassword);
        await client.query(
          'UPDATE users SET password_hash = $2, updated_at = now() WHERE id = $1',
          [user.id, nextHash]
        );
        await client.query('DELETE FROM sessions WHERE user_id = $1', [user.id]);
      });

      clearSessionCookie(reply, config);
      return { success: true, mustLoginAgain: true };
    }
  );
}
