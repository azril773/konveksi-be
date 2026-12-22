import type { FastifyInstance } from 'fastify';
import type { PoolClient } from 'pg';
import type { DatabasePool } from '../../db/pool.js';
import { nextDocumentNumber } from '../../db/document-number.js';
import { withTransaction } from '../../db/transaction.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { positiveId, toMoney } from '../../lib/numbers.js';
import { requireAuth } from '../auth/service.js';
import {
  allocatePositiveToDebts,
  createLedgerEntry,
  createReversalLedgerEntry,
} from '../finance/ledger.js';
import {
  applyStockChange,
  assertItemType,
} from '../inventory/service.js';

interface Dependencies {
  pool: DatabasePool;
}

interface TargetBody {
  tailorId: number;
  finishedItemId: number;
  targetQuantity: number;
  pieceRate: number;
  assignedAt: string;
  deadline?: string | null;
  notes?: string;
  allocations: Array<{ bundleId: number; quantity: number }>;
}

const allocationSchema = {
  type: 'array',
  minItems: 1,
  maxItems: 100,
  items: {
    type: 'object',
    additionalProperties: false,
    required: ['bundleId', 'quantity'],
    properties: {
      bundleId: { type: 'integer', minimum: 1 },
      quantity: { type: 'integer', minimum: 1 },
    },
  },
} as const;

