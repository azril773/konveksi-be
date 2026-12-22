import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isCuttingBalanceValid } from '../src/modules/cutting/validation.js';

describe('isCuttingBalanceValid', () => {
  it('menerima bahan keluar yang seimbang', () => {
    assert.equal(
      isCuttingBalanceValid({
        issuedQuantity: 25,
        embodiedQuantity: 20,
        returnedQuantity: 3,
        wasteQuantity: 2,
      }),
      true
    );
  });

  it('menolak bahan keluar yang tidak seimbang', () => {
    assert.equal(
      isCuttingBalanceValid({
        issuedQuantity: 25,
        embodiedQuantity: 20,
        returnedQuantity: 3,
        wasteQuantity: 1,
      }),
      false
    );
  });
});
