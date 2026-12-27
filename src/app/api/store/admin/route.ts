import { NextRequest, NextResponse } from "next/server";
import mongoose from "mongoose";
import { z } from "zod";
import { connectDB } from "@/lib/mongodb";
import { Category, InventoryMovement, Product } from "@/models";
import { requireSessionUser } from "@/lib/session";
import { hasPermission } from "@/lib/authorization";
import { PERMISSIONS } from "@/lib/permissions";
import { success, badRequest, forbidden, notFound } from "@/lib/api";
import { recordAuditLog, requestMeta } from "@/lib/audit";
import { parsePage } from "@/lib/reports";
import { getStockForProducts } from "@/lib/sales-service";
import { getReservedOnlineQuantities } from "@/lib/store-catalog";
import { slugifyCategory } from "@/lib/store-categories";

/**
 * Admin endpoints for the online store. The online catalog is the SAME Product
 * catalog as the POS: a product appears on the storefront when it is active and
 * `addToOnline` is checked in the Products module.
 */

const ACCENTS = ["indigo", "emerald", "rose", "amber", "sky", "violet", "slate"] as const;

const saveSchema = z.object({
  id: z.string().min(1).nullish(),
  name: z.string().trim().min(2, "Name is required").max(160),
  description: z.string().trim().max(1000).default(""),
  price: z.number().min(0, "Price cannot be negative"),
  compareAtPrice: z.number().min(0).default(0),
  accent: z.enum(ACCENTS).default("indigo"),
  imageUrl: z.string().trim().max(500).default(""),
  category: z.string().trim().max(80).default("General"),
  categoryId: z.string().trim().nullable().optional(),
  stock: z.number().int().min(0, "Stock cannot be negative").default(0),
  featured: z.boolean().default(false),
  status: z.enum(["active", "inactive"]).default("active"),
  addToOnline: z.boolean().optional(),
  sku: z.string().trim().max(80).optional(),
});

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function resolveCategory(
  categoryId: string | null | undefined,
  categoryName?: string
): Promise<{ error: NextResponse } | { _id: mongoose.Types.ObjectId | null; name: string }> {
  if (categoryId) {
    if (!mongoose.Types.ObjectId.isValid(categoryId)) {
      return { error: NextResponse.json(badRequest("Invalid category"), { status: 400 }) };
    }
    const category = await Category.findById(categoryId);
    if (!category || category.status !== "active") {
      return {
        error: NextResponse.json(badRequest("Selected category was not found or is inactive"), {
          status: 400,
        }),
      };
    }
    return { _id: category._id as mongoose.Types.ObjectId, name: category.name };
  }
  const fallbackName = (categoryName ?? "").trim();
  if (!fallbackName) return { _id: null, name: "General" };
  let category = await Category.findOne({
    name: { $regex: `^${escapeRegex(fallbackName)}$`, $options: "i" },
  });
  if (!category) {
    category = await Category.create({ name: fallbackName, description: "", parentId: null, status: "active" });
  }
  return { _id: category._id as mongoose.Types.ObjectId, name: category.name };
}

type LeanProduct = {
  _id: mongoose.Types.ObjectId;
  name: string;
  sku: string;
  description?: string;
  sellingPrice?: number;
  costPrice?: number;
  categoryId?: { _id: mongoose.Types.ObjectId; name: string } | mongoose.Types.ObjectId | null;
  status?: string;
  addToOnline?: boolean;
  branchId?: mongoose.Types.ObjectId | null;
  createdAt?: Date;
};

function mapAdminProduct(p: LeanProduct, stock: number) {
  const cat = p.categoryId as unknown as { _id?: mongoose.Types.ObjectId; name?: string } | null;
  const categoryId = cat && typeof cat === "object" && "_id" in cat ? cat._id?.toString?.() ?? null : cat ? String(cat) : null;
  const category = cat && typeof cat === "object" && "name" in cat ? cat.name ?? "General" : "General";
  return {
    id: p._id.toString(),
    _id: p._id.toString(),
    name: p.name,
    sku: p.sku ?? "",
    slug: `${slugifyCategory(p.name) || "product"}-${p._id.toString().slice(-6)}`,
    description: p.description ?? "",
    price: p.sellingPrice ?? 0,
    compareAtPrice: 0,
    accent: "indigo",
    imageUrl: "",
    category,
    categoryId,
    stock,
    featured: false,
    status: p.status === "active" ? "active" : "inactive",
    addToOnline: p.addToOnline === true,
    createdAt: p.createdAt,
  };
}

async function uniqueSku(name: string): Promise<string> {
  const base = `WEB-${name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 16).toUpperCase() || "ITEM"}-${Date.now().toString(36).toUpperCase()}`;
  let sku = base;
  let attempt = 0;
  while (await Product.exists({ sku })) {
    attempt += 1;
    sku = `${base}-${attempt}`;
  }
  return sku;
}

