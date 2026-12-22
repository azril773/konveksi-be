import type { FastifyInstance } from 'fastify';
import type { DatabasePool } from '../../db/pool.js';
import { nextDocumentNumber } from '../../db/document-number.js';
import { withTransaction } from '../../db/transaction.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { positiveId, toPositiveQuantity } from '../../lib/numbers.js';
import { requireAuth } from '../auth/service.js';
import {
  applyStockChange,
  assertItemType,
  lockItemsInOrder,
} from '../inventory/service.js';
import { isCuttingBalanceValid } from './validation.js';

interface Dependencies {
  pool: DatabasePool;
}

interface CuttingBody {
  cuttingDate: string;
  cutterName?: string;
  notes?: string;
  materials: Array<{
    itemId: number;
    issuedQuantity: number;
    embodiedQuantity: number;
    returnedQuantity: number;
    wasteQuantity: number;
  }>;
  bundles: Array<{ finishedItemId: number; quantity: number }>;
}

const quantityProperty = { type: 'number', minimum: 0 } as const;

export async function registerCuttingRoutes(
  app: FastifyInstance,
  { pool }: Dependencies
): Promise<void> {
  app.get('/api/cutting-batches', async (request) => {
    await requireAuth(pool, request);
    const result = await pool.query(
      `SELECT b.*,
              COALESCE((
                SELECT json_agg(json_build_object(
                  'id', cb.id,
                  'finishedItemId', cb.finished_item_id,
                  'itemName', i.name,
                  'sku', i.sku,
                  'quantityTotal', cb.quantity_total,
                  'quantityAvailable', cb.quantity_available
                ) ORDER BY cb.id)
                FROM cut_bundles cb
                JOIN inventory_items i ON i.id = cb.finished_item_id
                WHERE cb.cutting_batch_id = b.id
              ), '[]'::json) AS bundles
       FROM cutting_batches b
       ORDER BY b.cutting_date DESC, b.id DESC`
    );
    return { data: result.rows };
  });

  app.post(
    '/api/cutting-batches',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['cuttingDate', 'materials', 'bundles'],
          properties: {
            cuttingDate: { type: 'string', format: 'date' },
            cutterName: { type: 'string', maxLength: 160 },
            notes: { type: 'string', maxLength: 2000 },
            materials: {
              type: 'array',
              minItems: 1,
              maxItems: 50,
              items: {
                type: 'object',
                additionalProperties: false,
                required: [
                  'itemId',
                  'issuedQuantity',
                  'embodiedQuantity',
                  'returnedQuantity',
                  'wasteQuantity',
                ],
                properties: {
                  itemId: { type: 'integer', minimum: 1 },
                  issuedQuantity: { type: 'number', exclusiveMinimum: 0 },
                  embodiedQuantity: quantityProperty,
                  returnedQuantity: quantityProperty,
                  wasteQuantity: quantityProperty,
                },
              },
            },
            bundles: {
              type: 'array',
              minItems: 1,
              maxItems: 100,
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['finishedItemId', 'quantity'],
                properties: {
                  finishedItemId: { type: 'integer', minimum: 1 },
                  quantity: { type: 'integer', minimum: 1 },
                },
              },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const user = await requireAuth(pool, request);
      const body = request.body as CuttingBody;
      validateCuttingBody(body);

      const data = await withTransaction(pool, async (client) => {
        const rawItemIds = body.materials.map((line) => line.itemId);
        await lockItemsInOrder(client, rawItemIds);
        const batchNumber = await nextDocumentNumber(client, 'CUTTING', 'CUT');
        const batch = await client.query<{ id: string }>(
          `INSERT INTO cutting_batches (
             batch_number, cutting_date, cutter_name, notes, created_by
           ) VALUES ($1, $2, $3, $4, $5)
           RETURNING id`,
          [
            batchNumber,
            body.cuttingDate,
            body.cutterName?.trim() || null,
            body.notes?.trim() || null,
            user.id,
          ]
        );
        const batchId = Number(batch.rows[0]?.id);

        for (const line of [...body.materials].sort(
          (a, b) => a.itemId - b.itemId
        )) {
          await assertItemType(client, line.itemId, 'RAW_MATERIAL');
          await client.query(
            `INSERT INTO cutting_material_lines (
               cutting_batch_id, item_id, issued_quantity, embodied_quantity,
               returned_quantity, waste_quantity
             ) VALUES ($1, $2, $3, $4, $5, $6)`,
            [
              batchId,
              line.itemId,
              toPositiveQuantity(line.issuedQuantity, 'Bahan keluar'),
              line.embodiedQuantity.toFixed(3),
              line.returnedQuantity.toFixed(3),
              line.wasteQuantity.toFixed(3),
            ]
          );
          const netConsumed = line.embodiedQuantity + line.wasteQuantity;
          if (netConsumed > 0) {
            await applyStockChange(client, {
              itemId: line.itemId,
              quantityDelta: -netConsumed,
              movementType: 'CUTTING_CONSUMPTION',
              referenceType: 'CUTTING_BATCH',
              referenceId: batchId,
              note: body.notes,
              userId: user.id,
            });
          }
        }

        const bundles = [];
        for (const line of body.bundles) {
          await assertItemType(client, line.finishedItemId, 'FINISHED_GOOD');
          const created = await client.query<{
            id: string;
            finished_item_id: string;
            quantity_total: number;
            quantity_available: number;
          }>(
            `INSERT INTO cut_bundles (
               cutting_batch_id, finished_item_id,
               quantity_total, quantity_available
             ) VALUES ($1, $2, $3, $3)
             RETURNING *`,
            [batchId, line.finishedItemId, line.quantity]
          );
          bundles.push(created.rows[0]);
        }

        return { id: batchId, batchNumber, bundles };
      });
      return reply.status(201).send({ data });
    }
  );

  app.post(
    '/api/cutting-batches/:id/reverse',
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
        const batch = await client.query<{
          batch_number: string;
          cutting_date: string;
          cutter_name: string | null;
          status: string;
        }>(
          `SELECT batch_number, cutting_date, cutter_name, status
           FROM cutting_batches WHERE id = $1 FOR UPDATE`,
          [id]
        );
        const row = batch.rows[0];
        if (!row) throw notFound('Cutting batch');
        if (row.status !== 'POSTED') {
          throw conflict('ALREADY_REVERSED', 'Cutting batch sudah dibalik');
        }

        const bundles = await client.query<{
          id: string;
          quantity_total: number;
          quantity_available: number;
        }>(
          `SELECT id, quantity_total, quantity_available
           FROM cut_bundles WHERE cutting_batch_id = $1
           ORDER BY id FOR UPDATE`,
          [id]
        );
        if (
          bundles.rows.some(
            (bundle) => bundle.quantity_total !== bundle.quantity_available
          )
        ) {
          throw conflict(
            'CUTTING_ALREADY_ALLOCATED',
            'Cuttingan sudah dialokasikan ke target dan tidak dapat dibalik'
          );
        }

        const materialLines = await client.query<{
          item_id: string;
          embodied_quantity: string;
          waste_quantity: string;
        }>(
          `SELECT item_id, embodied_quantity, waste_quantity
           FROM cutting_material_lines WHERE cutting_batch_id = $1
           ORDER BY item_id`,
          [id]
        );
        const reversalNumber = await nextDocumentNumber(
          client,
          'CUTTING_REVERSAL',
          'RCUT'
        );
        const reversal = await client.query<{ id: string }>(
          `INSERT INTO cutting_batches (
             batch_number, cutting_date, cutter_name, notes,
             status, reversal_of_id, created_by
           ) VALUES ($1, $2, $3, $4, 'REVERSAL', $5, $6)
           RETURNING id`,
          [
            reversalNumber,
            row.cutting_date,
            row.cutter_name,
            body.reason.trim(),
            id,
            user.id,
          ]
        );
        const reversalId = Number(reversal.rows[0]?.id);

        for (const line of materialLines.rows) {
          const restore =
            Number(line.embodied_quantity) + Number(line.waste_quantity);
          if (restore > 0) {
            await applyStockChange(client, {
              itemId: Number(line.item_id),
              quantityDelta: restore,
              movementType: 'CUTTING_REVERSAL',
              referenceType: 'CUTTING_BATCH',
              referenceId: reversalId,
              note: body.reason,
              userId: user.id,
            });
          }
        }
        await client.query(
          "UPDATE cutting_batches SET status = 'REVERSED' WHERE id = $1",
          [id]
        );
        return { data: { id: reversalId, batchNumber: reversalNumber } };
      });
    }
  );
}

function validateCuttingBody(body: CuttingBody): void {
  const materialIds = body.materials.map((line) => line.itemId);
  if (new Set(materialIds).size !== materialIds.length) {
    throw badRequest(
      'DUPLICATE_MATERIAL',
      'Satu bahan hanya boleh muncul sekali dalam cutting batch'
    );
  }
  for (const line of body.materials) {
    if (!isCuttingBalanceValid(line)) {
      throw badRequest(
        'UNBALANCED_CUTTING',
        `Bahan ${line.itemId} tidak seimbang: keluar harus sama dengan cuttingan + sisa + waste`
      );
    }
  }
}
