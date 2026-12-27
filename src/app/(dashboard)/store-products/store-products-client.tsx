"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Button, EmptyState, PageHeader, SearchInput } from "@/components/ui";
import { money } from "@/lib/currency";
import { success, error as toastError } from "@/utils/toast";
import { apiErrorMessage } from "@/lib/api";
import { cn } from "@/utils/classname";

interface StoreProductRow {
  id: string;
  name: string;
  sku: string;
  description: string;
  price: number;
  category: string;
  stock: number;
  status: "active" | "inactive";
  addToOnline: boolean;
}

/**
 * Online store catalog is the SAME list as Products.
 * Check "Add to online" here or in the Products form; active + checked products
 * appear on the public storefront.
 */
export function StoreProductsClient() {
  const [rows, setRows] = useState<StoreProductRow[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [actionId, setActionId] = useState<string | null>(null);

  const perPage = 20;

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams({ page: String(page), perPage: String(perPage) });
      if (search.trim()) params.set("search", search.trim());
      const res = await fetch(`/api/store/admin?${params}`);
      if (!res.ok) throw new Error();
      const data = await res.json();
      setRows(data.products ?? []);
      setTotal(data.total ?? 0);
      setTotalPages(data.totalPages ?? 1);
    } catch {
      toastError("Error", "Failed to load products");
    } finally {
      setLoading(false);
    }
  }, [page, search]);

  useEffect(() => {
    const t = setTimeout(() => void load(), 250);
    return () => clearTimeout(t);
  }, [load]);

  const toggleOnline = async (row: StoreProductRow, addToOnline: boolean) => {
    setActionId(row.id);
    try {
      const res = await fetch("/api/store/admin", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: row.id, addToOnline }),
      });
      const data = await res.json();
      if (!res.ok) {
        toastError("Update failed", apiErrorMessage(data, "Could not update the product"));
        return;
      }
      success(addToOnline ? "Added to online store" : "Removed from online store", row.name);
      setRows((prev) => prev.map((r) => (r.id === row.id ? { ...r, addToOnline } : r)));
    } catch {
      toastError("Error", "Could not update the product");
    } finally {
      setActionId(null);
    }
  };

  return (
    <div>
      <PageHeader
        title="Online Store Products"
        description="These are the same products as the Products module. Tick Add to online on an active product to show it on the storefront."
        actions={
          <Link href="/products">
            <Button variant="secondary">Open Products</Button>
          </Link>
        }
      />

      <div className="mb-4 max-w-sm">
        <SearchInput
          value={search}
          onChange={(value) => {
            setSearch(value);
            setPage(1);
          }}
          placeholder="Search by product name, SKU or barcode"
        />
      </div>

      {loading ? (
        <div className="h-48 animate-pulse rounded-xl bg-slate-100" />
      ) : rows.length === 0 ? (
        <EmptyState label="No products found" />
      ) : (
        <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
          <table className="w-full min-w-[720px] text-sm">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 text-left text-xs font-semibold uppercase tracking-wider text-slate-500">
                <th className="px-4 py-3">Product</th>
                <th className="px-4 py-3">Category</th>
                <th className="px-4 py-3 text-right">Selling Price</th>
                <th className="px-4 py-3 text-right">Stock</th>
                <th className="px-4 py-3 text-center">Status</th>
                <th className="px-4 py-3 text-center">Add to Online</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {rows.map((row) => (
                <tr key={row.id}>
                  <td className="px-4 py-3">
                    <p className="font-medium text-slate-900">{row.name}</p>
                    <p className="text-xs text-slate-400">{row.sku}</p>
                  </td>
                  <td className="px-4 py-3 text-slate-600">{row.category || "General"}</td>
                  <td className="px-4 py-3 text-right font-medium">{money(row.price)}</td>
                  <td className="px-4 py-3 text-right">{row.stock}</td>
                  <td className="px-4 py-3 text-center">
                    <span
                      className={cn(
                        "rounded-full px-2 py-0.5 text-xs font-medium capitalize",
                        row.status === "active" ? "bg-green-100 text-green-700" : "bg-slate-100 text-slate-500"
                      )}
                    >
                      {row.status}
                    </span>
                  </td>
                  <td className="px-4 py-3 text-center">
                    <input
                      type="checkbox"
                      checked={row.addToOnline}
                      disabled={actionId === row.id}
                      onChange={(e) => void toggleOnline(row, e.target.checked)}
                      className="h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500/40"
                      aria-label={`Add ${row.name} to online store`}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {total > perPage && (
        <div className="mt-4 flex items-center justify-between text-sm text-slate-500">
          <span>
            Page {page} of {totalPages} · {total} products
          </span>
          <div className="flex gap-2">
            <Button size="sm" variant="secondary" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>
              Previous
            </Button>
            <Button size="sm" variant="secondary" disabled={page >= totalPages} onClick={() => setPage((p) => p + 1)}>
              Next
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
