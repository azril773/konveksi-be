import pg from 'pg';

const { Pool } = pg;

export type DatabasePool = InstanceType<typeof Pool>;

export function createPool(connectionString: string): DatabasePool {
  const pool = new Pool({
    connectionString,
    max: 5,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });

  pool.on('error', (error) => {
    console.error('Unexpected PostgreSQL pool error', error);
  });

  return pool;
}
