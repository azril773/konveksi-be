import type { PoolClient } from 'pg';
import { conflict, notFound } from '../../lib/errors.js';
import { numeric } from '../../lib/numbers.js';
import {
  canUsePositiveAdjustment,
  canUseStockEntry,
  type InventoryItemType,
} from './rules.js';

export interface StockChange {
  itemId: number;
  quantityDelta: number;
  movementType: string;
  referenceType: string;
  referenceId: number;
  note?: string;
  userId: number;
  reversalOfId?: number;
}

export async function applyStockChange(
  client: PoolClient,
  change: StockChange
): Promise<number> {
  const item = await client.query<{
    id: string;
    active: boolean;
    quantity: string;
  }>(
    `SELECT i.id, i.active, b.quantity
     FROM inventory_items i
     JOIN inventory_balances b ON b.item_id = i.id
     WHERE i.id = $1
     FOR UPDATE OF b`,
    [change.itemId]
  );

  const row = item.rows[0];
  if (!row) throw notFound('Barang');
  if (!row.active) throw conflict('ITEM_INACTIVE', 'Barang sudah tidak aktif');

  const next = numeric(row.quantity) + change.quantityDelta;
  if (next < -0.000_001) {
    throw conflict(
      'INSUFFICIENT_STOCK',
      `Stok barang ${change.itemId} tidak mencukupi`
    );
  }

  await client.query(
    `UPDATE inventory_balances
     SET quantity = $2, updated_at = now()
     WHERE item_id = $1`,
    [change.itemId, next.toFixed(3)]
  );

  const movement = await client.query<{ id: string }>(
    `INSERT INTO stock_movements (
       item_id, quantity_delta, movement_type, reference_type,
       reference_id, note, reversal_of_id, created_by
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING id`,
    [
      change.itemId,
      change.quantityDelta.toFixed(3),
      change.movementType,
      change.referenceType,
      change.referenceId,
      change.note || null,
      change.reversalOfId || null,
      change.userId,
    ]
  );

  return Number(movement.rows[0]?.id);
}

export async function assertItemType(
  client: PoolClient,
  itemId: number,
  expectedType: 'RAW_MATERIAL' | 'TAILOR_GOOD' | 'FINISHED_GOOD'
): Promise<void> {
  const result = await client.query<{ item_type: string }>(
    'SELECT item_type FROM inventory_items WHERE id = $1 AND active = true',
    [itemId]
  );
  const item = result.rows[0];
  if (!item) throw notFound('Barang');
  if (item.item_type !== expectedType) {
    throw conflict(
      'INVALID_ITEM_TYPE',
      `Barang ${itemId} bukan tipe ${expectedType}`
    );
  }
}

export async function assertStockEntryAllowed(
  client: PoolClient,
  itemId: number
): Promise<void> {
  const itemType = await getActiveItemType(client, itemId);
  if (!canUseStockEntry(itemType)) throwFinishedGoodIncreaseError();
}

export async function assertAdjustmentAllowed(
  client: PoolClient,
  itemId: number,
  quantityDelta: number
): Promise<void> {
  const itemType = await getActiveItemType(client, itemId);
  if (!canUsePositiveAdjustment(itemType, quantityDelta)) {
    throwFinishedGoodIncreaseError();
  }
}

export async function lockItemsInOrder(
  client: PoolClient,
  itemIds: number[]
): Promise<void> {
  const ids = [...new Set(itemIds)].sort((a, b) => a - b);
  if (ids.length === 0) return;
  await client.query(
    `SELECT item_id
     FROM inventory_balances
     WHERE item_id = ANY($1::bigint[])
     ORDER BY item_id
     FOR UPDATE`,
    [ids]
  );
}

async function getActiveItemType(
  client: PoolClient,
  itemId: number
): Promise<InventoryItemType> {
  const result = await client.query<{
    item_type: InventoryItemType;
    active: boolean;
  }>(
    'SELECT item_type, active FROM inventory_items WHERE id = $1',
    [itemId]
  );
  const item = result.rows[0];
  if (!item) throw notFound('Barang');
  if (!item.active) throw conflict('ITEM_INACTIVE', 'Barang sudah tidak aktif');
  return item.item_type;
}

function throwFinishedGoodIncreaseError(): never {
  throw conflict(
    'FINISHED_GOOD_INCREASE_REQUIRES_RECEIPT',
    'Stok barang jadi hanya dapat bertambah melalui penerimaan dari penjahit'
  );
}
