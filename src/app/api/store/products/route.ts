import { NextResponse } from "next/server";
import { connectDB } from "@/lib/mongodb";
import { getStorefrontCatalog } from "@/lib/store-catalog";
import { getLicenseState } from "@/lib/license";

/**
 * GET /api/store/products  (PUBLIC — the ecommerce storefront)
 * Shows active POS catalog products that have "Add to online" checked.
 */
export async function GET() {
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
    const { products, categories } = await getStorefrontCatalog();
    return NextResponse.json({
      products,
      categories,
      total: products.length,
    });
  } catch (error) {
    console.error("GET /api/store/products error:", error);
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}
