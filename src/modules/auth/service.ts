import type { FastifyRequest } from 'fastify';
import type { DatabasePool } from '../../db/pool.js';
import { unauthorized } from '../../lib/errors.js';
import { hashSessionToken } from '../../lib/crypto.js';
import { readSessionToken } from '../../lib/http.js';

export interface AuthUser {
  id: number;
  username: string;
  role: 'ADMIN' | 'OWNER';
}

export async function requireAuth(
  pool: DatabasePool,
  request: FastifyRequest
): Promise<AuthUser> {
  const token = readSessionToken(request);
  if (!token) throw unauthorized();
  const tokenHash = hashSessionToken(token);
  const result = await pool.query<{
    id: string;
    username: string;
    role: 'ADMIN' | 'OWNER';
  }>(
    `SELECT u.id, u.username, u.role
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = $1
       AND s.expires_at > now()
       AND u.active = true`,
    [tokenHash]
  );
  const row = result.rows[0];
  if (!row) throw unauthorized();
  return { id: Number(row.id), username: row.username, role: row.role };
}
