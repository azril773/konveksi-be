import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { planFifoAllocations } from '../src/modules/finance/allocation.js';

describe('planFifoAllocations', () => {
  it('mengalokasikan saldo ke utang tertua terlebih dahulu', () => {
    assert.deepEqual(
      planFifoAllocations(
        [
          { id: 10, remaining: 40_000 },
          { id: 11, remaining: 75_000 },
        ],
        100_000
      ),
      [
        { entryId: 10, amount: 40_000 },
        { entryId: 11, amount: 60_000 },
      ]
    );
  });

  it('melewati entry yang sudah lunas', () => {
    assert.deepEqual(
      planFifoAllocations(
        [
          { id: 1, remaining: 0 },
          { id: 2, remaining: 25_000 },
        ],
        50_000
      ),
      [{ entryId: 2, amount: 25_000 }]
    );
  });
});
