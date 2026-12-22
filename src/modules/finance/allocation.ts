export interface OutstandingEntry {
  id: number;
  remaining: number;
}

export interface PlannedAllocation {
  entryId: number;
  amount: number;
}

export function planFifoAllocations(
  entries: OutstandingEntry[],
  availableAmount: number
): PlannedAllocation[] {
  let remaining = availableAmount;
  const result: PlannedAllocation[] = [];

  for (const entry of entries) {
    if (remaining <= 0) break;
    if (entry.remaining <= 0) continue;
    const amount = Math.min(entry.remaining, remaining);
    result.push({ entryId: entry.id, amount });
    remaining -= amount;
  }

  return result;
}
