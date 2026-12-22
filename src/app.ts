import Fastify, { type FastifyInstance } from 'fastify';
import type { AppConfig } from './config.js';
import type { DatabasePool } from './db/pool.js';
import { AppError, sendError } from './lib/errors.js';
import { registerCors } from './lib/http.js';
import { registerAuthRoutes } from './modules/auth/routes.js';
import { registerCuttingRoutes } from './modules/cutting/routes.js';
import { registerDashboardRoutes } from './modules/dashboard/routes.js';
import { registerFinanceRoutes } from './modules/finance/routes.js';
import { registerInventoryRoutes } from './modules/inventory/routes.js';
import { registerItemRoutes } from './modules/items/routes.js';
import { registerProductionRoutes } from './modules/production/routes.js';
import { registerSalesRoutes } from './modules/sales/routes.js';
import { registerTailorRoutes } from './modules/tailors/routes.js';

export interface AppDependencies {
  pool: DatabasePool;
  config: AppConfig;
}

export async function buildApp(dependencies: AppDependencies): Promise<FastifyInstance> {
  const app = Fastify({ logger: true });
  registerCors(app, dependencies.config);

  app.setErrorHandler((error, _request, reply) => {
    const validationError = error as { validation?: unknown };
    if (validationError.validation) {
      sendError(
        new AppError(400, 'VALIDATION_ERROR', 'Data yang dikirim tidak valid'),
        reply
      );
      return;
    }
    sendError(error, reply);
  });

  app.get('/api/health', async () => {
    await dependencies.pool.query('SELECT 1');
    return { status: 'ok' };
  });

  await registerAuthRoutes(app, dependencies);
  await registerTailorRoutes(app, dependencies);
  await registerItemRoutes(app, dependencies);
  await registerInventoryRoutes(app, dependencies);
  await registerCuttingRoutes(app, dependencies);
  await registerProductionRoutes(app, dependencies);
  await registerFinanceRoutes(app, dependencies);
  await registerSalesRoutes(app, dependencies);
  await registerDashboardRoutes(app, dependencies);
  return app;
}