export async function registerProductionRoutes(
  app: FastifyInstance,
  { pool }: Dependencies
): Promise<void> {
  app.get('/api/production-targets', async (request) => {
    await requireAuth(pool, request);
    const query = request.query as { status?: string; tailorId?: string };
    const tailorId = query.tailorId
      ? positiveId(query.tailorId, 'tailorId')
      : null;
    const status = query.status || '';
    const result = await pool.query(
      `SELECT t.*, ta.name AS tailor_name,
              i.name AS item_name, i.sku, i.color, i.size,
              (t.target_quantity - t.accepted_quantity) AS remaining_quantity,
              COALESCE((
                SELECT SUM(l.amount_signed)
                FROM tailor_ledger_entries l
                WHERE l.tailor_id = t.tailor_id
              ), 0) AS tailor_net_balance
       FROM production_targets t
       JOIN tailors ta ON ta.id = t.tailor_id
       JOIN inventory_items i ON i.id = t.finished_item_id
       WHERE ($1 = '' OR t.status = $1)
         AND ($2::bigint IS NULL OR t.tailor_id = $2)
       ORDER BY CASE WHEN t.status = 'OPEN' THEN 0 ELSE 1 END,
                t.assigned_at DESC, t.id DESC`,
      [status, tailorId]
    );
    return { data: result.rows };
  });

  app.post(
    '/api/production-targets',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: [
            'tailorId',
            'finishedItemId',
            'targetQuantity',
            'pieceRate',
            'assignedAt',
            'allocations',
          ],
          properties: {
            tailorId: { type: 'integer', minimum: 1 },
            finishedItemId: { type: 'integer', minimum: 1 },
            targetQuantity: { type: 'integer', minimum: 1 },
            pieceRate: { type: 'integer', minimum: 0 },
            assignedAt: { type: 'string', format: 'date' },
            deadline: { type: ['string', 'null'], format: 'date' },
            notes: { type: 'string', maxLength: 2000 },
            allocations: allocationSchema,
          },
        },
      },
    },
    async (request, reply) => {
      const user = await requireAuth(pool, request);
      const body = request.body as TargetBody;
      validateAllocationTotal(body.targetQuantity, body.allocations);

      const data = await withTransaction(pool, async (client) => {
        const tailor = await client.query(
          'SELECT 1 FROM tailors WHERE id = $1 AND active = true',
          [body.tailorId]
        );
        if (!tailor.rowCount) throw notFound('Penjahit aktif');
        await assertItemType(client, body.finishedItemId, 'FINISHED_GOOD');
        const bundles = await lockAndValidateBundles(
          client,
          body.finishedItemId,
          body.allocations
        );
        const targetNumber = await nextDocumentNumber(
          client,
          'PRODUCTION_TARGET',
          'TGT'
        );
        const target = await client.query<{ id: string }>(
          `INSERT INTO production_targets (
             target_number, tailor_id, finished_item_id, target_quantity,
             piece_rate, assigned_at, deadline, notes, created_by
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           RETURNING id`,
          [
            targetNumber,
            body.tailorId,
            body.finishedItemId,
            body.targetQuantity,
            toMoney(body.pieceRate, 'Tarif upah'),
            body.assignedAt,
            body.deadline || null,
            body.notes?.trim() || null,
            user.id,
          ]
        );
        const targetId = Number(target.rows[0]?.id);

        for (const allocation of bundles) {
          await client.query(
            `INSERT INTO target_bundle_allocations (
               target_id, cut_bundle_id, quantity
             ) VALUES ($1, $2, $3)`,
            [targetId, allocation.bundleId, allocation.quantity]
          );
          await client.query(
            `UPDATE cut_bundles
             SET quantity_available = quantity_available - $2
             WHERE id = $1`,
            [allocation.bundleId, allocation.quantity]
          );
        }
        return { id: targetId, targetNumber };
      });
      return reply.status(201).send({ data });
    }
  );

  app.post(
    '/api/production-targets/:id/increase',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['additionalQuantity', 'allocations'],
          properties: {
            additionalQuantity: { type: 'integer', minimum: 1 },
            allocations: allocationSchema,
            reason: { type: 'string', minLength: 3, maxLength: 2000 },
          },
        },
      },
    },
    async (request) => {
      await requireAuth(pool, request);
      const targetId = positiveId((request.params as { id: string }).id);
      const body = request.body as {
        additionalQuantity: number;
        allocations: Array<{ bundleId: number; quantity: number }>;
        reason?: string;
      };
      validateAllocationTotal(body.additionalQuantity, body.allocations);
      return withTransaction(pool, async (client) => {
        const target = await client.query<{
          finished_item_id: string;
          status: string;
        }>(
          `SELECT finished_item_id, status FROM production_targets
           WHERE id = $1 FOR UPDATE`,
          [targetId]
        );
        const row = target.rows[0];
        if (!row) throw notFound('Target');
        if (row.status !== 'OPEN') {
          throw conflict('TARGET_NOT_OPEN', 'Hanya target terbuka yang dapat ditambah');
        }
        const allocations = await lockAndValidateBundles(
          client,
          Number(row.finished_item_id),
          body.allocations
        );
        for (const allocation of allocations) {
          await client.query(
            `INSERT INTO target_bundle_allocations (
               target_id, cut_bundle_id, quantity
             ) VALUES ($1, $2, $3)
             ON CONFLICT (target_id, cut_bundle_id)
             DO UPDATE SET quantity = target_bundle_allocations.quantity + EXCLUDED.quantity`,
            [targetId, allocation.bundleId, allocation.quantity]
          );
          await client.query(
            `UPDATE cut_bundles
             SET quantity_available = quantity_available - $2
             WHERE id = $1`,
            [allocation.bundleId, allocation.quantity]
          );
        }
        await client.query(
          `UPDATE production_targets
           SET target_quantity = target_quantity + $2,
               notes = concat_ws(E'\n', notes, $3), updated_at = now()
           WHERE id = $1`,
          [
            targetId,
            body.additionalQuantity,
            body.reason ? `Penambahan target: ${body.reason.trim()}` : null,
          ]
        );
        return { data: { id: targetId } };
      });
    }
  );

  app.post(
    '/api/production-targets/:id/receipts',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['finishedQuantity', 'rejectedQuantity'],
          properties: {
            finishedQuantity: { type: 'integer', minimum: 0 },
            rejectedQuantity: { type: 'integer', minimum: 0 },
            notes: { type: 'string', maxLength: 2000 },
          },
        },
      },
    },
    async (request, reply) => {
      const user = await requireAuth(pool, request);
      const targetId = positiveId((request.params as { id: string }).id);
      const body = request.body as {
        finishedQuantity: number;
        rejectedQuantity: number;
        notes?: string;
      };
      if (body.finishedQuantity + body.rejectedQuantity <= 0) {
        throw badRequest(
          'EMPTY_RECEIPT',
          'Penerimaan harus berisi barang jadi atau barang ditolak'
        );
      }

      const data = await withTransaction(pool, async (client) => {
        const target = await client.query<{
          tailor_id: string;
          finished_item_id: string;
          target_quantity: number;
          accepted_quantity: number;
          piece_rate: string;
          status: string;
        }>(
          `SELECT tailor_id, finished_item_id, target_quantity,
                  accepted_quantity, piece_rate, status
           FROM production_targets WHERE id = $1 FOR UPDATE`,
          [targetId]
        );
        const row = target.rows[0];
        if (!row) throw notFound('Target');
        if (row.status !== 'OPEN') {
          throw conflict('TARGET_NOT_OPEN', 'Target sudah tidak terbuka');
        }
        const remaining = row.target_quantity - row.accepted_quantity;
        if (body.finishedQuantity + body.rejectedQuantity > remaining) {
          throw conflict(
            'RECEIPT_EXCEEDS_TARGET',
            'Jumlah penerimaan melebihi sisa target; revisi target terlebih dahulu'
          );
        }

        const receiptNumber = await nextDocumentNumber(
          client,
          'PRODUCTION_RECEIPT',
          'RCV'
        );
        const receipt = await client.query<{ id: string }>(
          `INSERT INTO production_receipts (
             receipt_number, target_id, finished_quantity,
             rejected_quantity, notes, created_by
           ) VALUES ($1, $2, $3, $4, $5, $6)
           RETURNING id`,
          [
            receiptNumber,
            targetId,
            body.finishedQuantity,
            body.rejectedQuantity,
            body.notes?.trim() || null,
            user.id,
          ]
        );
        const receiptId = Number(receipt.rows[0]?.id);
        const nextAccepted = row.accepted_quantity + body.finishedQuantity;
        await client.query(
          `UPDATE production_targets
           SET accepted_quantity = $2,
               rejected_quantity = rejected_quantity + $3,
               status = CASE WHEN $2 = target_quantity THEN 'COMPLETED' ELSE status END,
               updated_at = now()
           WHERE id = $1`,
          [targetId, nextAccepted, body.rejectedQuantity]
        );

        let grossWage = 0;
        let deducted = 0;
        if (body.finishedQuantity > 0) {
          await applyStockChange(client, {
            itemId: Number(row.finished_item_id),
            quantityDelta: body.finishedQuantity,
            movementType: 'PRODUCTION_RECEIPT',
            referenceType: 'PRODUCTION_RECEIPT',
            referenceId: receiptId,
            note: body.notes,
            userId: user.id,
          });
          grossWage = body.finishedQuantity * Number(row.piece_rate);
          if (!Number.isSafeInteger(grossWage)) {
            throw badRequest('AMOUNT_TOO_LARGE', 'Nilai upah terlalu besar');
          }
          if (grossWage > 0) {
            const wageEntryId = await createLedgerEntry(client, {
              tailorId: Number(row.tailor_id),
              entryType: 'WAGE',
              amountSigned: grossWage,
              referenceType: 'PRODUCTION_RECEIPT',
              referenceId: receiptId,
              note: `Upah penerimaan ${receiptNumber}`,
              userId: user.id,
            });
            deducted = await allocatePositiveToDebts(
              client,
              Number(row.tailor_id),
              wageEntryId,
              grossWage
            );
          }
        }
        return {
          id: receiptId,
          receiptNumber,
          grossWage,
          deducted,
          netWageAdded: grossWage - deducted,
          targetCompleted: nextAccepted === row.target_quantity,
        };
      });
      return reply.status(201).send({ data });
    }
  );

  app.post(
    '/api/production-targets/:id/close',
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
      await requireAuth(pool, request);
      const targetId = positiveId((request.params as { id: string }).id);
      const body = request.body as { reason: string };
      const result = await pool.query(
        `UPDATE production_targets
         SET status = 'CLOSED', close_reason = $2, updated_at = now()
         WHERE id = $1 AND status = 'OPEN'
         RETURNING id, target_quantity, accepted_quantity,
                   (target_quantity - accepted_quantity) AS shortage_quantity`,
        [targetId, body.reason.trim()]
      );
      if (!result.rowCount) {
        const exists = await pool.query('SELECT 1 FROM production_targets WHERE id = $1', [
          targetId,
        ]);
        if (!exists.rowCount) throw notFound('Target');
        throw conflict('TARGET_NOT_OPEN', 'Target sudah tidak terbuka');
      }
      return { data: result.rows[0] };
    }
  );

  app.post(
    '/api/production-receipts/:id/reverse',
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
      const receiptId = positiveId((request.params as { id: string }).id);
      const body = request.body as { reason: string };
      return withTransaction(pool, async (client) => {
        const receipt = await client.query<{
          target_id: string;
          receipt_number: string;
          finished_quantity: number;
          rejected_quantity: number;
          status: string;
        }>(
          `SELECT target_id, receipt_number, finished_quantity,
                  rejected_quantity, status
           FROM production_receipts WHERE id = $1 FOR UPDATE`,
          [receiptId]
        );
        const row = receipt.rows[0];
        if (!row) throw notFound('Penerimaan');
        if (row.status !== 'POSTED') {
          throw conflict('ALREADY_REVERSED', 'Penerimaan sudah dibalik');
        }
        const target = await client.query<{
          finished_item_id: string;
          status: string;
        }>(
          `SELECT finished_item_id, status FROM production_targets
           WHERE id = $1 FOR UPDATE`,
          [row.target_id]
        );
        const targetRow = target.rows[0];
        if (!targetRow) throw notFound('Target');
        if (targetRow.status === 'CLOSED') {
          throw conflict(
            'TARGET_ALREADY_CLOSED',
            'Buka koreksi target sebelum membalik penerimaan'
          );
        }

        const reversalNumber = await nextDocumentNumber(
          client,
          'PRODUCTION_RECEIPT_REVERSAL',
          'RRCV'
        );
        const reversal = await client.query<{ id: string }>(
          `INSERT INTO production_receipts (
             receipt_number, target_id, finished_quantity,
             rejected_quantity, notes, status, reversal_of_id, created_by
           ) VALUES ($1, $2, $3, $4, $5, 'REVERSAL', $6, $7)
           RETURNING id`,
          [
            reversalNumber,
            row.target_id,
            row.finished_quantity,
            row.rejected_quantity,
            body.reason.trim(),
            receiptId,
            user.id,
          ]
        );
        const reversalId = Number(reversal.rows[0]?.id);
        if (row.finished_quantity > 0) {
          await applyStockChange(client, {
            itemId: Number(targetRow.finished_item_id),
            quantityDelta: -row.finished_quantity,
            movementType: 'PRODUCTION_RECEIPT_REVERSAL',
            referenceType: 'PRODUCTION_RECEIPT',
            referenceId: reversalId,
            note: body.reason,
            userId: user.id,
          });
        }
        await client.query(
          `UPDATE production_targets
           SET accepted_quantity = accepted_quantity - $2,
               rejected_quantity = rejected_quantity - $3,
               status = 'OPEN', updated_at = now()
           WHERE id = $1`,
          [row.target_id, row.finished_quantity, row.rejected_quantity]
        );
        const wage = await client.query<{ id: string }>(
          `SELECT id FROM tailor_ledger_entries
           WHERE reference_type = 'PRODUCTION_RECEIPT'
             AND reference_id = $1 AND entry_type = 'WAGE'`,
          [receiptId]
        );
        if (wage.rows[0]) {
          await createReversalLedgerEntry(
            client,
            Number(wage.rows[0].id),
            user.id,
            body.reason.trim()
          );
        }
        await client.query(
          "UPDATE production_receipts SET status = 'REVERSED' WHERE id = $1",
          [receiptId]
        );
        return { data: { id: reversalId, receiptNumber: reversalNumber } };
      });
    }
  );
}

