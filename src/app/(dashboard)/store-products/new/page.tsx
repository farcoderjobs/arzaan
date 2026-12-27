import { redirect } from "next/navigation";

/** Online products are created in the Products module (same catalog). */
export default function NewStoreProductPage() {
  redirect("/products");
}
