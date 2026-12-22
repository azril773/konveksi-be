import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  canUsePositiveAdjustment,
  canUseStockEntry,
} from '../src/modules/inventory/rules.js';

describe('aturan penambahan stok', () => {
  it('mengizinkan stok masuk bahan dan perlengkapan penjahit', () => {
    assert.equal(canUseStockEntry('RAW_MATERIAL'), true);
    assert.equal(canUseStockEntry('TAILOR_GOOD'), true);
  });

  it('menolak barang jadi pada stok masuk', () => {
    assert.equal(canUseStockEntry('FINISHED_GOOD'), false);
  });

  it('hanya mengizinkan penyesuaian negatif untuk barang jadi', () => {
    assert.equal(canUsePositiveAdjustment('FINISHED_GOOD', 2), false);
    assert.equal(canUsePositiveAdjustment('FINISHED_GOOD', -2), true);
    assert.equal(canUsePositiveAdjustment('RAW_MATERIAL', 2), true);
  });
});