function validateAllocationTotal(
  expected: number,
  allocations: Array<{ bundleId: number; quantity: number }>
): void {
  if (new Set(allocations.map((line) => line.bundleId)).size !== allocations.length) {
    throw badRequest(
      'DUPLICATE_BUNDLE',
      'Satu cuttingan hanya boleh muncul sekali dalam target'
    );
  }
  const total = allocations.reduce((sum, line) => sum + line.quantity, 0);
  if (total !== expected) {
    throw badRequest(
      'ALLOCATION_MISMATCH',
      'Jumlah alokasi cuttingan harus sama dengan target'
    );
  }
}

async function lockAndValidateBundles(
  client: PoolClient,
  finishedItemId: number,
  allocations: Array<{ bundleId: number; quantity: number }>
): Promise<Array<{ bundleId: number; quantity: number }>> {
  const sorted = [...allocations].sort((a, b) => a.bundleId - b.bundleId);
  const result: Array<{ bundleId: number; quantity: number }> = [];
  for (const allocation of sorted) {
    const bundle = await client.query<{
      finished_item_id: string;
      quantity_available: number;
    }>(
      `SELECT finished_item_id, quantity_available
       FROM cut_bundles WHERE id = $1 FOR UPDATE`,
      [allocation.bundleId]
    );
    const row = bundle.rows[0];
    if (!row) throw notFound('Cuttingan');
    if (Number(row.finished_item_id) !== finishedItemId) {
      throw conflict(
        'BUNDLE_VARIANT_MISMATCH',
        'Varian cuttingan tidak sama dengan target'
      );
    }
    if (row.quantity_available < allocation.quantity) {
      throw conflict(
        'INSUFFICIENT_WIP',
        `Cuttingan ${allocation.bundleId} tidak mencukupi`
      );
    }
    result.push(allocation);
  }
  return result;
}
