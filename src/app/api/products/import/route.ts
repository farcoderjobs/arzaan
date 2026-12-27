import { NextRequest, NextResponse } from "next/server";
import { connectDB } from "@/lib/mongodb";
import { Product, Category, Brand, Department } from "@/models";
import { requireSessionUser } from "@/lib/session";
import { hasPermission } from "@/lib/authorization";
import { PERMISSIONS } from "@/lib/permissions";
import { badRequest, forbidden, success } from "@/lib/api";
import { buildXlsx, parseSpreadsheet } from "@/lib/spreadsheet";
import mongoose from "mongoose";

export const runtime = "nodejs";

const TEMPLATE_HEADERS = [
  "Name",
  "SKU",
  "Barcode",
  "Barcode Label",
  "Category",
  "Brand",
  "Department",
  "Purchase Price",
  "Selling Price",
  "Wholesale Price",
  "Tax %",
  "Discount %",
  "Minimum Stock",
  "Description",
  "Purchase Source",
  "Add to Online",
  "Status",
];

const HEADER_ALIASES: Record<string, string[]> = {
  name: ["name", "product name", "product", "title", "item name"],
  sku: ["sku", "code", "product code", "item code"],
  barcode: ["barcode", "bar code", "ean", "barcode number"],
  barcodeLabel: ["barcode label", "barcode name", "label", "flavour", "flavor", "variant"],
  category: ["category", "category name"],
  brand: ["brand", "brand name"],
  department: ["department", "department name"],
  purchasePrice: ["purchase price", "purchase", "cost", "cost price", "buy price", "purchase unit price"],
  sellingPrice: ["selling price", "price", "retail price", "sale price", "selling unit price", "unit price"],
  wholesalePrice: ["wholesale price", "wholesale", "discount price", "wholesale unit price"],
  tax: ["tax", "tax %", "tax rate", "tax rate %", "tax percent"],
  discount: ["discount", "discount %", "discount percent"],
  minimumStock: ["minimum stock", "min stock", "reorder point", "reorder level", "minimum stock level", "min stock level"],
  description: ["description", "note", "notes", "details"],
  purchaseSource: ["purchase source", "source", "origin"],
  addToOnline: ["add to online", "add to online store", "online", "online store", "show online"],
  status: ["status", "active"],
  barcodes: ["extra barcodes", "barcodes", "other barcodes"],
};

function normalizeHeader(value: string): string {
  return value.trim().toLowerCase().replace(/[_\-]+/g, " ").replace(/\s+/g, " ");
}

function headerKeyMap(headerRow: string[]): Map<string, number> {
  const map = new Map<string, number>();
  headerRow.forEach((cell, index) => {
    const normalized = normalizeHeader(cell);
    if (!normalized) return;
    for (const [key, aliases] of Object.entries(HEADER_ALIASES)) {
      if (aliases.includes(normalized)) {
        if (!map.has(key)) map.set(key, index);
        break;
      }
    }
  });
  return map;
}