export async function GET(req: NextRequest) {
  try {
    await connectDB();
    const user = await requireSessionUser();
    if (!(await hasPermission(user, PERMISSIONS.store.manage))) {
      return NextResponse.json(forbidden(), { status: 403 });
    }

    const { searchParams } = new URL(req.url);
    const { page, perPage } = parsePage(searchParams);
    const search = searchParams.get("search")?.trim() ?? "";
    const status = searchParams.get("status")?.trim() ?? "";

    const query: Record<string, unknown> = { status: { $ne: "archived" } };
    if (status === "active" || status === "inactive") query.status = status;
    if (search) {
      const term = escapeRegex(search);
      query.$or = [
        { name: { $regex: term, $options: "i" } },
        { sku: { $regex: term, $options: "i" } },
        { barcode: { $regex: term, $options: "i" } },
      ];
    }

    const total = await Product.countDocuments(query);
    const docs = await Product.find(query)
      .populate<{ categoryId: { _id: mongoose.Types.ObjectId; name: string } | null }>("categoryId", "name")
      .sort({ createdAt: -1 })
      .skip((page - 1) * perPage)
      .limit(perPage)
      .select("name sku description sellingPrice costPrice categoryId status addToOnline branchId createdAt")
      .lean();

    const ids = docs.map((p) => p._id.toString());
    const [stockMap, reservedMap] = await Promise.all([
      getStockForProducts(ids, null),
      getReservedOnlineQuantities(ids),
    ]);

    return NextResponse.json({
      products: docs.map((p) =>
        mapAdminProduct(
          p as unknown as LeanProduct,
          Math.max(0, (stockMap.get(p._id.toString()) ?? 0) - (reservedMap.get(p._id.toString()) ?? 0))
        )
      ),
      total,
      page,
      perPage,
      totalPages: Math.ceil(total / perPage),
    });
  } catch (error) {
    console.error("GET /api/store/admin error:", error);
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    await connectDB();
    const user = await requireSessionUser();
    if (!(await hasPermission(user, PERMISSIONS.store.manage))) {
      return NextResponse.json(forbidden(), { status: 403 });
    }

    const parsed = saveSchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) {
      const fieldErrors: Record<string, string> = {};
      for (const err of parsed.error.errors) fieldErrors[String(err.path[0])] = err.message;
      return NextResponse.json(badRequest("Validation failed", fieldErrors), { status: 400 });
    }
    const data = parsed.data;

    if (data.compareAtPrice > 0 && data.compareAtPrice <= data.price) {
      return NextResponse.json(
        badRequest("Compare-at price must be higher than the selling price", {
          compareAtPrice: "Must be higher than the price",
        }),
        { status: 400 }
      );
    }

    const resolved = await resolveCategory(data.categoryId, data.category);
    if ("error" in resolved) return resolved.error;

    const sku = data.sku?.trim().toUpperCase() || (await uniqueSku(data.name));
    if (await Product.exists({ sku })) {
      return NextResponse.json(badRequest("A product with this SKU already exists", { sku: "SKU already exists" }), { status: 400 });
    }

    const product = await Product.create({
      name: data.name,
      sku,
      description: data.description,
      categoryId: resolved._id as unknown as mongoose.Types.ObjectId,
      sellingPrice: data.price,
      costPrice: 0,
      status: data.status,
      addToOnline: data.addToOnline ?? true,
    });

    if (data.stock > 0) {
      await InventoryMovement.create({
        productId: product._id,
        branchId: product.branchId ?? null,
        movementType: "ADJUSTMENT_IN",
        quantity: data.stock,
        unitCost: 0,
        referenceType: "adjustment",
        note: "Online store opening stock",
        userId: new mongoose.Types.ObjectId(user.id),
      });
    }

    await recordAuditLog({
      user,
      action: "store.product.created",
      entityType: "Product",
      entityId: product._id,
      newValue: { name: product.name, price: product.sellingPrice, addToOnline: product.addToOnline },
      ...requestMeta(req),
    });

    const populated = await Product.findById(product._id)
      .populate<{ categoryId: { _id: mongoose.Types.ObjectId; name: string } | null }>("categoryId", "name")
      .lean();

    return NextResponse.json(
      success(
        { product: mapAdminProduct(populated as unknown as LeanProduct, data.stock) },
        "Product added to the online store"
      ),
      { status: 201 }
    );
  } catch (error) {
    console.error("POST /api/store/admin error:", error);
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}

