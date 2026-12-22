import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { createPool } from './db/pool.js';

const config = loadConfig();
const pool = createPool(config.databaseUrl);
const app = await buildApp({ pool, config });

const shutdown = async (): Promise<void> => {
  await app.close();
  await pool.end();
};

process.on('SIGINT', () => void shutdown().finally(() => process.exit(0)));
process.on('SIGTERM', () => void shutdown().finally(() => process.exit(0)));

await app.listen({ host: config.host, port: config.port });
