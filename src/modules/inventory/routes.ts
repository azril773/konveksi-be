import type { FastifyInstance } from 'fastify';
import type { DatabasePool } from '../../db/pool.js';
import { nextDocumentNumber } from '../../db/document-number.js';
import { withTransaction } from '../../db/transaction.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { positiveId, toMoney, toPositiveQuantity } from '../../lib/numbers.js';
import { requireAuth } from '../auth/service.js';
import {
  applyStockChange,
  assertAdjustmentAllowed,
  assertStockEntryAllowed,
  lockItemsInOrder,
} from './service.js';

interface Dependencies {
  pool: DatabasePool;
}

export async function registerInventoryRoutes(
  app: FastifyInstance,
  { pool }: Dependencies
): Promise<void> {
  app.get('/api/inventory/movements', async (request) => {
    await requireAuth(pool, request);
    const query = request.query as { itemId?: string; limit?: string };
    const itemId = query.itemId ? positiveId(query.itemId, 'itemId') : null;
    const limit = Math.min(Math.max(Number(query.limit) || 100, 1), 500);
    const result = await pool.query(
      `SELECT m.*, i.sku, i.name, i.base_unit
       FROM stock_movements m
       JOIN inventory_items i ON i.id = m.item_id
       WHERE ($1::bigint IS NULL OR m.item_id = $1)
       ORDER BY m.created_at DESC, m.id DESC
       LIMIT $2`,
      [itemId, limit]
    );
    return { data: result.rows };
  });

  app.post(
    '/api/inventory/stock-entries',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['lines'],
          properties: {
            source: { type: 'string', maxLength: 200 },
            note: { type: 'string', maxLength: 2000 },
            lines: {
              type: 'array',
              minItems: 1,
              maxItems: 100,
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['itemId', 'quantity', 'unitCost'],
                properties: {
                  itemId: { type: 'integer', minimum: 1 },
                  quantity: { type: 'number', exclusiveMinimum: 0 },
                  unitCost: { type: 'integer', minimum: 0 },
                  packageCount: { type: 'number', exclusiveMinimum: 0 },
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
        source?: string;
        note?: string;
        lines: Array<{
          itemId: number;
          quantity: number;
          unitCost: number;
          packageCount?: number;
        }>;
      };
      assertUniqueItemIds(body.lines.map((line) => line.itemId));

      const data = await withTransaction(pool, async (client) => {
        await lockItemsInOrder(
          client,
          body.lines.map((line) => line.itemId)
        );
        for (const itemId of [...body.lines]
          .sort((a, b) => a.itemId - b.itemId)
          .map((line) => line.itemId)) {
          await assertStockEntryAllowed(client, itemId);
        }
        const entryNumber = await nextDocumentNumber(
          client,
          'STOCK_ENTRY',
          'STK'
        );
        const entry = await client.query<{ id: string }>(
          `INSERT INTO stock_entries (entry_number, source, note, created_by)
           VALUES ($1, $2, $3, $4)
           RETURNING id`,
          [
            entryNumber,
            body.source?.trim() || null,
            body.note?.trim() || null,
            user.id,
          ]
        );
        const entryId = Number(entry.rows[0]?.id);

        for (const line of [...body.lines].sort((a, b) => a.itemId - b.itemId)) {
          const quantity = toPositiveQuantity(line.quantity, 'Jumlah stok masuk');
          await client.query(
            `INSERT INTO stock_entry_lines (
               stock_entry_id, item_id, quantity, unit_cost, package_count
             ) VALUES ($1, $2, $3, $4, $5)`,
            [
              entryId,
              line.itemId,
              quantity,
              toMoney(line.unitCost, 'Harga perolehan'),
              line.packageCount || null,
            ]
          );
          await applyStockChange(client, {
            itemId: line.itemId,
            quantityDelta: line.quantity,
            movementType: 'STOCK_IN',
            referenceType: 'STOCK_ENTRY',
            referenceId: entryId,
            note: body.note,
            userId: user.id,
          });
        }
        return { id: entryId, entryNumber };
      });
      return reply.status(201).send({ data });
    }
  );

  app.post(
    '/api/inventory/adjustments',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['itemId', 'quantityDelta', 'reason'],
          properties: {
            itemId: { type: 'integer', minimum: 1 },
            quantityDelta: { type: 'number', not: { const: 0 } },
            reason: { type: 'string', minLength: 3, maxLength: 2000 },
          },
        },
      },
    },
    async (request, reply) => {
      const user = await requireAuth(pool, request);
      const body = request.body as {
        itemId: number;
        quantityDelta: number;
        reason: string;
      };
      if (!Number.isFinite(body.quantityDelta) || body.quantityDelta === 0) {
        throw badRequest('INVALID_QUANTITY', 'Perubahan stok tidak boleh nol');
      }
      const data = await withTransaction(pool, async (client) => {
        await assertAdjustmentAllowed(
          client,
          body.itemId,
          body.quantityDelta
        );
        const adjustmentNumber = await nextDocumentNumber(
          client,
          'STOCK_ADJUSTMENT',
          'ADJ'
        );
        const result = await client.query<{ id: string }>(
          `INSERT INTO stock_adjustments (
             adjustment_number, item_id, quantity_delta, reason, created_by
           ) VALUES ($1, $2, $3, $4, $5)
           RETURNING id`,
          [
            adjustmentNumber,
            body.itemId,
            body.quantityDelta.toFixed(3),
            body.reason.trim(),
            user.id,
          ]
        );
        const id = Number(result.rows[0]?.id);
        await applyStockChange(client, {
          itemId: body.itemId,
          quantityDelta: body.quantityDelta,
          movementType: 'ADJUSTMENT',
          referenceType: 'STOCK_ADJUSTMENT',
          referenceId: id,
          note: body.reason,
          userId: user.id,
        });
        return { id, adjustmentNumber };
      });
      return reply.status(201).send({ data });
    }
  );

  app.post(
    '/api/inventory/stock-entries/:id/reverse',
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
      const id = positiveId((request.params as { id: string }).id);
      const body = request.body as { reason: string };
      return withTransaction(pool, async (client) => {
        const original = await client.query<{
          status: string;
          entry_number: string;
        }>(
          'SELECT status, entry_number FROM stock_entries WHERE id = $1 FOR UPDATE',
          [id]
        );
        const row = original.rows[0];
        if (!row) throw notFound('Stok masuk');
        if (row.status !== 'POSTED') {
          throw conflict('ALREADY_REVERSED', 'Stok masuk sudah dibalik');
        }
        const lines = await client.query<{ item_id: string; quantity: string }>(
          `SELECT item_id, quantity FROM stock_entry_lines
           WHERE stock_entry_id = $1 ORDER BY item_id`,
          [id]
        );
        const reversalNumber = await nextDocumentNumber(
          client,
          'STOCK_ENTRY_REVERSAL',
          'RSTK'
        );
        const reversal = await client.query<{ id: string }>(
          `INSERT INTO stock_entries (
             entry_number, source, note, status, reversal_of_id, created_by
           ) VALUES ($1, $2, $3, 'REVERSAL', $4, $5)
           RETURNING id`,
          [
            reversalNumber,
            `Reversal ${row.entry_number}`,
            body.reason.trim(),
            id,
            user.id,
          ]
        );
        const reversalId = Number(reversal.rows[0]?.id);
        for (const line of lines.rows) {
          await applyStockChange(client, {
            itemId: Number(line.item_id),
            quantityDelta: -Number(line.quantity),
            movementType: 'STOCK_IN_REVERSAL',
            referenceType: 'STOCK_ENTRY',
            referenceId: reversalId,
            note: body.reason,
            userId: user.id,
          });
        }
        await client.query(
          "UPDATE stock_entries SET status = 'REVERSED' WHERE id = $1",
          [id]
        );
        return { data: { id: reversalId, entryNumber: reversalNumber } };
      });
    }
  );

  app.post(
    '/api/inventory/adjustments/:id/reverse',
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
      const id = positiveId((request.params as { id: string }).id);
      const body = request.body as { reason: string };
      return withTransaction(pool, async (client) => {
        const original = await client.query<{
          adjustment_number: string;
          item_id: string;
          quantity_delta: string;
          status: string;
        }>(
          `SELECT adjustment_number, item_id, quantity_delta, status
           FROM stock_adjustments WHERE id = $1 FOR UPDATE`,
          [id]
        );
        const row = original.rows[0];
        if (!row) throw notFound('Penyesuaian stok');
        if (row.status !== 'POSTED') {
          throw conflict('ALREADY_REVERSED', 'Penyesuaian stok sudah dibalik');
        }

        const reversalNumber = await nextDocumentNumber(
          client,
          'STOCK_ADJUSTMENT_REVERSAL',
          'RADJ'
        );
        const reversalDelta = -Number(row.quantity_delta);
        const reversal = await client.query<{ id: string }>(
          `INSERT INTO stock_adjustments (
             adjustment_number, item_id, quantity_delta, reason,
             status, reversal_of_id, created_by
           ) VALUES ($1, $2, $3, $4, 'REVERSAL', $5, $6)
           RETURNING id`,
          [
            reversalNumber,
            row.item_id,
            reversalDelta.toFixed(3),
            body.reason.trim(),
            id,
            user.id,
          ]
        );
        const reversalId = Number(reversal.rows[0]?.id);
        const originalMovement = await client.query<{ id: string }>(
          `SELECT id FROM stock_movements
           WHERE reference_type = 'STOCK_ADJUSTMENT' AND reference_id = $1
           ORDER BY id LIMIT 1`,
          [id]
        );
        await applyStockChange(client, {
          itemId: Number(row.item_id),
          quantityDelta: reversalDelta,
          movementType: 'ADJUSTMENT_REVERSAL',
          referenceType: 'STOCK_ADJUSTMENT',
          referenceId: reversalId,
          note: body.reason,
          userId: user.id,
          reversalOfId: originalMovement.rows[0]
            ? Number(originalMovement.rows[0].id)
            : undefined,
        });
        await client.query(
          "UPDATE stock_adjustments SET status = 'REVERSED' WHERE id = $1",
          [id]
        );
        return { data: { id: reversalId, adjustmentNumber: reversalNumber } };
      });
    }
  );
}

function assertUniqueItemIds(itemIds: number[]): void {
  if (new Set(itemIds).size !== itemIds.length) {
    throw badRequest(
      'DUPLICATE_ITEM',
      'Satu barang hanya boleh muncul sekali dalam satu transaksi'
    );
  }
}
