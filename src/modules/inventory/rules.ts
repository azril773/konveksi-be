export type InventoryItemType =
  | 'RAW_MATERIAL'
  | 'TAILOR_GOOD'
  | 'FINISHED_GOOD';

export function canUseStockEntry(itemType: InventoryItemType): boolean {
  return itemType === 'RAW_MATERIAL' || itemType === 'TAILOR_GOOD';
}

export function canUsePositiveAdjustment(
  itemType: InventoryItemType,
  quantityDelta: number
): boolean {
  return itemType !== 'FINISHED_GOOD' || quantityDelta < 0;
}
