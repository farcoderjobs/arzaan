import { NextRequest, NextResponse } from "next/server";
import mongoose from "mongoose";
import { z } from "zod";
import { connectDB } from "@/lib/mongodb";
import { StoreOrder, Product } from "@/models";
import { badRequest } from "@/lib/api";
import { round2 } from "@/lib/commerce";
import { getLicenseState } from "@/lib/license";
import { getStockForProducts } from "@/lib/sales-service";
import { getReservedOnlineQuantities } from "@/lib/store-catalog";

/**
 * POST /api/store/orders  (PUBLIC — storefront checkout)
 *
 * Prices are recomputed server-side from the same Product rows the POS uses.
 * Units in open online orders are reserved, so the storefront stock is
 * inventory stock minus reserved units.
 */

const checkoutSchema = z.object({
  customerName: z.string().trim().min(2, "Name is required").max(120),
  phone: z
    .string()
    .trim()
    .min(6, "A valid phone number is required")
    .max(30)
    .regex(/^[0-9+\-() ]{6,30}$/, "Enter a valid phone number"),
  email: z.string().trim().email("Invalid email").max(160).optional().or(z.literal("")),
  address: z.string().trim().max(400).optional().or(z.literal("")),
  note: z.string().trim().max(400).optional().or(z.literal("")),
  items: z
    .array(
      z.object({
        productId: z.string().min(1),
        quantity: z.number().int().min(1, "Quantity must be at least 1").max(999),
      })
    )
    .min(1, "Your cart is empty")
    .max(50),
});

export async function POST(req: NextRequest) {
  const license = await getLicenseState();
  if (license.blocked) {
    return NextResponse.json(
      {
        success: false,
        error: { code: "LICENSE_EXPIRED", message: "This shop's subscription has expired." },
      },
      { status: 403 }
    );
  }

  try {
    await connectDB();

    const parsed = checkoutSchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) {
      const fieldErrors: Record<string, string> = {};
      for (const err of parsed.error.errors) {
        const path = err.path.join(".");
        fieldErrors[path] = err.message;
      }
      const first = parsed.error.errors[0];
      return NextResponse.json(badRequest(first?.message ?? "Validation failed", fieldErrors), {
        status: 400,
      });
    }

    const body = parsed.data;

    const qtyByProduct = new Map<string, number>();
    for (const item of body.items) {
      if (!mongoose.Types.ObjectId.isValid(item.productId)) {
        return NextResponse.json(badRequest("One of the products in your cart is invalid"), {
          status: 400,
        });
      }
      qtyByProduct.set(item.productId, (qtyByProduct.get(item.productId) ?? 0) + item.quantity);
    }

    const ids = Array.from(qtyByProduct.keys());
    const products = await Product.find({
      _id: { $in: ids.map((id) => new mongoose.Types.ObjectId(id)) },
      status: "active",
      addToOnline: true,
    });
    const productMap = new Map(products.map((p) => [p._id.toString(), p]));

    const [stockMap, reservedMap] = await Promise.all([
      getStockForProducts(ids, null),
      getReservedOnlineQuantities(ids),
    ]);

    const lineItems: Array<{
      productId: mongoose.Types.ObjectId;
      name: string;
      price: number;
      quantity: number;
    }> = [];
    let subtotal = 0;

    for (const [productId, quantity] of qtyByProduct.entries()) {
      const product = productMap.get(productId);
      if (!product) {
        return NextResponse.json(badRequest("One of the products in your cart is no longer available"), {
          status: 400,
        });
      }
      const available = Math.max(0, (stockMap.get(productId) ?? 0) - (reservedMap.get(productId) ?? 0));
      if (available < quantity) {
        return NextResponse.json(
          badRequest(
            available === 0
              ? `"${product.name}" is sold out`
              : `Only ${available} left of "${product.name}"`
          ),
          { status: 400 }
        );
      }
      const price = product.sellingPrice ?? 0;
      subtotal = round2(subtotal + round2(price * quantity));
      lineItems.push({
        productId: product._id,
        name: product.name,
        price,
        quantity,
      });
    }

    const now = new Date();
    const day = now.toISOString().slice(0, 10).replace(/-/g, "");
    const suffix = Math.floor(1000 + Math.random() * 9000);
    const orderNumber = `WEB-${day}-${suffix}`;

    const session = await mongoose.startSession();
    let order: { id: string; orderNumber: string; total: number };
    try {
      await session.withTransaction(async () => {
        // Serialize concurrent orders on the same products.
        await Product.updateMany(
          { _id: { $in: lineItems.map((i) => i.productId) } },
          { $inc: { stockVersion: 1 } },
          { session }
        );

        const docs = await StoreOrder.create(
          [
            {
              orderNumber,
              customerName: body.customerName,
              phone: body.phone,
              email: body.email ?? "",
              address: body.address ?? "",
              note: body.note ?? "",
              items: lineItems,
              subtotal,
              total: subtotal,
              status: "pending",
            },
          ],
          { session }
        );
        order = {
          id: docs[0]._id.toString(),
          orderNumber: docs[0].orderNumber,
          total: docs[0].total,
        };
      });
    } finally {
      await session.endSession();
    }

    return NextResponse.json(
      {
        success: true,
        data: order!,
        message: "Order placed! We will call you shortly to confirm delivery.",
      },
      { status: 201 }
    );
  } catch (error) {
    console.error("POST /api/store/orders error:", error);
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}
