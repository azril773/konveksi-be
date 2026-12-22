import type { PoolClient } from 'pg';
import { conflict, notFound } from '../../lib/errors.js';
import { planFifoAllocations, type OutstandingEntry } from './allocation.js';

export type LedgerEntryType =
  | 'WAGE'
  | 'SUPPLY_CREDIT'
  | 'CASH_ADVANCE'
  | 'WAGE_PAYOUT'
  | 'MANUAL_DEBT'
  | 'REVERSAL';

interface CreateLedgerEntryInput {
  tailorId: number;
  entryType: LedgerEntryType;
  amountSigned: number;
  referenceType: string;
  referenceId: number;
  note?: string;
  userId: number;
  reversalOfId?: number;
}

export async function createLedgerEntry(
  client: PoolClient,
  input: CreateLedgerEntryInput
): Promise<number> {
  const result = await client.query<{ id: string }>(
    `INSERT INTO tailor_ledger_entries (
       tailor_id, entry_type, amount_signed, reference_type,
       reference_id, note, reversal_of_id, created_by
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING id`,
    [
      input.tailorId,
      input.entryType,
      input.amountSigned,
      input.referenceType,
      input.referenceId,
      input.note || null,
      input.reversalOfId || null,
      input.userId,
    ]
  );
  return Number(result.rows[0]?.id);
}

async function outstandingNegativeEntries(
  client: PoolClient,
  tailorId: number,
  restrictToId?: number
): Promise<OutstandingEntry[]> {
  const result = await client.query<{
    id: string;
    amount_signed: string;
    allocated: string;
  }>(
    `SELECT e.id, e.amount_signed,
            COALESCE((
              SELECT SUM(a.amount)
              FROM tailor_ledger_allocations a
              WHERE a.negative_entry_id = e.id
                AND a.reversed_at IS NULL
            ), 0) AS allocated
     FROM tailor_ledger_entries e
     WHERE e.tailor_id = $1
       AND e.amount_signed < 0
       AND e.entry_type <> 'REVERSAL'
       AND NOT EXISTS (
         SELECT 1 FROM tailor_ledger_entries reversal
         WHERE reversal.reversal_of_id = e.id
       )
       AND ($2::bigint IS NULL OR e.id = $2)
     ORDER BY e.created_at, e.id
     FOR UPDATE OF e`,
    [tailorId, restrictToId || null]
  );

  return result.rows
    .map((row) => ({
      id: Number(row.id),
      remaining: Math.abs(Number(row.amount_signed)) - Number(row.allocated),
    }))
    .filter((row) => row.remaining > 0);
}

async function outstandingPositiveEntries(
  client: PoolClient,
  tailorId: number,
  restrictToId?: number
): Promise<OutstandingEntry[]> {
  const result = await client.query<{
    id: string;
    amount_signed: string;
    allocated: string;
  }>(
    `SELECT e.id, e.amount_signed,
            COALESCE((
              SELECT SUM(a.amount)
              FROM tailor_ledger_allocations a
              WHERE a.positive_entry_id = e.id
                AND a.reversed_at IS NULL
            ), 0) AS allocated
     FROM tailor_ledger_entries e
     WHERE e.tailor_id = $1
       AND e.amount_signed > 0
       AND e.entry_type <> 'REVERSAL'
       AND NOT EXISTS (
         SELECT 1 FROM tailor_ledger_entries reversal
         WHERE reversal.reversal_of_id = e.id
       )
       AND ($2::bigint IS NULL OR e.id = $2)
     ORDER BY e.created_at, e.id
     FOR UPDATE OF e`,
    [tailorId, restrictToId || null]
  );

  return result.rows
    .map((row) => ({
      id: Number(row.id),
      remaining: Number(row.amount_signed) - Number(row.allocated),
    }))
    .filter((row) => row.remaining > 0);
}

async function insertAllocations(
  client: PoolClient,
  positiveEntryId: number,
  negativeEntryId: number,
  amount: number
): Promise<void> {
  await client.query(
    `INSERT INTO tailor_ledger_allocations (
       positive_entry_id, negative_entry_id, amount
     )
     VALUES ($1, $2, $3)`,
    [positiveEntryId, negativeEntryId, amount]
  );
}

export async function allocatePositiveToDebts(
  client: PoolClient,
  tailorId: number,
  positiveEntryId: number,
  amount: number,
  restrictNegativeId?: number
): Promise<number> {
  const debts = await outstandingNegativeEntries(client, tailorId, restrictNegativeId);
  const plan = planFifoAllocations(debts, amount);
  for (const allocation of plan) {
    await insertAllocations(
      client,
      positiveEntryId,
      allocation.entryId,
      allocation.amount
    );
  }
  return plan.reduce((sum, allocation) => sum + allocation.amount, 0);
}

export async function allocateNegativeToWages(
  client: PoolClient,
  tailorId: number,
  negativeEntryId: number,
  amount: number,
  restrictPositiveId?: number
): Promise<number> {
  const wages = await outstandingPositiveEntries(client, tailorId, restrictPositiveId);
  const plan = planFifoAllocations(wages, amount);
  for (const allocation of plan) {
    await insertAllocations(
      client,
      allocation.entryId,
      negativeEntryId,
      allocation.amount
    );
  }
  return plan.reduce((sum, allocation) => sum + allocation.amount, 0);
}

export async function getTailorNetBalance(
  client: PoolClient,
  tailorId: number
): Promise<number> {
  const result = await client.query<{ balance: string }>(
    `SELECT COALESCE(SUM(amount_signed), 0) AS balance
     FROM tailor_ledger_entries
     WHERE tailor_id = $1`,
    [tailorId]
  );
  return Number(result.rows[0]?.balance || 0);
}

export async function createReversalLedgerEntry(
  client: PoolClient,
  originalEntryId: number,
  userId: number,
  note: string
): Promise<number> {
  const original = await client.query<{
    id: string;
    tailor_id: string;
    amount_signed: string;
  }>(
    `SELECT id, tailor_id, amount_signed
     FROM tailor_ledger_entries
     WHERE id = $1
     FOR UPDATE`,
    [originalEntryId]
  );
  const row = original.rows[0];
  if (!row) throw notFound('Ledger');

  const existing = await client.query(
    'SELECT 1 FROM tailor_ledger_entries WHERE reversal_of_id = $1',
    [originalEntryId]
  );
  if (existing.rowCount) {
    throw conflict('ALREADY_REVERSED', 'Transaksi ledger sudah dibalik');
  }

  const tailorId = Number(row.tailor_id);
  const originalAmount = Number(row.amount_signed);
  const reversalAmount = -originalAmount;
  const reversalId = await createLedgerEntry(client, {
    tailorId,
    entryType: 'REVERSAL',
    amountSigned: reversalAmount,
    referenceType: 'LEDGER_REVERSAL',
    referenceId: originalEntryId,
    note,
    userId,
    reversalOfId: originalEntryId,
  });

  await client.query(
    `UPDATE tailor_ledger_allocations
     SET reversed_at = now(), reversed_by_entry_id = $2
     WHERE reversed_at IS NULL
       AND (positive_entry_id = $1 OR negative_entry_id = $1)`,
    [originalEntryId, reversalId]
  );

  return reversalId;
}
