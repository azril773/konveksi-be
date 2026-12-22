import type { FastifyInstance } from 'fastify';
import type { DatabasePool } from '../../db/pool.js';
import { withTransaction } from '../../db/transaction.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { positiveId, toMoney } from '../../lib/numbers.js';
import { requireAuth } from '../auth/service.js';

const itemTypes = ['RAW_MATERIAL', 'TAILOR_GOOD', 'FINISHED_GOOD'] as const;
const baseUnits = ['KG', 'METER', 'PCS'] as const;

const itemBodySchema = {
  type: 'object',
  additionalProperties: false,
  required: ['itemType', 'sku', 'name', 'baseUnit'],
  properties: {
    itemType: { type: 'string', enum: itemTypes },
    sku: { type: 'string', minLength: 1, maxLength: 80 },
    name: { type: 'string', minLength: 1, maxLength: 200 },
    baseUnit: { type: 'string', enum: baseUnits },
    productModelId: { type: ['integer', 'null'], minimum: 1 },
    color: { type: 'string', maxLength: 80 },
    size: { type: 'string', maxLength: 40 },
    manualHpp: { type: 'integer', minimum: 0 },
    salePrice: { type: 'integer', minimum: 0 },
  },
} as const;

type ItemBody = {
  itemType: (typeof itemTypes)[number];
  sku: string;
  name: string;
  baseUnit: (typeof baseUnits)[number];
  productModelId?: number | null;
  color?: string;
  size?: string;
  manualHpp?: number;
  salePrice?: number;
  active?: boolean;
};

interface Dependencies {
  pool: DatabasePool;
}

export async function registerItemRoutes(
  app: FastifyInstance,
  { pool }: Dependencies
): Promise<void> {
  app.get('/api/product-models', async (request) => {
    await requireAuth(pool, request);
    const result = await pool.query(
      'SELECT * FROM product_models WHERE active = true ORDER BY name'
    );
    return { data: result.rows };
  });

  app.post(
    '/api/product-models',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['name'],
          properties: {
            name: { type: 'string', minLength: 1, maxLength: 180 },
            category: { type: 'string', maxLength: 120 },
          },
        },
      },
    },
    async (request, reply) => {
      const user = await requireAuth(pool, request);
      const body = request.body as { name: string; category?: string };
      try {
        const result = await pool.query(
          `INSERT INTO product_models (name, category, created_by)
           VALUES ($1, $2, $3)
           RETURNING *`,
          [body.name.trim(), body.category?.trim() || null, user.id]
        );
        return reply.status(201).send({ data: result.rows[0] });
      } catch (error) {
        if ((error as { code?: string }).code === '23505') {
          throw conflict('MODEL_NAME_EXISTS', 'Nama model sudah digunakan');
        }
        throw error;
      }
    }
  );

  app.get('/api/items', async (request) => {
    await requireAuth(pool, request);
    const query = request.query as { type?: string; search?: string };
    const type = query.type || '';
    const search = query.search?.trim() || '';
    const result = await pool.query(
      `SELECT i.*, m.name AS model_name, b.quantity
       FROM inventory_items i
       LEFT JOIN product_models m ON m.id = i.product_model_id
       JOIN inventory_balances b ON b.item_id = i.id
       WHERE i.active = true
         AND ($1 = '' OR i.item_type = $1)
         AND ($2 = '' OR i.name ILIKE '%' || $2 || '%' OR i.sku ILIKE '%' || $2 || '%')
       ORDER BY i.item_type, i.name`,
      [type, search]
    );
    return {
      data: result.rows.map((row) => ({
        ...row,
        id: Number(row.id),
        product_model_id: row.product_model_id
          ? Number(row.product_model_id)
          : null,
        quantity: Number(row.quantity),
        manual_hpp: Number(row.manual_hpp),
        sale_price: Number(row.sale_price),
      })),
    };
  });

  app.post(
    '/api/items',
    { schema: { body: itemBodySchema } },
    async (request, reply) => {
      const user = await requireAuth(pool, request);
      const body = request.body as ItemBody;
      validateItemBody(body);
      try {
        const item = await withTransaction(pool, async (client) => {
          const result = await client.query(
            `INSERT INTO inventory_items (
               item_type, sku, name, base_unit, product_model_id,
               color, size, manual_hpp, sale_price, created_by
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
             RETURNING *`,
            [
              body.itemType,
              body.sku.trim(),
              body.name.trim(),
              body.baseUnit,
              body.productModelId || null,
              body.color?.trim() || null,
              body.size?.trim() || null,
              toMoney(body.manualHpp || 0, 'HPP'),
              toMoney(body.salePrice || 0, 'Harga jual'),
              user.id,
            ]
          );
          const row = result.rows[0];
          await client.query(
            'INSERT INTO inventory_balances (item_id, quantity) VALUES ($1, 0)',
            [row.id]
          );
          return row;
        });
        return reply.status(201).send({ data: item });
      } catch (error) {
        if ((error as { code?: string }).code === '23505') {
          throw conflict('SKU_EXISTS', 'SKU sudah digunakan');
        }
        throw error;
      }
    }
  );

  app.patch(
    '/api/items/:id',
    {
      schema: {
        body: {
          ...itemBodySchema,
          properties: {
            ...itemBodySchema.properties,
            active: { type: 'boolean' },
          },
        },
      },
    },
    async (request) => {
      await requireAuth(pool, request);
      const id = positiveId((request.params as { id: string }).id);
      const body = request.body as ItemBody;
      validateItemBody(body);
      const result = await pool.query(
        `UPDATE inventory_items
         SET item_type = $2, sku = $3, name = $4, base_unit = $5,
             product_model_id = $6, color = $7, size = $8,
             manual_hpp = $9, sale_price = $10,
             active = COALESCE($11, active), updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [
          id,
          body.itemType,
          body.sku.trim(),
          body.name.trim(),
          body.baseUnit,
          body.productModelId || null,
          body.color?.trim() || null,
          body.size?.trim() || null,
          toMoney(body.manualHpp || 0, 'HPP'),
          toMoney(body.salePrice || 0, 'Harga jual'),
          body.active ?? null,
        ]
      );
      if (!result.rowCount) throw notFound('Barang');
      return { data: result.rows[0] };
    }
  );
}

function validateItemBody(body: ItemBody): void {
  if (body.itemType === 'FINISHED_GOOD') {
    if (!body.productModelId) {
      throw badRequest(
        'MODEL_REQUIRED',
        'Barang jadi harus memiliki model produk'
      );
    }
    if (body.baseUnit !== 'PCS') {
      throw badRequest('INVALID_UNIT', 'Satuan barang jadi harus PCS');
    }
  } else if (body.productModelId) {
    throw badRequest(
      'MODEL_NOT_ALLOWED',
      'Model produk hanya berlaku untuk barang jadi'
    );
  }
}
