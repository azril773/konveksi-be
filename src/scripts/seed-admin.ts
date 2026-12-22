import { loadConfig } from '../config.js';
import { createPool } from '../db/pool.js';
import { hashPassword } from '../lib/crypto.js';

const username = process.env.ADMIN_USERNAME?.trim();
const password = process.env.ADMIN_PASSWORD;

if (!username || !password || password.length < 8) {
  throw new Error(
    'Set ADMIN_USERNAME and ADMIN_PASSWORD (minimum 8 characters) before seeding'
  );
}
if (password === 'change-me-before-seeding') {
  throw new Error('Refusing to seed the placeholder ADMIN_PASSWORD');
}

const config = loadConfig();
const pool = createPool(config.databaseUrl);
try {
  const passwordHash = await hashPassword(password);
  const result = await pool.query<{ id: string }>(
    `INSERT INTO users (username, password_hash, role)
     VALUES ($1, $2, 'ADMIN')
     ON CONFLICT DO NOTHING
     RETURNING id`,
    [username, passwordHash]
  );
  if (!result.rowCount) {
    throw new Error(`User ${username} already exists`);
  }
  console.log(`Created Admin user ${username}`);
} finally {
  await pool.end();
}
