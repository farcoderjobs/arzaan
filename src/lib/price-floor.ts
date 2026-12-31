/**
 * Below-cost (price floor) rules shared by the POS screen and the sales service.
 *
 * Pure functions only: the server uses the same math to reject a completed sale
 * below cost, while the POS uses it to colour the price and show a warning as
 * soon as a discount pushes a line below its purchase/cost price.
 */

export const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;

export type PriceLine = {
  quantity: number;
  /** Unit price before line discount and offer (retail or wholesale). */
  unitPrice: number;
  /** Purchase/income rate of the product (0 = unknown, never flagged). */
  costPrice?: number;
  /** Manual line discount input (amount or percent of the line). */
  unitDiscount?: number;
  unitDiscountType?: "amount" | "percent";
  /** Automatic catalog offer percent applied to the line. */
  offerPercent?: number;
};

export type LinePriceCheck = {
  /** Price actually charged per unit after line discount, offer and sale discount. */
  netUnitPrice: number;
  costPrice: number;
  /** Loss per unit when below cost (0 otherwise). */
  lossPerUnit: number;
  belowCost: boolean;
};

/** Discount amount applied to one line (manual + catalog offer, never more than the line). */
export function lineDiscountAmount(line: PriceLine): number {
  const gross = line.unitPrice * line.quantity;
  const type = line.unitDiscountType ?? "amount";
  const manual =
    type === "percent"
      ? (gross * Math.min(Math.max(0, line.unitDiscount ?? 0), 100)) / 100
      : Math.min(Math.max(0, line.unitDiscount ?? 0), gross);
  const offer = (gross * Math.min(Math.max(0, line.offerPercent ?? 0), 100)) / 100;
  return round2(Math.min(gross, manual + offer));
}

/** True when a product has a known cost and the net unit price is under it. */
export function isBelowCost(netUnitPrice: number, costPrice: number | undefined): boolean {
  const cost = Number(costPrice ?? 0);
  if (!Number.isFinite(cost) || cost <= 0) return false;
  return round2(netUnitPrice) < round2(cost) - 0.005;
}

/**
 * Checks every line against its cost price. The sale-level discount is shared
 * across the lines pro-rata by their net value, exactly as the server allocates
 * it, so the shown and the enforced verdict are identical.
 */
export function checkLinesBelowCost(
  lines: PriceLine[],
  saleDiscount = 0,
  saleDiscountType: "amount" | "percent" = "amount"
): { belowCost: boolean; lines: LinePriceCheck[]; lossTotal: number } {
  const lineDiscounts = lines.map((line) => lineDiscountAmount(line));
  const subtotal = lines.reduce((sum, line) => sum + line.unitPrice * line.quantity, 0);
  const lineDiscountTotal = lineDiscounts.reduce((sum, value) => sum + value, 0);
  const effectiveBase = round2(subtotal - lineDiscountTotal);
  const saleDiscountAmount =
    saleDiscountType === "percent"
      ? round2((effectiveBase * Math.min(Math.max(0, saleDiscount), 100)) / 100)
      : round2(Math.min(Math.max(0, saleDiscount), effectiveBase));
  const netBase = lines.reduce((sum, line, i) => sum + (line.unitPrice * line.quantity - lineDiscounts[i]), 0);

  const checks: LinePriceCheck[] = lines.map((line, i) => {
    const lineNet = line.unitPrice * line.quantity - lineDiscounts[i];
    const share = netBase > 0 ? round2(saleDiscountAmount * (lineNet / netBase)) : 0;
    const netUnitPrice = line.quantity > 0 ? round2((lineNet - share) / line.quantity) : 0;
    const costPrice = Number(line.costPrice ?? 0);
    const below = isBelowCost(netUnitPrice, costPrice);
    return {
      netUnitPrice,
      costPrice,
      lossPerUnit: below ? round2(costPrice - netUnitPrice) : 0,
      belowCost: below,
    };
  });

  const lossTotal = checks
    .reduce((sum, check, i) => sum + check.lossPerUnit * Math.max(0, lines[i]?.quantity ?? 0), 0);

  return {
    belowCost: checks.some((check) => check.belowCost),
    lines: checks,
    lossTotal: round2(lossTotal),
  };
}
