/**
 * Shared helpers for POS → admin discount approval requests.
 */

export type DiscountApprovalItemDto = {
  productId: string | null;
  itemType: "inventory" | "direct";
  name: string;
  sku: string;
  quantity: number;
  unitPrice: number;
  retailPrice: number;
  wholesalePrice: number;
  costPrice: number;
  taxRate: number;
  pricingMode: "retail" | "wholesale";
  unitDiscount: number;
  unitDiscountType: "amount" | "percent";
  barcode: string;
  flavour: string;
  offerPercent: number;
  offerName: string;
};

export type DiscountApprovalDto = {
  _id: string;
  branchId: string | null;
  cashierId: string;
  cashierName: string;
  customerId: string | null;
  customerName: string | null;
  items: DiscountApprovalItemDto[];
  pricingMode: "retail" | "wholesale";
  subtotal: number;
  requestedDiscount: number;
  requestedDiscountType: "amount" | "percent";
  approvedDiscount: number | null;
  approvedDiscountType: "amount" | "percent" | null;
  reason: string;
  note: string;
  status: string;
  belowCost: boolean;
  decidedBy: string | null;
  decidedByName: string;
  decidedAt: string | null;
  decisionNote: string;
  expiresAt: string | null;
  usedSaleId: string | null;
  usedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

/**
 * Converts a request document (lean or mongoose) to a plain JSON DTO.
 * Accepts a loose record so both lean objects and populated documents work.
 */
export function serializeDiscountApproval(doc: Record<string, unknown>): DiscountApprovalDto {
  const rawItems = (doc.items ?? []) as Array<Record<string, unknown>>;
  const dateStr = (value: unknown): string | null => {
    if (!value) return null;
    const date = value instanceof Date ? value : new Date(String(value));
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  };
  return {
    _id: String(doc._id),
    branchId: doc.branchId ? String(doc.branchId) : null,
    cashierId: String(doc.cashierId),
    cashierName: String(doc.cashierName ?? ""),
    customerId: doc.customerId ? String(doc.customerId) : null,
    customerName: doc.customerName ? String(doc.customerName) : null,
    items: rawItems.map((item) => ({
      productId: item.productId ? String(item.productId) : null,
      itemType: item.itemType === "direct" ? "direct" : "inventory",
      name: String(item.name ?? ""),
      sku: String(item.sku ?? ""),
      quantity: Number(item.quantity ?? 0),
      unitPrice: Number(item.unitPrice ?? 0),
      retailPrice: Number(item.retailPrice ?? 0),
      wholesalePrice: Number(item.wholesalePrice ?? 0),
      costPrice: Number(item.costPrice ?? 0),
      taxRate: Number(item.taxRate ?? 0),
      pricingMode: item.pricingMode === "wholesale" ? "wholesale" : "retail",
      unitDiscount: Number(item.unitDiscount ?? 0),
      unitDiscountType: item.unitDiscountType === "percent" ? "percent" : "amount",
      barcode: String(item.barcode ?? ""),
      flavour: String(item.flavour ?? ""),
      offerPercent: Number(item.offerPercent ?? 0),
      offerName: String(item.offerName ?? ""),
    })),
    pricingMode: doc.pricingMode === "wholesale" ? "wholesale" : "retail",
    subtotal: Number(doc.subtotal ?? 0),
    requestedDiscount: Number(doc.requestedDiscount ?? 0),
    requestedDiscountType: doc.requestedDiscountType === "percent" ? "percent" : "amount",
    approvedDiscount:
      doc.approvedDiscount === null || doc.approvedDiscount === undefined ? null : Number(doc.approvedDiscount),
    approvedDiscountType:
      doc.approvedDiscountType === "percent" || doc.approvedDiscountType === "amount"
        ? doc.approvedDiscountType
        : null,
    reason: String(doc.reason ?? ""),
    note: String(doc.note ?? ""),
    status: String(doc.status ?? "pending"),
    belowCost: Boolean(doc.belowCost),
    decidedBy: doc.decidedBy ? String(doc.decidedBy) : null,
    decidedByName: String(doc.decidedByName ?? ""),
    decidedAt: dateStr(doc.decidedAt),
    decisionNote: String(doc.decisionNote ?? ""),
    expiresAt: dateStr(doc.expiresAt),
    usedSaleId: doc.usedSaleId ? String(doc.usedSaleId) : null,
    usedAt: dateStr(doc.usedAt),
    createdAt: dateStr(doc.createdAt) ?? new Date().toISOString(),
    updatedAt: dateStr(doc.updatedAt) ?? new Date().toISOString(),
  };
}
