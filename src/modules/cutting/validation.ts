export interface CuttingMaterialBalance {
  issuedQuantity: number;
  embodiedQuantity: number;
  returnedQuantity: number;
  wasteQuantity: number;
}

export function isCuttingBalanceValid(
  line: CuttingMaterialBalance,
  tolerance = 0.000_5
): boolean {
  const allocated =
    line.embodiedQuantity + line.returnedQuantity + line.wasteQuantity;
  return Math.abs(line.issuedQuantity - allocated) <= tolerance;
}
