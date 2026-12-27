import mongoose from "mongoose";
import { Product, StoreOrder } from "@/models";
import { getStockForProducts } from "@/lib/sales-service";
import { categoryKeyFor, resolveStorefrontCategories, slugifyCategory, type StorefrontCategory } from "@/lib/store-categories";

export type StorefrontProductView = {
  id: string;
  name: string;
  slug: string;
  description: string;
  price: number;
  compareAtPrice: number;
  accent: string;
  imageUrl: string;
  category: string;
  categoryKey: string;
  stock: number;
  inStock: boolean;
  featured: boolean;
};

const ACCENTS = ["indigo", "emerald", "rose", "amber", "sky", "violet", "slate"] as const;

function accentForName(name: string): string {
  let hash = 0;
  for (let i = 0; i < name.length; i++) hash = (hash * 31 + name.charCodeAt(i)) >>> 0;
  return ACCENTS[hash % ACCENTS.length];
}

/** Reserved units from online orders that are not canceled yet. */
export async function getReservedOnlineQuantities(productIds: string[]): Promise<Map<string, number>> {
  const map = new Map<string, number>();
  if (productIds.length === 0) return map;
  const rows = await StoreOrder.aggregate<{ _id: mongoose.Types.ObjectId; quantity: number }>([
    { $match: { status: { $ne: "canceled" }, "items.productId": { $in: productIds.map((id) => new mongoose.Types.ObjectId(id)) } } },
    { $unwind: "$items" },
    { $match: { "items.productId": { $in: productIds.map((id) => new mongoose.Types.ObjectId(id)) } } },
    { $group: { _id: "$items.productId", quantity: { $sum: "$items.quantity" } } },
  ]);
  for (const row of rows) map.set(row._id.toString(), row.quantity);
  return map;
}

/**
 * The public online storefront reads the SAME Product catalog as the POS.
 * A product is published when it is active and its "Add to online" flag is set.
 */
export async function getStorefrontCatalog(): Promise<{
  products: StorefrontProductView[];
  categories: StorefrontCategory[];
  sources: Array<{ categoryId: string | null; category: string }>;
}> {
  const docs = await Product.find({ status: "active", addToOnline: true })
    .sort({ createdAt: -1 })
    .populate<{ categoryId: { _id: mongoose.Types.ObjectId; name: string } | null }>("categoryId", "name")
    .select("name description sellingPrice costPrice categoryId createdAt")
    .lean();

  const ids = docs.map((p) => p._id.toString());
  const [stockMap, reservedMap] = await Promise.all([
    getStockForProducts(ids, null),
    getReservedOnlineQuantities(ids),
  ]);

  const sources = docs.map((p) => {
    const category = p.categoryId as unknown as { _id: mongoose.Types.ObjectId; name: string } | null;
    return {
      categoryId: category?._id ? category._id.toString() : null,
      category: category?.name ?? "General",
    };
  });

  const categories = await resolveStorefrontCategories(sources);

  const products: StorefrontProductView[] = docs.map((p, index) => {
    const id = p._id.toString();
    const stock = Math.max(0, (stockMap.get(id) ?? 0) - (reservedMap.get(id) ?? 0));
    const source = sources[index];
    return {
      id,
      name: p.name,
      slug: `${slugifyCategory(p.name) || "product"}-${id.slice(-6)}`,
      description: p.description ?? "",
      price: p.sellingPrice ?? 0,
      compareAtPrice: 0,
      accent: accentForName(p.name),
      imageUrl: "",
      category: source.category,
      categoryKey: categoryKeyFor(source),
      stock,
      inStock: stock > 0,
      featured: false,
    };
  });

  return { products, categories, sources };
}
