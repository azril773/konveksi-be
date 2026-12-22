import type { FastifyInstance } from 'fastify';
import type { DatabasePool } from '../../db/pool.js';
import { conflict, notFound } from '../../lib/errors.js';
import { positiveId } from '../../lib/numbers.js';
import { requireAuth } from '../auth/service.js';

const tailorBodySchema = {
  type: 'object',
  additionalProperties: false,
  required: ['name'],
  properties: {
    name: { type: 'string', minLength: 1, maxLength: 160 },
    phone: { type: 'string', maxLength: 40 },
    address: { type: 'string', maxLength: 1000 },
    notes: { type: 'string', maxLength: 2000 },
  },
} as const;

interface Dependencies {
  pool: DatabasePool;
}

export async function registerTailorRoutes(
  app: FastifyInstance,
  { pool }: Dependencies
): Promise<void> {
  app.get('/api/tailors', async (request) => {
    await requireAuth(pool, request);
    const query = request.query as { includeInactive?: string; search?: string };
    const includeInactive = query.includeInactive === 'true';
    const search = query.search?.trim() || '';
    const result = await pool.query(
      `SELECT t.*,
              COALESCE(SUM(l.amount_signed), 0) AS net_balance
       FROM tailors t
       LEFT JOIN tailor_ledger_entries l ON l.tailor_id = t.id
       WHERE ($1::boolean OR t.active = true)
         AND ($2 = '' OR t.name ILIKE '%' || $2 || '%' OR COALESCE(t.phone, '') ILIKE '%' || $2 || '%')
       GROUP BY t.id
       ORDER BY t.active DESC, t.name`,
      [includeInactive, search]
    );
    return {
      data: result.rows.map((row) => ({
        ...row,
        id: Number(row.id),
        net_balance: Number(row.net_balance),
      })),
    };
  });

  app.post(
    '/api/tailors',
    { schema: { body: tailorBodySchema } },
    async (request, reply) => {
      const user = await requireAuth(pool, request);
      const body = request.body as {
        name: string;
        phone?: string;
        address?: string;
        notes?: string;
      };
      const result = await pool.query(
        `INSERT INTO tailors (name, phone, address, notes, created_by)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING *`,
        [
          body.name.trim(),
          body.phone?.trim() || null,
          body.address?.trim() || null,
          body.notes?.trim() || null,
          user.id,
        ]
      );
      return reply.status(201).send({ data: result.rows[0] });
    }
  );

  app.patch(
    '/api/tailors/:id',
    {
      schema: {
        body: {
          ...tailorBodySchema,
          properties: {
            ...tailorBodySchema.properties,
            active: { type: 'boolean' },
          },
        },
      },
    },
    async (request) => {
      await requireAuth(pool, request);
      const id = positiveId((request.params as { id: string }).id);
      const body = request.body as {
        name: string;
        phone?: string;
        address?: string;
        notes?: string;
        active?: boolean;
      };
      if (body.active === false) {
        const open = await pool.query(
          `SELECT 1 FROM production_targets
           WHERE tailor_id = $1 AND status = 'OPEN' LIMIT 1`,
          [id]
        );
        if (open.rowCount) {
          throw conflict(
            'TAILOR_HAS_OPEN_TARGET',
            'Penjahit masih memiliki target terbuka'
          );
        }
      }
      const result = await pool.query(
        `UPDATE tailors
         SET name = $2, phone = $3, address = $4, notes = $5,
             active = COALESCE($6, active), updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [
          id,
          body.name.trim(),
          body.phone?.trim() || null,
          body.address?.trim() || null,
          body.notes?.trim() || null,
          body.active ?? null,
        ]
      );
      if (!result.rowCount) throw notFound('Penjahit');
      return { data: result.rows[0] };
    }
  );
}
