import { NextRequest, NextResponse } from "next/server";
import { connectDB } from "@/lib/mongodb";
import { DiscountApprovalRequest } from "@/models";
import { requireSessionUser } from "@/lib/session";
import { hasPermission } from "@/lib/authorization";
import { PERMISSIONS } from "@/lib/permissions";
import { badRequest, forbidden, success } from "@/lib/api";
import { recordAuditLog, requestMeta } from "@/lib/audit";
import { checkLinesBelowCost, round2 } from "@/lib/price-floor";
import { serializeDiscountApproval } from "@/lib/discount-approval";
import { z } from "zod";
import mongoose from "mongoose";

/**
 * POS → admin discount approval requests.
 *
 * POST creates a request from a POS cart and freezes the cart in it.
 * GET (mine) lets the POS poll the decision; GET (scope=pending) feeds the
 * admin notification and approval page.
 */

const itemSchema = z.object({
  productId: z.string().nullable().optional().default(null),
  itemType: z.enum(["inventory", "direct"]).default("inventory"),
  name: z.string().trim().min(1).max(200),
  sku: z.string().max(80).default(""),
  quantity: z.number().int().min(1).max(10000),
  unitPrice: z.number().min(0),
  retailPrice: z.number().min(0).default(0),
  wholesalePrice: z.number().min(0).default(0),
  costPrice: z.number().min(0).default(0),
  taxRate: z.number().min(0).max(100).default(0),
  pricingMode: z.enum(["retail", "wholesale"]).default("retail"),
  unitDiscount: z.number().min(0).default(0),
  unitDiscountType: z.enum(["amount", "percent"]).default("amount"),
  barcode: z.string().max(80).default(""),
  flavour: z.string().max(80).default(""),
  offerPercent: z.number().min(0).max(100).default(0),
  offerName: z.string().max(120).default(""),
});

const createSchema = z.object({
  customerId: z.string().nullable().optional().default(null),
  customerName: z.string().max(200).nullable().optional().default(null),
  pricingMode: z.enum(["retail", "wholesale"]).default("retail"),
  note: z.string().max(500).default(""),
  reason: z.string().trim().max(300).default(""),
  discount: z.number().min(0).default(0),
  discountType: z.enum(["amount", "percent"]).default("amount"),
  items: z.array(itemSchema).min(1, "Cart is empty"),
});

export async function POST(req: NextRequest) {
  try {
    await connectDB();
    const user = await requireSessionUser();
    if (!(await hasPermission(user, PERMISSIONS.sales.create))) {
      return NextResponse.json(forbidden(), { status: 403 });
    }

    const parsed = createSchema.safeParse(await req.json());
    if (!parsed.success) {
      const first = parsed.error.errors[0];
      return NextResponse.json(badRequest(first?.message ?? "Invalid discount request"), { status: 400 });
    }
    const data = parsed.data;
    if (data.discountType === "percent" && data.discount > 100) {
      return NextResponse.json(badRequest("Discount cannot exceed 100%"), { status: 400 });
    }

    const subtotal = round2(
      data.items.reduce((sum, item) => sum + item.unitPrice * item.quantity, 0)
    );
    const check = checkLinesBelowCost(
      data.items.map((item) => ({
        quantity: item.quantity,
        unitPrice: item.unitPrice,
        costPrice: item.costPrice,
        unitDiscount: item.unitDiscount,
        unitDiscountType: item.unitDiscountType,
        offerPercent: item.offerPercent,
      })),
      data.discount,
      data.discountType
    );

    const now = new Date();
    const expiresAt = new Date(now.getTime() + 24 * 60 * 60 * 1000);
    const created = await DiscountApprovalRequest.create({
      branchId: user.branchId ?? null,
      cashierId: user.id,
      cashierName: user.name,
      customerId: data.customerId,
      customerName: data.customerName,
      items: data.items,
      pricingMode: data.pricingMode,
      subtotal,
      requestedDiscount: data.discount,
      requestedDiscountType: data.discountType,
      approvedDiscount: null,
      approvedDiscountType: null,
      reason: data.reason,
      note: data.note,
      status: "pending",
      belowCost: check.belowCost,
      expiresAt,
    });

    await recordAuditLog({
      user,
      action: "discount_request.create",
      entityType: "DiscountApprovalRequest",
      entityId: created._id.toString(),
      newValue: {
        requestedDiscount: data.discount,
        requestedDiscountType: data.discountType,
        subtotal,
        belowCost: check.belowCost,
        items: data.items.length,
      },
      note: `Discount approval requested on a ${subtotal} cart`,
      ...requestMeta(req),
    });

    return NextResponse.json(
      success({ request: serializeDiscountApproval(created.toObject() as unknown as Record<string, unknown>) }),
      { status: 201 }
    );
  } catch (error) {
    console.error("POST /api/pos/discount-requests error:", error);
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}

export async function GET(req: NextRequest) {
  try {
    await connectDB();
    const user = await requireSessionUser();

    const { searchParams } = new URL(req.url);
    const scope = searchParams.get("scope") ?? "mine";

    if (scope === "pending") {
      if (!(await hasPermission(user, PERMISSIONS.sales.approveDiscount))) {
        return NextResponse.json(forbidden(), { status: 403 });
      }
      const query: Record<string, unknown> = { status: "pending" };
      if (user.branchId) {
        query.branchId = new mongoose.Types.ObjectId(user.branchId);
      }
      const pending = await DiscountApprovalRequest.find(query).sort({ createdAt: -1 }).limit(100).lean();
      const recent = await DiscountApprovalRequest.find({
        ...(user.branchId ? { branchId: new mongoose.Types.ObjectId(user.branchId) } : {}),
        status: { $in: ["approved", "rejected", "used"] },
      })
        .sort({ decidedAt: -1 })
        .limit(20)
        .lean();
      return NextResponse.json({
        requests: pending.map((r) => serializeDiscountApproval(r as unknown as Record<string, unknown>)),
        recent: recent.map((r) => serializeDiscountApproval(r as unknown as Record<string, unknown>)),
        pendingCount: pending.length,
      });
    }

    // The cashier's own latest requests (POS polls this for the decision).
    if (!(await hasPermission(user, PERMISSIONS.sales.create))) {
      return NextResponse.json(forbidden(), { status: 403 });
    }
    const mine = await DiscountApprovalRequest.find({ cashierId: new mongoose.Types.ObjectId(user.id) })
      .sort({ updatedAt: -1 })
      .limit(10)
      .lean();
    return NextResponse.json({
      requests: mine.map((r) => serializeDiscountApproval(r as unknown as Record<string, unknown>)),
    });
  } catch (error) {
    console.error("GET /api/pos/discount-requests error:", error);
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}
