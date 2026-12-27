import { Metadata } from "next";
import { requireSessionUser } from "@/lib/session";
import { ProductsClient } from "./products-client";
import { Product } from "@/models";

export const metadata: Metadata = { title: "Products" };

export default async function ProductsPage() {
  const user = await requireSessionUser();
  const canCreate = user.permissions.includes("products.create");
  const canDelete = user.permissions.includes("products.delete");

  return <ProductsClient user={user} canCreate={canCreate} canDelete={canDelete} />;
}
