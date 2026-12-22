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
import {
  allocateNegativeToWages,
  createLedgerEntry,
  createReversalLedgerEntry,
  getTailorNetBalance,
} from './ledger.js';

interface Dependencies {
  pool: DatabasePool;
}

type CashTransactionType = 'CASH_ADVANCE' | 'WAGE_PAYOUT' | 'MANUAL_DEBT';

export async function registerFinanceRoutes(
  app: FastifyInstance,
  { pool }: Dependencies
): Promise<void> {
  app.get('/api/tailor-finance/:tailorId', async (request) => {
    await requireAuth(pool, request);
    const tailorId = positiveId(
      (request.params as { tailorId: string }).tailorId,
      'tailorId'
    );
    const tailor = await pool.query(
      'SELECT * FROM tailors WHERE id = $1',
      [tailorId]
    );
    if (!tailor.rowCount) throw notFound('Penjahit');
    const ledger = await pool.query(
      `SELECT e.*,
              COALESCE((
                SELECT SUM(a.amount)
                FROM tailor_ledger_allocations a
                WHERE (a.positive_entry_id = e.id
                   OR a.negative_entry_id = e.id)
                  AND a.reversed_at IS NULL
              ), 0) AS allocated_amount
       FROM tailor_ledger_entries e
       WHERE e.tailor_id = $1
       ORDER BY e.created_at DESC, e.id DESC`,
      [tailorId]
    );
    const balance = ledger.rows.reduce(
      (sum, entry) => sum + Number(entry.amount_signed),
      0
    );
    return {
      data: {
        tailor: tailor.rows[0],
        balance,
        payable: Math.max(balance, 0),
        debt: Math.max(-balance, 0),
        entries: ledger.rows,
      },
    };
  });

  app.post(
    '/api/tailor-sales',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['tailorId', 'paymentMethod', 'items'],
          properties: {
            tailorId: { type: 'integer', minimum: 1 },
            paymentMethod: { type: 'string', enum: ['CASH', 'CREDIT'] },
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
        tailorId: number;
        paymentMethod: 'CASH' | 'CREDIT';
        notes?: string;
        items: Array<{ itemId: number; quantity: number; unitPrice: number }>;
      };
      assertUniqueItems(body.items.map((item) => item.itemId));
      const lines = body.items.map((item) => {
        const unitPrice = toMoney(item.unitPrice, 'Harga jual');
        const lineTotal = unitPrice * item.quantity;
        if (!Number.isSafeInteger(lineTotal)) {
          throw badRequest('AMOUNT_TOO_LARGE', 'Total penjualan terlalu besar');
        }
        return { ...item, unitPrice, lineTotal };
      });
      const totalAmount = lines.reduce((sum, line) => sum + line.lineTotal, 0);

      const data = await withTransaction(pool, async (client) => {
        const tailor = await client.query(
          'SELECT 1 FROM tailors WHERE id = $1 AND active = true FOR UPDATE',
          [body.tailorId]
        );
        if (!tailor.rowCount) throw notFound('Penjahit aktif');
        await lockItemsInOrder(
          client,
          lines.map((line) => line.itemId)
        );
        for (const line of lines) {
          await assertItemType(client, line.itemId, 'TAILOR_GOOD');
        }
        const saleNumber = await nextDocumentNumber(
          client,
          'TAILOR_SALE',
          'TSL'
        );
        const sale = await client.query<{ id: string }>(
          `INSERT INTO tailor_sales (
             sale_number, tailor_id, payment_method,
             total_amount, notes, created_by
           ) VALUES ($1, $2, $3, $4, $5, $6)
           RETURNING id`,
          [
            saleNumber,
            body.tailorId,
            body.paymentMethod,
            totalAmount,
            body.notes?.trim() || null,
            user.id,
          ]
        );
        const saleId = Number(sale.rows[0]?.id);
        for (const line of [...lines].sort((a, b) => a.itemId - b.itemId)) {
          await client.query(
            `INSERT INTO tailor_sale_items (
               tailor_sale_id, item_id, quantity, unit_price, line_total
             ) VALUES ($1, $2, $3, $4, $5)`,
            [
              saleId,
              line.itemId,
              line.quantity,
              line.unitPrice,
              line.lineTotal,
            ]
          );
          await applyStockChange(client, {
            itemId: line.itemId,
            quantityDelta: -line.quantity,
            movementType: 'TAILOR_SALE',
            referenceType: 'TAILOR_SALE',
            referenceId: saleId,
            note: body.notes,
            userId: user.id,
          });
        }

        let ledgerEntryId: number | null = null;
        let deductedFromWages = 0;
        if (body.paymentMethod === 'CREDIT' && totalAmount > 0) {
          ledgerEntryId = await createLedgerEntry(client, {
            tailorId: body.tailorId,
            entryType: 'SUPPLY_CREDIT',
            amountSigned: -totalAmount,
            referenceType: 'TAILOR_SALE',
            referenceId: saleId,
            note: `Kredit penjualan ${saleNumber}`,
            userId: user.id,
          });
          deductedFromWages = await allocateNegativeToWages(
            client,
            body.tailorId,
            ledgerEntryId,
            totalAmount
          );
        }
        return {
          id: saleId,
          saleNumber,
          totalAmount,
          ledgerEntryId,
          deductedFromWages,
        };
      });
      return reply.status(201).send({ data });
    }
  );

  app.post(
    '/api/tailor-finance/:tailorId/transactions',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['transactionType', 'amount', 'note'],
          properties: {
            transactionType: {
              type: 'string',
              enum: ['CASH_ADVANCE', 'WAGE_PAYOUT', 'MANUAL_DEBT'],
            },
            amount: { type: 'integer', minimum: 1 },
            paymentMethod: {
              type: ['string', 'null'],
              enum: ['CASH', 'TRANSFER', null],
            },
            note: { type: 'string', minLength: 3, maxLength: 2000 },
          },
        },
      },
    },
    async (request, reply) => {
      const user = await requireAuth(pool, request);
      const tailorId = positiveId(
        (request.params as { tailorId: string }).tailorId,
        'tailorId'
      );
      const body = request.body as {
        transactionType: CashTransactionType;
        amount: number;
        paymentMethod?: 'CASH' | 'TRANSFER' | null;
        note: string;
      };
      const amount = toMoney(body.amount, 'Jumlah transaksi');
      if (body.transactionType === 'WAGE_PAYOUT' && !body.paymentMethod) {
        throw badRequest(
          'PAYMENT_METHOD_REQUIRED',
          'Metode pembayaran wajib untuk pembayaran upah'
        );
      }

      const data = await withTransaction(pool, async (client) => {
        const tailor = await client.query(
          'SELECT 1 FROM tailors WHERE id = $1 FOR UPDATE',
          [tailorId]
        );
        if (!tailor.rowCount) throw notFound('Penjahit');
        if (body.transactionType === 'WAGE_PAYOUT') {
          const balance = await getTailorNetBalance(client, tailorId);
          if (amount > Math.max(balance, 0)) {
            throw conflict(
              'PAYOUT_EXCEEDS_BALANCE',
              'Pembayaran melebihi saldo upah bersih'
            );
          }
        }

        const prefixByType: Record<CashTransactionType, string> = {
          CASH_ADVANCE: 'KAS',
          WAGE_PAYOUT: 'PAY',
          MANUAL_DEBT: 'DEB',
        };
        const transactionNumber = await nextDocumentNumber(
          client,
          body.transactionType,
          prefixByType[body.transactionType]
        );
        const transaction = await client.query<{ id: string }>(
          `INSERT INTO tailor_cash_transactions (
             transaction_number, tailor_id, transaction_type,
             amount, payment_method, note, created_by
           ) VALUES ($1, $2, $3, $4, $5, $6, $7)
           RETURNING id`,
          [
            transactionNumber,
            tailorId,
            body.transactionType,
            amount,
            body.paymentMethod || null,
            body.note.trim(),
            user.id,
          ]
        );
        const transactionId = Number(transaction.rows[0]?.id);
        const ledgerType = body.transactionType;
        const ledgerEntryId = await createLedgerEntry(client, {
          tailorId,
          entryType: ledgerType,
          amountSigned: -amount,
          referenceType: 'TAILOR_CASH_TRANSACTION',
          referenceId: transactionId,
          note: body.note.trim(),
          userId: user.id,
        });
        const allocated = await allocateNegativeToWages(
          client,
          tailorId,
          ledgerEntryId,
          amount
        );
        return {
          id: transactionId,
          transactionNumber,
          ledgerEntryId,
          allocated,
        };
      });
      return reply.status(201).send({ data });
    }
  );

  app.post(
    '/api/tailor-sales/:id/reverse',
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
          tailor_id: string;
          payment_method: 'CASH' | 'CREDIT';
          total_amount: string;
          status: string;
        }>(
          `SELECT sale_number, tailor_id, payment_method,
                  total_amount, status
           FROM tailor_sales WHERE id = $1 FOR UPDATE`,
          [saleId]
        );
        const row = sale.rows[0];
        if (!row) throw notFound('Penjualan perlengkapan');
        if (row.status !== 'POSTED') {
          throw conflict('ALREADY_REVERSED', 'Penjualan sudah dibalik');
        }
        const lines = await client.query<{
          item_id: string;
          quantity: string;
        }>(
          'SELECT item_id, quantity FROM tailor_sale_items WHERE tailor_sale_id = $1 ORDER BY item_id',
          [saleId]
        );
        const reversalNumber = await nextDocumentNumber(
          client,
          'TAILOR_SALE_REVERSAL',
          'RTSL'
        );
        const reversal = await client.query<{ id: string }>(
          `INSERT INTO tailor_sales (
             sale_number, tailor_id, payment_method, total_amount,
             notes, status, reversal_of_id, created_by
           ) VALUES ($1, $2, $3, $4, $5, 'REVERSAL', $6, $7)
           RETURNING id`,
          [
            reversalNumber,
            row.tailor_id,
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
            quantityDelta: Number(line.quantity),
            movementType: 'TAILOR_SALE_REVERSAL',
            referenceType: 'TAILOR_SALE',
            referenceId: reversalId,
            note: body.reason,
            userId: user.id,
          });
        }
        if (row.payment_method === 'CREDIT') {
          const ledger = await client.query<{ id: string }>(
            `SELECT id FROM tailor_ledger_entries
             WHERE reference_type = 'TAILOR_SALE'
               AND reference_id = $1 AND entry_type = 'SUPPLY_CREDIT'`,
            [saleId]
          );
          if (ledger.rows[0]) {
            await createReversalLedgerEntry(
              client,
              Number(ledger.rows[0].id),
              user.id,
              body.reason.trim()
            );
          }
        }
        await client.query(
          "UPDATE tailor_sales SET status = 'REVERSED' WHERE id = $1",
          [saleId]
        );
        return { data: { id: reversalId, saleNumber: reversalNumber } };
      });
    }
  );

  app.post(
    '/api/tailor-finance/transactions/:id/reverse',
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
      const transactionId = positiveId((request.params as { id: string }).id);
      const body = request.body as { reason: string };
      return withTransaction(pool, async (client) => {
        const transaction = await client.query<{
          transaction_number: string;
          tailor_id: string;
          transaction_type: CashTransactionType;
          amount: string;
          payment_method: 'CASH' | 'TRANSFER' | null;
          status: string;
        }>(
          `SELECT transaction_number, tailor_id, transaction_type,
                  amount, payment_method, status
           FROM tailor_cash_transactions WHERE id = $1 FOR UPDATE`,
          [transactionId]
        );
        const row = transaction.rows[0];
        if (!row) throw notFound('Transaksi penjahit');
        if (row.status !== 'POSTED') {
          throw conflict('ALREADY_REVERSED', 'Transaksi sudah dibalik');
        }
        const reversalNumber = await nextDocumentNumber(
          client,
          'TAILOR_CASH_REVERSAL',
          'RTX'
        );
        const reversal = await client.query<{ id: string }>(
          `INSERT INTO tailor_cash_transactions (
             transaction_number, tailor_id, transaction_type,
             amount, payment_method, note, status, reversal_of_id, created_by
           ) VALUES ($1, $2, $3, $4, $5, $6, 'REVERSAL', $7, $8)
           RETURNING id`,
          [
            reversalNumber,
            row.tailor_id,
            row.transaction_type,
            row.amount,
            row.payment_method,
            body.reason.trim(),
            transactionId,
            user.id,
          ]
        );
        const originalLedger = await client.query<{ id: string }>(
          `SELECT id FROM tailor_ledger_entries
           WHERE reference_type = 'TAILOR_CASH_TRANSACTION'
             AND reference_id = $1`,
          [transactionId]
        );
        if (!originalLedger.rows[0]) throw notFound('Ledger transaksi');
        await createReversalLedgerEntry(
          client,
          Number(originalLedger.rows[0].id),
          user.id,
          body.reason.trim()
        );
        await client.query(
          "UPDATE tailor_cash_transactions SET status = 'REVERSED' WHERE id = $1",
          [transactionId]
        );
        return {
          data: {
            id: Number(reversal.rows[0]?.id),
            transactionNumber: reversalNumber,
          },
        };
      });
    }
  );
}

function assertUniqueItems(itemIds: number[]): void {
  if (new Set(itemIds).size !== itemIds.length) {
    throw badRequest(
      'DUPLICATE_ITEM',
      'Satu barang hanya boleh muncul sekali dalam transaksi'
    );
  }
}
