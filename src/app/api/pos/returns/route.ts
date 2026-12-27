import { NextRequest, NextResponse } from "next/server";
import { connectDB } from "@/lib/mongodb";
import { requireSessionUser } from "@/lib/session";
import { hasPermission } from "@/lib/authorization";
import { PERMISSIONS } from "@/lib/permissions";
import { badRequest, forbidden, success } from "@/lib/api";
import { z } from "zod";
import { createDirectReturn, ReturnValidationError } from "@/lib/returns-service";
import { recordAuditLog } from "@/lib/audit";

const directReturnSchema = z.object({
  clientTransactionId: z.string().min(8).max(100).optional(),
  items: z
    .array(
      z.object({
        productId: z.string().min(1, "Product is required"),
        quantity: z.number().int().min(1).max(10000),
        unitPrice: z.number().min(0).optional(),
      })
    )
    .min(1, "Select at least one product to return"),
  refundMethod: z.enum(["cash", "card", "transfer"]).default("cash"),
  reason: z.string().min(1, "Return reason is required").max(300),
  note: z.string().max(300).default(""),
});

/** Product-based POS return: restocks automatically and reduces net sales. */
export async function POST(req: NextRequest) {
  try {
    await connectDB();
    const user = await requireSessionUser();
    if (!(await hasPermission(user, PERMISSIONS.sales.refund))) {
      return NextResponse.json(forbidden(), { status: 403 });
    }

    const parsed = directReturnSchema.safeParse(await req.json());
    if (!parsed.success) {
      const fieldErrors: Record<string, string> = {};
      parsed.error.errors.forEach((err) => {
        const path = err.path[0];
        if (typeof path === "string") fieldErrors[path] = err.message;
      });
      return NextResponse.json(badRequest("Validation failed", fieldErrors), { status: 400 });
    }

    const data = parsed.data;
    const result = await createDirectReturn({
      items: data.items,
      userId: user.id,
      branchId: user.branchId,
      refundMethod: data.refundMethod,
      reason: data.reason,
      note: data.note,
      clientTransactionId: data.clientTransactionId ?? null,
    });

    await recordAuditLog({
      user,
      action: "sale_return.direct",
      entityType: "SaleReturn",
      entityId: result.id,
      newValue: {
        returnNumber: result.returnNumber,
        total: result.total,
        refundMethod: data.refundMethod,
        items: data.items,
      },
      note: `Direct POS return: ${data.reason}`,
    });

    return NextResponse.json(success(result, "Return processed"), { status: 201 });
  } catch (error) {
    if (error instanceof ReturnValidationError) {
      return NextResponse.json(
        { success: false, error: { code: error.code, message: error.message } },
        { status: 400 }
      );
    }
    console.error("POST /api/pos/returns error:", error);
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}