function parseNumber(value: string): number | null {
  if (value === undefined || value === null) return null;
  const cleaned = String(value).replace(/[^0-9.\-]/g, "").trim();
  if (!cleaned) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

function parseBool(value: string): boolean {
  return ["1", "true", "yes", "y", "online", "on", "checked"].includes(String(value ?? "").trim().toLowerCase());
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function resolveOrCreateCategory(name: string, cache: Map<string, mongoose.Types.ObjectId | null>) {
  const key = name.trim().toLowerCase();
  if (!key) return null;
  if (cache.has(key)) return cache.get(key)!;
  let category = await Category.findOne({ name: { $regex: `^${escapeRegex(name.trim())}$`, $options: "i" } });
  if (!category) {
    category = await Category.create({ name: name.trim(), description: "", parentId: null, status: "active" });
  }
  const id = category._id as mongoose.Types.ObjectId;
  cache.set(key, id);
  return id;
}

async function resolveOrCreateBrand(name: string, cache: Map<string, mongoose.Types.ObjectId | null>) {
  const key = name.trim().toLowerCase();
  if (!key) return null;
  if (cache.has(key)) return cache.get(key)!;
  let brand = await Brand.findOne({ name: { $regex: `^${escapeRegex(name.trim())}$`, $options: "i" } });
  if (!brand) {
    brand = await Brand.create({ name: name.trim(), description: "", status: "active" });
  }
  const id = brand._id as mongoose.Types.ObjectId;
  cache.set(key, id);
  return id;
}

// Label for products that belong to the shop but to no department.
const NO_DEPARTMENT_LABEL = "Shop (no department)";
const NO_DEPARTMENT_KEYS = ["shop (no department)", "shop", "no department", "none", "unassigned"];

async function resolveDepartment(name: string, cache: Map<string, mongoose.Types.ObjectId | null>) {
  const key = name.trim().toLowerCase();
  if (!key) return null;
  if (NO_DEPARTMENT_KEYS.includes(key)) return null;
  if (cache.has(key)) return cache.get(key)!;
  const department = await Department.findOne({
    name: { $regex: `^${escapeRegex(name.trim())}$`, $options: "i" },
    status: "active",
  }).select("_id");
  const id = department ? (department._id as mongoose.Types.ObjectId) : null;
  cache.set(key, id);
  return id;
}

// Same choices as the Add product form.
const PURCHASE_SOURCE_OPTIONS: Array<{ label: string; value: "" | "local" | "import" }> = [
  { label: "Not set", value: "" },
  { label: "Local", value: "local" },
  { label: "Import (China)", value: "import" },
];

function parsePurchaseSource(value: string): "local" | "import" | null {
  const key = value.trim().toLowerCase();
  if (key.startsWith("import")) return "import";
  if (key === "local" || key.startsWith("local")) return "local";
  return null;
}

function templateRows(departmentName: string, categoryName: string, brandName: string): (string | number)[][] {
  const header = [...TEMPLATE_HEADERS];
  const sample: Record<string, string | number> = {
    Name: "Sample Product",
    SKU: "SAMPLE-001",
    Barcode: "",
    "Barcode Label": "",
    Category: categoryName,
    Brand: brandName,
    Department: departmentName,
    "Purchase Price": 100,
    "Selling Price": 150,
    "Wholesale Price": 130,
    "Tax %": 0,
    "Discount %": 0,
    "Minimum Stock": 5,
    Description: "Example row. Delete it before import if not needed.",
    "Purchase Source": "Local",
    "Add to Online": "No",
    Status: "Active",
  };
  return [header, header.map((key) => sample[key] ?? "")];
}

/** GET /api/products/import?template=1 downloads the Excel template. */
export async function GET(req: NextRequest) {
  try {
    await connectDB();
    const user = await requireSessionUser();
    if (!(await hasPermission(user, PERMISSIONS.products.create))) {
      return NextResponse.json(forbidden(), { status: 403 });
    }

    const { searchParams } = new URL(req.url);
    if (searchParams.get("template") !== "1") {
      return NextResponse.json(badRequest("Use ?template=1 to download the template"), { status: 400 });
    }

    // Dropdown values come from the database, like the Add product form.
    const [departments, categories, brands] = await Promise.all([
      Department.find({ status: "active" }).sort({ name: 1 }).select("name").lean(),
      Category.find({ status: "active" }).sort({ name: 1 }).select("name").lean(),
      Brand.find({ status: "active" }).sort({ name: 1 }).select("name").lean(),
    ]);
    const names = (rows: Array<{ name?: string }>) => [
      ...new Set(rows.map((r) => String(r.name ?? "").trim()).filter(Boolean)),
    ];
    const departmentNames = names(departments);
    const categoryNames = names(categories);
    const brandNames = names(brands);
    // "Shop (no department)" is always a valid choice, like in the product form.
    const departmentChoices = [NO_DEPARTMENT_LABEL, ...departmentNames];

    const header = TEMPLATE_HEADERS;
    const rows = templateRows(
      departmentNames[0] ?? NO_DEPARTMENT_LABEL,
      categoryNames[0] ?? "General",
      brandNames[0] ?? ""
    );
    const file = buildXlsx(rows, "Products", [
      { column: header.indexOf("Category"), values: categoryNames, errorStyle: "warning", prompt: "Pick a category, or type a new one." },
      { column: header.indexOf("Brand"), values: brandNames, errorStyle: "warning", prompt: "Pick a brand, or type a new one. Leave empty for no brand." },
      { column: header.indexOf("Department"), values: departmentChoices },
      { column: header.indexOf("Status"), values: ["Active", "Inactive"] },
      { column: header.indexOf("Purchase Source"), values: PURCHASE_SOURCE_OPTIONS.map((o) => o.label) },
      { column: header.indexOf("Add to Online"), values: ["Yes", "No"] },
    ]);
    return new NextResponse(file as unknown as BodyInit, {
      status: 200,
      headers: {
        "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": 'attachment; filename="products-import-template.xlsx"',
        "Content-Length": String(file.length),
      },
    });
  } catch (error) {
    console.error("GET /api/products/import error:", error);
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}

/** POST /api/products/import — add products from an Excel/CSV sheet. */
export async function POST(req: NextRequest) {
  try {
    await connectDB();
    const user = await requireSessionUser();
    if (!(await hasPermission(user, PERMISSIONS.products.create))) {
      return NextResponse.json(forbidden(), { status: 403 });
    }

    let matrix: string[][] = [];
    const contentType = req.headers.get("content-type") ?? "";
    if (contentType.includes("multipart/form-data")) {
      const form = await req.formData();
      const file = form.get("file");
      if (!file || typeof file === "string") {
        return NextResponse.json(badRequest("Choose an Excel or CSV file to import"), { status: 400 });
      }
      const buffer = Buffer.from(await file.arrayBuffer());
      matrix = parseSpreadsheet(buffer, file.name);
    } else {
      const body = (await req.json()) as { rows?: unknown[][] };
      if (!Array.isArray(body.rows)) {
        return NextResponse.json(badRequest("Send a file or a rows array"), { status: 400 });
      }
      matrix = body.rows.map((row) => (Array.isArray(row) ? row.map((c) => (c === null || c === undefined ? "" : String(c))) : []));
    }

    // Drop fully empty trailing/leading rows.
    matrix = matrix.filter((row) => row.some((cell) => String(cell ?? "").trim() !== ""));
    if (matrix.length === 0) {
      return NextResponse.json(badRequest("The sheet is empty"), { status: 400 });
    }

    const headerIndex = matrix.findIndex((row) => {
      const keys = headerKeyMap(row);
      return keys.has("name");
    });
    if (headerIndex < 0) {
      return NextResponse.json(
        badRequest("Header row must contain a Name column. Download the template and fill the columns."),
        { status: 400 }
      );
    }

    const headers = matrix[headerIndex];
    const keyMap = headerKeyMap(headers);
    const cell = (row: string[], key: string) => {
      const index = keyMap.get(key);
      return index === undefined ? "" : String(row[index] ?? "").trim();
    };

    const categoryCache = new Map<string, mongoose.Types.ObjectId | null>();
    const brandCache = new Map<string, mongoose.Types.ObjectId | null>();
    const departmentCache = new Map<string, mongoose.Types.ObjectId | null>();

    const errors: Array<{ row: number; message: string }> = [];
    let created = 0;
    let skipped = 0;
    const seenSkus = new Set<string>();
    const seenBarcodes = new Set<string>();

    const dataRows = matrix.slice(headerIndex + 1);
    for (let i = 0; i < dataRows.length; i++) {
      const row = dataRows[i];
      const rowNumber = headerIndex + i + 2; // Excel-like row number (header is 1)
      const name = cell(row, "name");
      if (!name) {
        skipped++;
        errors.push({ row: rowNumber, message: "Name is required" });
        continue;
      }

      let sku = cell(row, "sku").toUpperCase();
      if (!sku) {
        sku = `IMP-${Date.now().toString(36).toUpperCase()}-${rowNumber}`;
      }
      if (seenSkus.has(sku)) {
        skipped++;
        errors.push({ row: rowNumber, message: `SKU ${sku} is duplicated in the sheet` });
        continue;
      }
      const existingSku = await Product.findOne({ sku }).select("_id").lean();
      if (existingSku) {
        skipped++;
        errors.push({ row: rowNumber, message: `SKU ${sku} already exists` });
        continue;
      }

      const barcode = cell(row, "barcode").toUpperCase();
      if (barcode) {
        if (seenBarcodes.has(barcode)) {
          skipped++;
          errors.push({ row: rowNumber, message: `Barcode ${barcode} is duplicated in the sheet` });
          continue;
        }
        const exact = new RegExp(`^${escapeRegex(barcode)}$`, "i");
        const conflict = await Product.findOne({ $or: [{ barcode: exact }, { "barcodes.code": exact }] })
          .select("name")
          .lean();
        if (conflict) {
          skipped++;
          errors.push({ row: rowNumber, message: `Barcode ${barcode} already belongs to ${conflict.name}` });
          continue;
        }
        seenBarcodes.add(barcode);
      }

      const barcodeLabel = cell(row, "barcodeLabel");
      const extraBarcodesRaw = cell(row, "barcodes");
      const extraBarcodes: Array<{ code: string; label: string }> = [];
      if (extraBarcodesRaw) {
        for (const part of extraBarcodesRaw.split(/[;|,\n]/).map((s) => s.trim()).filter(Boolean)) {
          const [rawCode, rawLabel] = part.split(":").map((s) => s.trim());
          const code = (rawCode ?? "").toUpperCase();
          if (!code || code === barcode || seenBarcodes.has(code)) continue;
          const exact = new RegExp(`^${escapeRegex(code)}$`, "i");
          const conflict = await Product.findOne({ $or: [{ barcode: exact }, { "barcodes.code": exact }] }).select("name").lean();
          if (conflict) continue;
          seenBarcodes.add(code);
          extraBarcodes.push({ code, label: rawLabel ?? "" });
        }
      }

      const categoryName = cell(row, "category");
      const brandName = cell(row, "brand");
      const departmentName = cell(row, "department");
      const categoryId = await resolveOrCreateCategory(categoryName, categoryCache);
      const brandId = await resolveOrCreateBrand(brandName, brandCache);
      const departmentId = await resolveDepartment(departmentName, departmentCache);

      const purchasePrice = Math.max(0, parseNumber(cell(row, "purchasePrice")) ?? 0);
      const sellingPrice = Math.max(0, parseNumber(cell(row, "sellingPrice")) ?? 0);
      const wholesalePrice = Math.max(0, parseNumber(cell(row, "wholesalePrice")) ?? 0);
      const taxRate = Math.min(100, Math.max(0, parseNumber(cell(row, "tax")) ?? 0));
      const discount = Math.min(100, Math.max(0, parseNumber(cell(row, "discount")) ?? 0));
      const minimumStock = Math.max(0, Math.floor(parseNumber(cell(row, "minimumStock")) ?? 0));
      const description = cell(row, "description");
      const purchaseSource = parsePurchaseSource(cell(row, "purchaseSource"));
      const statusRaw = cell(row, "status").toLowerCase();
      const status = statusRaw === "inactive" ? "inactive" : "active";
      const addToOnline = parseBool(cell(row, "addToOnline"));

      try {
        await Product.create({
          name,
          sku,
          barcode: barcode || undefined,
          barcodeLabel,
          barcodes: extraBarcodes,
          description,
          categoryId: categoryId as unknown as mongoose.Types.ObjectId,
          brandId: (brandId || null) as unknown as mongoose.Types.ObjectId | null,
          departmentId: (departmentId || null) as unknown as mongoose.Types.ObjectId | null,
          purchaseSource,
          costPrice: purchasePrice,
          sellingPrice,
          discountPrice: wholesalePrice,
          taxRate,
          discount,
          reorderPoint: minimumStock,
          status,
          addToOnline,
        });
        seenSkus.add(sku);
        created++;
      } catch (err) {
        skipped++;
        const message = err instanceof Error ? err.message : "Could not create product";
        errors.push({ row: rowNumber, message });
      }
    }

    return NextResponse.json(
      success(
        { created, skipped, errors: errors.slice(0, 100) },
        created > 0 ? `Imported ${created} product(s)` : "No products were imported"
      ),
      { status: 201 }
    );
  } catch (error) {
    console.error("POST /api/products/import error:", error);
    return NextResponse.json(
      badRequest(error instanceof Error ? error.message : "Could not read the Excel file"),
      { status: 400 }
    );
  }
}
