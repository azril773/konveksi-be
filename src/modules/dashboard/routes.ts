import type { FastifyInstance } from 'fastify';
import type { DatabasePool } from '../../db/pool.js';
import { requireAuth } from '../auth/service.js';

interface Dependencies {
  pool: DatabasePool;
}

export async function registerDashboardRoutes(
  app: FastifyInstance,
  { pool }: Dependencies
): Promise<void> {
  app.get('/api/dashboard', async (request) => {
    await requireAuth(pool, request);
    const result = await pool.query<{
      active_tailors: string;
      open_targets: string;
      available_wip: string;
      finished_stock: string;
      tailor_net_balance: string;
      today_retail_sales: string;
    }>(
      `SELECT
         (SELECT COUNT(*) FROM tailors WHERE active = true) AS active_tailors,
         (SELECT COUNT(*) FROM production_targets WHERE status = 'OPEN') AS open_targets,
         (SELECT COALESCE(SUM(quantity_available), 0) FROM cut_bundles) AS available_wip,
         (SELECT COALESCE(SUM(b.quantity), 0)
          FROM inventory_balances b
          JOIN inventory_items i ON i.id = b.item_id
          WHERE i.item_type = 'FINISHED_GOOD') AS finished_stock,
         (SELECT COALESCE(SUM(amount_signed), 0) FROM tailor_ledger_entries) AS tailor_net_balance,
         (SELECT COALESCE(SUM(total_amount), 0)
          FROM retail_sales
          WHERE status = 'POSTED' AND created_at::date = current_date) AS today_retail_sales`
    );
    const row = result.rows[0];
    return {
      data: Object.fromEntries(
        Object.entries(row || {}).map(([key, value]) => [key, Number(value)])
      ),
    };
  });
}
