import type { FastifyInstance } from 'fastify';
import type { DatabasePool } from '../../db/pool.js';
import { nextDocumentNumber } from '../../db/document-number.js';
import { withTransaction } from '../../db/transaction.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { positiveId, toMoney } from '../../lib/numbers.js';
import { requireAuth } from '../auth/service.js';
import {
  applyStockChange,
  assertItemType,
  lockItemsInOrder,
} from '../inventory/service.js';

interface Dependencies {
  pool: DatabasePool;
}

export async function registerSalesRoutes(
  app: FastifyInstance,
  { pool }: Dependencies
): Promise<void> {
  app.get('/api/retail-sales', async (request) => {
    await requireAuth(pool, request);
    const query = request.query as { limit?: string; search?: string };
    const limit = Math.min(Math.max(Number(query.limit) || 100, 1), 500);
    const search = query.search?.trim() || '';
    const result = await pool.query(
      `SELECT s.*,
              COALESCE((
                SELECT json_agg(json_build_object(
                  'itemId', si.item_id,
                  'name', i.name,
                  'sku', i.sku,
                  'quantity', si.quantity,
                  'unitPrice', si.unit_price,
                  'lineTotal', si.line_total
                ) ORDER BY si.id)
                FROM retail_sale_items si
                JOIN inventory_items i ON i.id = si.item_id
                WHERE si.retail_sale_id = s.id
              ), '[]'::json) AS items
       FROM retail_sales s
       WHERE ($1 = '' OR s.customer_name ILIKE '%' || $1 || '%'
                       OR s.customer_phone ILIKE '%' || $1 || '%'
                       OR s.sale_number ILIKE '%' || $1 || '%')
       ORDER BY s.created_at DESC, s.id DESC
       LIMIT $2`,
      [search, limit]
    );
    return { data: result.rows };
  });

  app.post(
    '/api/retail-sales',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['customerName', 'customerPhone', 'paymentMethod', 'items'],
          properties: {
            customerName: { type: 'string', minLength: 1, maxLength: 160 },
            customerPhone: { type: 'string', minLength: 3, maxLength: 40 },
            paymentMethod: { type: 'string', enum: ['CASH', 'TRANSFER'] },
            notes: { type: 'string', maxLength: 2000 },
            items: {
              type: 'array',
              minItems: 1,
              maxItems: 100,
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['itemId', 'quantity', 'unitPrice'],
                properties: {
                  itemId: { type: 'integer', minimum: 1 },
                  quantity: { type: 'integer', minimum: 1 },
                  unitPrice: { type: 'integer', minimum: 0 },
                },
              },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const user = await requireAuth(pool, request);
      const body = request.body as {
        customerName: string;
        customerPhone: string;
        paymentMethod: 'CASH' | 'TRANSFER';
        notes?: string;
        items: Array<{ itemId: number; quantity: number; unitPrice: number }>;
      };
      const itemIds = body.items.map((item) => item.itemId);
      if (new Set(itemIds).size !== itemIds.length) {
        throw badRequest(
          'DUPLICATE_ITEM',
          'Satu barang hanya boleh muncul sekali dalam transaksi'
        );
      }

      const data = await withTransaction(pool, async (client) => {
        await lockItemsInOrder(client, itemIds);
        const lines = [];
        for (const item of body.items) {
          await assertItemType(client, item.itemId, 'FINISHED_GOOD');
          const product = await client.query<{ manual_hpp: string }>(
            'SELECT manual_hpp FROM inventory_items WHERE id = $1',
            [item.itemId]
          );
          const unitPrice = toMoney(item.unitPrice, 'Harga jual');
          const lineTotal = unitPrice * item.quantity;
          if (!Number.isSafeInteger(lineTotal)) {
            throw badRequest('AMOUNT_TOO_LARGE', 'Total penjualan terlalu besar');
          }
          lines.push({
            ...item,
            unitPrice,
            lineTotal,
            manualHpp: Number(product.rows[0]?.manual_hpp || 0),
          });
        }
        const totalAmount = lines.reduce((sum, line) => sum + line.lineTotal, 0);
        const saleNumber = await nextDocumentNumber(
          client,
          'RETAIL_SALE',
          'SAL'
        );
        const sale = await client.query<{ id: string }>(
          `INSERT INTO retail_sales (
             sale_number, customer_name, customer_phone,
             payment_method, total_amount, notes, created_by
           ) VALUES ($1, $2, $3, $4, $5, $6, $7)
           RETURNING id`,
          [
            saleNumber,
            body.customerName.trim(),
            body.customerPhone.trim(),
            body.paymentMethod,
            totalAmount,
            body.notes?.trim() || null,
            user.id,
          ]
        );
        const saleId = Number(sale.rows[0]?.id);
        for (const line of [...lines].sort((a, b) => a.itemId - b.itemId)) {
          await client.query(
            `INSERT INTO retail_sale_items (
               retail_sale_id, item_id, quantity, unit_price,
               manual_hpp_snapshot, line_total
             ) VALUES ($1, $2, $3, $4, $5, $6)`,
            [
              saleId,
              line.itemId,
              line.quantity,
              line.unitPrice,
              line.manualHpp,
              line.lineTotal,
            ]
          );
          await applyStockChange(client, {
            itemId: line.itemId,
            quantityDelta: -line.quantity,
            movementType: 'RETAIL_SALE',
            referenceType: 'RETAIL_SALE',
            referenceId: saleId,
            note: body.notes,
            userId: user.id,
          });
        }
        return { id: saleId, saleNumber, totalAmount };
      });
      return reply.status(201).send({ data });
    }
  );

  app.post(
    '/api/retail-sales/:id/reverse',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['reason'],
          properties: {
            reason: { type: 'string', minLength: 3, maxLength: 2000 },
          },
        },
      },
    },
    async (request) => {
      const user = await requireAuth(pool, request);
      const saleId = positiveId((request.params as { id: string }).id);
      const body = request.body as { reason: string };
      return withTransaction(pool, async (client) => {
        const sale = await client.query<{
          sale_number: string;
          customer_name: string;
          customer_phone: string;
          payment_method: 'CASH' | 'TRANSFER';
          total_amount: string;
          status: string;
        }>(
          `SELECT sale_number, customer_name, customer_phone,
                  payment_method, total_amount, status
           FROM retail_sales WHERE id = $1 FOR UPDATE`,
          [saleId]
        );
        const row = sale.rows[0];
        if (!row) throw notFound('Penjualan ecer');
        if (row.status !== 'POSTED') {
          throw conflict('ALREADY_REVERSED', 'Penjualan sudah dibalik');
        }
        const lines = await client.query<{
          item_id: string;
          quantity: number;
        }>(
          'SELECT item_id, quantity FROM retail_sale_items WHERE retail_sale_id = $1 ORDER BY item_id',
          [saleId]
        );
        const reversalNumber = await nextDocumentNumber(
          client,
          'RETAIL_SALE_REVERSAL',
          'RSAL'
        );
        const reversal = await client.query<{ id: string }>(
          `INSERT INTO retail_sales (
             sale_number, customer_name, customer_phone, payment_method,
             total_amount, notes, status, reversal_of_id, created_by
           ) VALUES ($1, $2, $3, $4, $5, $6, 'REVERSAL', $7, $8)
           RETURNING id`,
          [
            reversalNumber,
            row.customer_name,
            row.customer_phone,
            row.payment_method,
            row.total_amount,
            body.reason.trim(),
            saleId,
            user.id,
          ]
        );
        const reversalId = Number(reversal.rows[0]?.id);
        for (const line of lines.rows) {
          await applyStockChange(client, {
            itemId: Number(line.item_id),
            quantityDelta: line.quantity,
            movementType: 'RETAIL_SALE_REVERSAL',
            referenceType: 'RETAIL_SALE',
            referenceId: reversalId,
            note: body.reason,
            userId: user.id,
          });
        }
        await client.query(
          "UPDATE retail_sales SET status = 'REVERSED' WHERE id = $1",
          [saleId]
        );
        return { data: { id: reversalId, saleNumber: reversalNumber } };
      });
    }
  );
}
