import { NextRequest, NextResponse } from "next/server";
import { connectDB } from "@/lib/mongodb";
import { Customer } from "@/models";
import { requireSessionUser } from "@/lib/session";
import { hasAnyPermission } from "@/lib/authorization";
import { PERMISSIONS } from "@/lib/permissions";
import { getCustomerBalance } from "@/lib/customer-ledger";
import { getCustomerBonusBalance } from "@/lib/bonus";
import { getStoreSettings } from "@/lib/settings";
import { badRequest, success } from "@/lib/api";

/** Quick customer search (GET) and quick add (POST) for the POS customer picker. */
export async function GET(req: NextRequest) {
  try {
    await connectDB();
    const user = await requireSessionUser();
    if (
      !(await hasAnyPermission(user, [
        PERMISSIONS.customers.view,
        PERMISSIONS.sales.create,
      ]))
    ) {
      return NextResponse.json({ success: false, error: { code: "FORBIDDEN", message: "Forbidden" } }, { status: 403 });
    }

    const { searchParams } = new URL(req.url);
    const search = searchParams.get("search")?.trim() ?? "";
    const limit = Math.min(20, Math.max(1, Number(searchParams.get("limit") ?? 10)));
    const settings = await getStoreSettings(user.branchId);

    const query: Record<string, unknown> = { status: "active" };
    if (search) {
      const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      query.$or = [
        { name: { $regex: escaped, $options: "i" } },
        { phone: { $regex: escaped, $options: "i" } },
      ];
    }

    const customers = await Customer.find(query)
      .sort({ name: 1 })
      .limit(limit)
      .select("name phone wholesaleEligible")
      .lean();

    const results = await Promise.all(
      customers.map(async (c) => ({
        _id: c._id.toString(),
        name: c.name,
        phone: c.phone,
        balance: await getCustomerBalance(c._id.toString()),
        wholesaleEligible: c.wholesaleEligible === true,
        // Global customer bonus % from Settings applies to every customer.
        bonusPercent: settings.customerBonusDefaultPercent,
        bonusBalance: await getCustomerBonusBalance(c._id.toString()),
      }))
    );

    return NextResponse.json({ customers: results });
  } catch (error) {
    console.error("GET /api/pos/customers error:", error);
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}

/** Creates a customer from the POS screen with only a name and optional phone. */
export async function POST(req: NextRequest) {
  try {
    await connectDB();
    const user = await requireSessionUser();
    if (
      !(await hasAnyPermission(user, [
        PERMISSIONS.sales.create,
        PERMISSIONS.customers.create,
      ]))
    ) {
      return NextResponse.json({ success: false, error: { code: "FORBIDDEN", message: "Forbidden" } }, { status: 403 });
    }

    const body = (await req.json()) as { name?: string; phone?: string };
    const name = String(body.name ?? "").trim();
    const phone = String(body.phone ?? "").trim();
    if (!name) return NextResponse.json(badRequest("Customer name is required", { name: "Customer name is required" }), { status: 400 });
    if (name.length > 200) return NextResponse.json(badRequest("Customer name is too long"), { status: 400 });

    const customer = await Customer.create({
      name,
      phone: phone.slice(0, 50),
      email: "",
      address: "",
      notes: "",
      status: "active",
      wholesaleEligible: false,
      bonusPercent: 0,
      branchId: user.branchId,
    });

    const settings = await getStoreSettings(user.branchId);
    return NextResponse.json(
      success(
        {
          customer: {
            _id: customer._id.toString(),
            name: customer.name,
            phone: customer.phone,
            balance: 0,
            wholesaleEligible: false,
            bonusPercent: settings.customerBonusDefaultPercent,
            bonusBalance: 0,
          },
        },
        "Customer created"
      ),
      { status: 201 }
    );
  } catch (error) {
    console.error("POST /api/pos/customers error:", error);
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}