export async function PATCH(req: NextRequest) {
  try {
    await connectDB();
    const user = await requireSessionUser();
    if (!(await hasPermission(user, PERMISSIONS.store.manage))) {
      return NextResponse.json(forbidden(), { status: 403 });
    }

    const body = await req.json().catch(() => null);
    const id = typeof body?.id === "string" ? body.id : "";
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return NextResponse.json(badRequest("Product ID is required"), { status: 400 });
    }

    const product = await Product.findById(id);
    if (!product) {
      return NextResponse.json(notFound("Product not found"), { status: 404 });
    }

    // Toggle-only patch (status / addToOnline / featured).
    const toggleSchema = z.object({
      id: z.string().min(1),
      name: z.string().optional(),
      status: z.enum(["active", "inactive"]).optional(),
      addToOnline: z.boolean().optional(),
      featured: z.boolean().optional(),
    });
    const toggleParsed = toggleSchema.safeParse(body);
    if (toggleParsed.success && toggleParsed.data.name === undefined) {
      const before = { status: product.status, addToOnline: product.addToOnline };
      if (toggleParsed.data.status) product.status = toggleParsed.data.status;
      if (toggleParsed.data.addToOnline !== undefined) product.addToOnline = toggleParsed.data.addToOnline;
      await product.save();

      await recordAuditLog({
        user,
        action: "store.product.updated",
        entityType: "Product",
        entityId: product._id,
        changes: {
          status: { before: before.status, after: product.status },
          addToOnline: { before: before.addToOnline, after: product.addToOnline },
        },
        ...requestMeta(req),
      });

      const populated = await Product.findById(product._id)
        .populate<{ categoryId: { _id: mongoose.Types.ObjectId; name: string } | null }>("categoryId", "name")
        .lean();
      const stockMap = await getStockForProducts([id], null);
      const reservedMap = await getReservedOnlineQuantities([id]);
      return NextResponse.json(
        success(
          {
            product: mapAdminProduct(
              populated as unknown as LeanProduct,
              Math.max(0, (stockMap.get(id) ?? 0) - (reservedMap.get(id) ?? 0))
            ),
          },
          "Product updated"
        )
      );
    }

    const parsed = saveSchema.safeParse(body);
    if (!parsed.success) {
      const fieldErrors: Record<string, string> = {};
      for (const err of parsed.error.errors) fieldErrors[String(err.path[0])] = err.message;
      return NextResponse.json(badRequest("Validation failed", fieldErrors), { status: 400 });
    }
    const data = parsed.data;

    if (data.compareAtPrice > 0 && data.compareAtPrice <= data.price) {
      return NextResponse.json(
        badRequest("Compare-at price must be higher than the selling price", {
          compareAtPrice: "Must be higher than the price",
        }),
        { status: 400 }
      );
    }

    const resolved = await resolveCategory(data.categoryId, data.category);
    if ("error" in resolved) return resolved.error;

    const before = {
      name: product.name,
      price: product.sellingPrice,
      stock: 0,
      status: product.status,
    };

    product.name = data.name;
    product.description = data.description;
    product.sellingPrice = data.price;
    product.categoryId = resolved._id as unknown as mongoose.Types.ObjectId;
    product.status = data.status;
    if (data.addToOnline !== undefined) product.addToOnline = data.addToOnline;
    await product.save();

    // Optional stock edit from the store admin: adjust inventory by the delta.
    if (data.stock !== undefined) {
      const stockMap = await getStockForProducts([id], null);
      const current = stockMap.get(id) ?? 0;
      const delta = data.stock - current;
      if (delta !== 0) {
        await InventoryMovement.create({
          productId: product._id,
          branchId: product.branchId ?? user.branchId ?? null,
          movementType: delta > 0 ? "ADJUSTMENT_IN" : "ADJUSTMENT_OUT",
          quantity: Math.abs(delta),
          unitCost: product.costPrice ?? 0,
          referenceType: "adjustment",
          note: "Online store stock update",
          userId: new mongoose.Types.ObjectId(user.id),
        });
      }
    }

    await recordAuditLog({
      user,
      action: "store.product.updated",
      entityType: "Product",
      entityId: product._id,
      changes: {
        name: { before: before.name, after: product.name },
        price: { before: before.price, after: product.sellingPrice },
        status: { before: before.status, after: product.status },
      },
      ...requestMeta(req),
    });

    const populated = await Product.findById(product._id)
      .populate<{ categoryId: { _id: mongoose.Types.ObjectId; name: string } | null }>("categoryId", "name")
      .lean();
    const stockMap = await getStockForProducts([id], null);
    const reservedMap = await getReservedOnlineQuantities([id]);
    return NextResponse.json(
      success(
        {
          product: mapAdminProduct(
            populated as unknown as LeanProduct,
            Math.max(0, (stockMap.get(id) ?? 0) - (reservedMap.get(id) ?? 0))
          ),
        },
        "Product updated"
      )
    );
  } catch (error) {
    console.error("PATCH /api/store/admin error:", error);
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  try {
    await connectDB();
    const user = await requireSessionUser();
    if (!(await hasPermission(user, PERMISSIONS.store.manage))) {
      return NextResponse.json(forbidden(), { status: 403 });
    }

    const body = await req.json().catch(() => null);
    const id = typeof body?.id === "string" ? body.id : "";
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return NextResponse.json(badRequest("Product ID is required"), { status: 400 });
    }

    const product = await Product.findById(id);
    if (!product) {
      return NextResponse.json(notFound("Product not found"), { status: 404 });
    }

    // Keep the POS product; only remove it from the online storefront.
    product.addToOnline = false;
    await product.save();

    await recordAuditLog({
      user,
      action: "store.product.removed",
      entityType: "Product",
      entityId: product._id,
      oldValue: { name: product.name, addToOnline: true },
      ...requestMeta(req),
    });

    return NextResponse.json(success(null, "Product removed from the online store"));
  } catch (error) {
    console.error("DELETE /api/store/admin error:", error);
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}
