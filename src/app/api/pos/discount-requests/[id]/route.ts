import { NextRequest, NextResponse } from "next/server";
import { connectDB } from "@/lib/mongodb";
import { DiscountApprovalRequest } from "@/models";
import { requireSessionUser } from "@/lib/session";
import { hasPermission } from "@/lib/authorization";
import { PERMISSIONS } from "@/lib/permissions";
import { badRequest, forbidden, notFound, success } from "@/lib/api";
import { recordAuditLog, requestMeta } from "@/lib/audit";
import { serializeDiscountApproval } from "@/lib/discount-approval";
import { checkLinesBelowCost } from "@/lib/price-floor";
import { z } from "zod";
import mongoose from "mongoose";

const decisionSchema = z.object({
  action: z.enum(["approve", "reject"]),
  discount: z.number().min(0).optional(),
  discountType: z.enum(["amount", "percent"]).optional(),
  note: z.string().max(500).default(""),
});

/**
 * POST /api/pos/discount-requests/[id] — admin/manager approves or rejects a
 * POS discount request. Approval stores the discount the admin allows; the POS
 * picks that decision up and sends the cart back to the till.
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    await connectDB();
    const user = await requireSessionUser();
    if (!(await hasPermission(user, PERMISSIONS.sales.approveDiscount))) {
      return NextResponse.json(forbidden("You cannot approve discount requests"), { status: 403 });
    }

    const { id } = await params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return NextResponse.json(badRequest("Invalid request id"), { status: 400 });
    }
    const parsed = decisionSchema.safeParse(await req.json());
    if (!parsed.success) {
      return NextResponse.json(badRequest(parsed.error.errors[0]?.message ?? "Invalid decision"), { status: 400 });
    }
    const data = parsed.data;

    const request = await DiscountApprovalRequest.findById(id);
    if (!request) {
      return NextResponse.json(notFound("Discount request not found"), { status: 404 });
    }
    if (user.branchId && request.branchId && String(request.branchId) !== user.branchId) {
      return NextResponse.json(forbidden("This request belongs to another shop"), { status: 403 });
    }
    if (request.status !== "pending") {
      return NextResponse.json(badRequest("This request has already been decided"), { status: 400 });
    }
    if (request.expiresAt && request.expiresAt.getTime() < Date.now()) {
      request.status = "expired";
      await request.save();
      return NextResponse.json(badRequest("This request has expired"), { status: 400 });
    }

    if (data.action === "approve") {
      const discount = data.discount ?? request.requestedDiscount;
      const discountType = data.discountType ?? request.requestedDiscountType;
      if (!Number.isFinite(discount) || discount < 0) {
        return NextResponse.json(badRequest("Invalid discount value"), { status: 400 });
      }
      if (discountType === "percent" && discount > 100) {
        return NextResponse.json(badRequest("Discount cannot exceed 100%"), { status: 400 });
      }
      const check = checkLinesBelowCost(
        request.items.map((item) => ({
          quantity: item.quantity,
          unitPrice: item.unitPrice,
          costPrice: item.costPrice,
          unitDiscount: item.unitDiscount,
          unitDiscountType: item.unitDiscountType,
          offerPercent: item.offerPercent,
        })),
        discount,
        discountType
      );
      request.approvedDiscount = discount;
      request.approvedDiscountType = discountType;
      request.belowCost = check.belowCost;
      request.status = "approved";
      // The approved cart must be sold reasonably soon; it can be sent again.
      request.expiresAt = new Date(Date.now() + 4 * 60 * 60 * 1000);
    } else {
      request.status = "rejected";
    }
    request.decidedBy = new mongoose.Types.ObjectId(user.id);
    request.decidedByName = user.name;
    request.decidedAt = new Date();
    request.decisionNote = data.note;
    await request.save();

    await recordAuditLog({
      user,
      action: data.action === "approve" ? "discount_request.approve" : "discount_request.reject",
      entityType: "DiscountApprovalRequest",
      entityId: request._id.toString(),
      newValue: {
        status: request.status,
        requestedDiscount: request.requestedDiscount,
        requestedDiscountType: request.requestedDiscountType,
        approvedDiscount: request.approvedDiscount,
        approvedDiscountType: request.approvedDiscountType,
        belowCost: request.belowCost,
        cashierId: request.cashierId.toString(),
      },
      note: data.note || undefined,
      ...requestMeta(req),
    });

    return NextResponse.json(
      success({ request: serializeDiscountApproval(request.toObject() as unknown as Record<string, unknown>) })
    );
  } catch (error) {
    console.error("POST /api/pos/discount-requests/[id] error:", error);
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}
