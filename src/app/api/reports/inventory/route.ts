import { NextRequest, NextResponse } from "next/server";
import mongoose from "mongoose";
import { connectDB } from "@/lib/mongodb";
import { Product, InventoryMovement } from "@/models";
import { requireSessionUser } from "@/lib/session";
import { hasPermission } from "@/lib/authorization";
import { PERMISSIONS } from "@/lib/permissions";
import { forbidden } from "@/lib/api";
import { round2 } from "@/lib/commerce";
import { parseReportRange, parsePage, escapeRegex, csvResponse } from "@/lib/reports";

/**
 * GET /api/reports/inventory
 * Params: view=stock|low|out|valuation|movements|adjustments, search, categoryId,
 *         period/from/to (movements & adjustments), page, perPage, format=csv
 *
 * Stock is derived from inventory movements (the source of truth), never a stored field.
 */

const STOCK_IN = ["PURCHASE_IN", "CUSTOMER_RETURN_IN", "ADJUSTMENT_IN", "STOCK_COUNT_IN", "TRANSFER_IN"];

const stockExpr = null; // stock is computed per product after unwinding movements

export async function GET(req: NextRequest) {
  try {
    await connectDB();
    const user = await requireSessionUser();
    if (!(await hasPermission(user, PERMISSIONS.reports.inventory))) {
      return NextResponse.json(forbidden(), { status: 403 });
    }

    const { searchParams } = new URL(req.url);
    const range = parseReportRange(searchParams);
    const { page, perPage, skip } = parsePage(searchParams);
    const view = searchParams.get("view")?.trim() || "stock";
    const search = searchParams.get("search")?.trim() ?? "";
    const categoryId = searchParams.get("categoryId")?.trim() ?? "";

    const branchMatch = user.branchId ? { branchId: new mongoose.Types.ObjectId(user.branchId) } : {};
    const branchObjectId = user.branchId ? new mongoose.Types.ObjectId(user.branchId) : null;

    // Shop quantity is scoped to the user's shop (every shop for HQ users);
    // warehouse quantity always covers every warehouse, because warehouse stock
    // is reserve that the shop needs to see even though the POS cannot sell it.
    const shopCondition = branchObjectId
      ? { $and: [{ $ne: ["$m.branchId", null] }, { $eq: ["$m.branchId", branchObjectId] }] }
      : { $ne: ["$m.branchId", null] };
    const warehouseCondition = { $ne: ["$m.warehouseId", null] };
    // Total stock stays scoped to the user's shop (plus every warehouse) so a
    // branch-scoped manager never sees another shop's units in the total.
    const stockCondition = branchObjectId
      ? { $or: [{ $eq: ["$m.branchId", branchObjectId] }, warehouseCondition] }
      : { $literal: true };

    // Stock-level aggregation per product (with product metadata).
    // Movements are unwound first, signed, then summed per product — split by
    // shop and warehouse so both are visible side by side.
    const stockBase: mongoose.PipelineStage[] = [
      { $match: { status: { $ne: "archived" }, ...(categoryId ? { categoryId: new mongoose.Types.ObjectId(categoryId) } : {}), ...(search ? { $or: [{ name: new RegExp(escapeRegex(search), "i") }, { sku: new RegExp(escapeRegex(search), "i") }] } : {}) } },
      {
        $lookup: {
          from: "inventorymovements",
          as: "m",
          let: { pid: "$_id" },
          pipeline: [
            { $match: { $expr: { $eq: ["$productId", "$$pid"] } } },
            { $project: { movementType: 1, quantity: 1, branchId: 1, warehouseId: 1 } },
          ],
        },
      },
      { $unwind: { path: "$m", preserveNullAndEmptyArrays: true } },
      {
        $addFields: {
          signedQty: {
            $cond: [
              { $in: [{ $ifNull: ["$m.movementType", ""] }, STOCK_IN] },
              { $ifNull: ["$m.quantity", 0] },
              { $multiply: [{ $ifNull: ["$m.quantity", 0] }, -1] },
            ],
          },
        },
      },
      {
        $group: {
          _id: "$_id",
          name: { $first: "$name" },
          sku: { $first: "$sku" },
          costPrice: { $first: "$costPrice" },
          sellingPrice: { $first: "$sellingPrice" },
          reorderPoint: { $first: "$reorderPoint" },
          stock: { $sum: { $cond: [stockCondition, "$signedQty", 0] } },
          shopStock: { $sum: { $cond: [shopCondition, "$signedQty", 0] } },
          warehouseStock: { $sum: { $cond: [warehouseCondition, "$signedQty", 0] } },
        },
      },
      // Unit price actually paid on the most recent receipt, so the report shows
      // the purchased cost of what is on hand (falls back to the product's cost).
      {
        $lookup: {
          from: "inventorymovements",
          as: "lastPurchase",
          let: { pid: "$_id" },
          pipeline: [
            {
              $match: {
                $expr: {
                  $and: [{ $eq: ["$productId", "$$pid"] }, { $eq: ["$movementType", "PURCHASE_IN"] }],
                },
              },
            },
            { $sort: { createdAt: -1 } },
            { $limit: 1 },
            { $project: { unitCost: 1 } },
          ],
        },
      },
      {
        $addFields: {
          unitPrice: { $ifNull: [{ $arrayElemAt: ["$lastPurchase.unitCost", 0] }, "$costPrice"] },
        },
      },
      { $project: { lastPurchase: 0 } },
    ];

    if (view === "movements") {
      const match: Record<string, unknown> = { createdAt: { $gte: range.from, $lte: range.to }, ...branchMatch };
      if (search) match.$or = [{ note: new RegExp(escapeRegex(search), "i") }];
      const [total, movements, totals] = await Promise.all([
        InventoryMovement.countDocuments(match),
        InventoryMovement.aggregate([
          { $match: match },
          { $sort: { createdAt: -1 } },
          { $skip: skip },
          { $limit: perPage },
          { $lookup: { from: "products", localField: "productId", foreignField: "_id", as: "product" } },
          { $lookup: { from: "users", localField: "userId", foreignField: "_id", as: "user" } },
          {
            $project: {
              createdAt: 1,
              movementType: 1,
              quantity: 1,
              unitCost: 1,
              note: 1,
              productName: { $arrayElemAt: ["$product.name", 0] },
              sku: { $arrayElemAt: ["$product.sku", 0] },
              userName: { $arrayElemAt: ["$user.name", 0] },
            },
          },
        ]),
        InventoryMovement.aggregate([{ $match: match }, { $group: { _id: null, units: { $sum: "$quantity" } } }]),
      ]);

      const rows = movements.map((mv) => ({
        _id: mv._id.toString(),
        createdAt: mv.createdAt,
        movementType: mv.movementType,
        quantity: mv.quantity,
        unitCost: mv.unitCost,
        note: mv.note,
        productName: mv.productName ?? "—",
        sku: mv.sku ?? "",
        userName: mv.userName ?? "—",
      }));

      if (searchParams.get("format") === "csv") {
        const csvRows: Array<Array<string | number>> = [["Date", "Product", "SKU", "Movement", "Quantity", "Unit Cost"]];
        for (const r of rows) csvRows.push([r.createdAt.toISOString(), r.productName, r.sku, r.movementType, r.quantity, r.unitCost]);
        return csvResponse(`stock-movements-${new Date().toISOString().slice(0, 10)}.csv`, csvRows);
      }

      return NextResponse.json({
        view,
        rows,
        total,
        page,
        perPage,
        totalPages: Math.ceil(total / perPage),
        summary: { units: totals[0]?.units ?? 0 },
      });
    }

    if (view === "adjustments") {
      const match: Record<string, unknown> = {
        createdAt: { $gte: range.from, $lte: range.to },
        movementType: { $in: ["ADJUSTMENT_IN", "ADJUSTMENT_OUT", "STOCK_COUNT_IN", "STOCK_COUNT_OUT"] },
        ...branchMatch,
      };
      const [total, adjustments] = await Promise.all([
        InventoryMovement.countDocuments(match),
        InventoryMovement.aggregate([
          { $match: match },
          { $sort: { createdAt: -1 } },
          { $skip: skip },
          { $limit: perPage },
          { $lookup: { from: "products", localField: "productId", foreignField: "_id", as: "product" } },
          { $lookup: { from: "users", localField: "userId", foreignField: "_id", as: "user" } },
          {
            $project: {
              createdAt: 1,
              movementType: 1,
              quantity: 1,
              unitCost: 1,
              note: 1,
              productName: { $arrayElemAt: ["$product.name", 0] },
              sku: { $arrayElemAt: ["$product.sku", 0] },
              userName: { $arrayElemAt: ["$user.name", 0] },
            },
          },
        ]),
      ]);

      const rows = adjustments.map((mv) => ({
        _id: mv._id.toString(),
        createdAt: mv.createdAt,
        movementType: mv.movementType,
        quantity: mv.quantity,
        unitCost: mv.unitCost,
        note: mv.note,
        productName: mv.productName ?? "—",
        sku: mv.sku ?? "",
        userName: mv.userName ?? "—",
      }));

      if (searchParams.get("format") === "csv") {
        const csvRows: Array<Array<string | number>> = [["Date", "Product", "SKU", "Adjustment", "Quantity", "Unit Cost"]];
        for (const r of rows) csvRows.push([r.createdAt.toISOString(), r.productName, r.sku, r.movementType, r.quantity, r.unitCost]);
        return csvResponse(`inventory-adjustments-${new Date().toISOString().slice(0, 10)}.csv`, csvRows);
      }

      return NextResponse.json({
        view,
        rows,
        total,
        page,
        perPage,
        totalPages: Math.ceil(total / perPage),
      });
    }

    // Stock-based views: stock | low | out | valuation
    // Aggregate per product then filter in the pipeline (kept in DB, paginated).
    const stockPipeline: mongoose.PipelineStage[] = [...stockBase];

    if (view === "low") stockPipeline.push({ $match: { $expr: { $and: [{ $gt: ["$stock", 0] }, { $lte: ["$stock", "$reorderPoint"] }] } } });
    if (view === "out") stockPipeline.push({ $match: { stock: { $lte: 0 } } });
    if (view === "stock") stockPipeline.push({ $match: { stock: { $gt: 0 } } });

    const countResult = await Product.aggregate([...stockPipeline, { $count: "total" }]);
    const total = countResult[0]?.total ?? 0;

    // Totals across every matching product (not just the current page).
    const totalsResult = await Product.aggregate([
      ...stockBase,
      {
        $project: {
          purchaseValue: { $multiply: ["$stock", "$unitPrice"] },
          sellingValue: { $multiply: ["$stock", "$sellingPrice"] },
          costValue: { $multiply: ["$stock", "$costPrice"] },
          shopPurchaseValue: { $multiply: ["$shopStock", "$unitPrice"] },
          shopSellingValue: { $multiply: ["$shopStock", "$sellingPrice"] },
        },
      },
      {
        $group: {
          _id: null,
          totalPurchaseValue: { $sum: "$purchaseValue" },
          totalSellingValue: { $sum: "$sellingValue" },
          totalCostValue: { $sum: "$costValue" },
          shopPurchaseValue: { $sum: "$shopPurchaseValue" },
          shopSellingValue: { $sum: "$shopSellingValue" },
          warehousePurchaseValue: {
            $sum: { $multiply: ["$warehouseStock", "$unitPrice"] },
          },
          warehouseSellingValue: {
            $sum: { $multiply: ["$warehouseStock", "$sellingPrice"] },
          },
        },
      },
    ]);
    const totals = totalsResult[0] ?? {};

    const sortField = view === "valuation" ? "value" : "stock";
    stockPipeline.push(
      {
        $addFields: {
          purchaseValue: { $multiply: ["$stock", "$unitPrice"] },
          sellingValue: { $multiply: ["$stock", "$sellingPrice"] },
          value: { $multiply: ["$stock", "$costPrice"] },
        },
      },
      { $sort: { [sortField]: 1 } },
      { $skip: skip },
      { $limit: perPage }
    );

    const products = await Product.aggregate(stockPipeline);
    const stockSummary = {
      totalValue: round2(totals.totalCostValue ?? 0),
      totalPurchaseValue: round2(totals.totalPurchaseValue ?? 0),
      totalSellingValue: round2(totals.totalSellingValue ?? 0),
      shopPurchaseValue: round2(totals.shopPurchaseValue ?? 0),
      shopSellingValue: round2(totals.shopSellingValue ?? 0),
      warehousePurchaseValue: round2(totals.warehousePurchaseValue ?? 0),
      warehouseSellingValue: round2(totals.warehouseSellingValue ?? 0),
    };

    const rows = products.map((p) => ({
      _id: p._id.toString(),
      name: p.name,
      sku: p.sku ?? "",
      stock: p.stock ?? 0,
      shopStock: p.shopStock ?? 0,
      warehouseStock: p.warehouseStock ?? 0,
      unitPrice: p.unitPrice ?? p.costPrice ?? 0,
      reorderPoint: p.reorderPoint ?? 0,
      costPrice: p.costPrice ?? 0,
      sellingPrice: p.sellingPrice ?? 0,
      value: round2(p.value ?? (p.stock ?? 0) * (p.costPrice ?? 0)),
      purchaseValue: round2(p.purchaseValue ?? (p.stock ?? 0) * (p.unitPrice ?? p.costPrice ?? 0)),
      sellingValue: round2(p.sellingValue ?? (p.stock ?? 0) * (p.sellingPrice ?? 0)),
      retailValue: round2((p.stock ?? 0) * (p.sellingPrice ?? 0)),
      shopPurchaseValue: round2((p.shopStock ?? 0) * (p.unitPrice ?? p.costPrice ?? 0)),
      shopSellingValue: round2((p.shopStock ?? 0) * (p.sellingPrice ?? 0)),
    }));

    if (searchParams.get("format") === "csv") {
      const header =
        view === "valuation"
          ? [["Product", "SKU", "Shop", "Warehouse", "Total Stock", "Unit Purchase Price", "Cost Price", "Unit Selling Price", "Purchase Value", "Selling Value", "Stock Value", "Retail Value"]]
          : [["Product", "SKU", "Shop", "Warehouse", "Total Stock", "Unit Purchase Price", "Reorder Point", "Cost Price", "Unit Selling Price", "Purchase Value", "Selling Value"]];
      const csvRows = [...header];
      for (const r of rows) {
        if (view === "valuation")
          csvRows.push([r.name, r.sku, r.shopStock, r.warehouseStock, r.stock, r.unitPrice, r.costPrice, r.sellingPrice, r.purchaseValue, r.sellingValue, r.value, r.retailValue]);
        else
          csvRows.push([r.name, r.sku, r.shopStock, r.warehouseStock, r.stock, r.unitPrice, r.reorderPoint, r.costPrice, r.sellingPrice, r.purchaseValue, r.sellingValue]);
      }
      return csvResponse(`inventory-${view}-${new Date().toISOString().slice(0, 10)}.csv`, csvRows);
    }

    return NextResponse.json({
      view,
      rows,
      total,
      page,
      perPage,
      totalPages: Math.ceil(total / perPage),
      summary: stockSummary,
    });
  } catch (error) {
    console.error("GET /api/reports/inventory error:", error);
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}
