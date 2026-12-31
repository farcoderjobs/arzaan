"use client";

import { useCallback, useEffect, useState } from "react";
import { Button, PageHeader } from "@/components/ui";
import { success, error } from "@/utils/toast";
import { apiErrorMessage } from "@/lib/api";
import { money, currencySymbol } from "@/lib/currency";
import { cn } from "@/utils/classname";
import type { DiscountApprovalDto } from "@/lib/discount-approval";

/**
 * Admin/manager inbox for POS discount requests. Each pending request shows the
 * frozen cart with prices and costs; the approver sets the discount to allow
 * (or rejects). The POS picks the decision up and brings the session back.
 */
export function DiscountApprovalsClient() {
  const [requests, setRequests] = useState<DiscountApprovalDto[]>([]);
  const [recent, setRecent] = useState<DiscountApprovalDto[]>([]);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/pos/discount-requests?scope=pending", { cache: "no-store" });
      if (!res.ok) {
        setLoading(false);
        return;
      }
      const data = await res.json();
      setRequests(data.requests ?? []);
      setRecent(data.recent ?? []);
    } catch {
      // Keep the last list if the local server hiccups.
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const initial = setTimeout(() => void load(), 0);
    const timer = setInterval(() => void load(), 8000);
    return () => {
      clearTimeout(initial);
      clearInterval(timer);
    };
  }, [load]);

  return (
    <div>
      <PageHeader
        title="Discount Approvals"
        description="POS sessions waiting for a straight-discount decision. Approve with the discount you allow; the session returns to the till and the cashier completes the sale."
        badge={requests.length > 0 ? `${requests.length} pending` : undefined}
      />

      {loading ? (
        <p className="text-sm text-slate-400">Loading…</p>
      ) : requests.length === 0 ? (
        <div className="rounded-2xl border border-slate-200 bg-white p-8 text-center text-sm text-slate-400">
          No pending discount requests.
        </div>
      ) : (
        <div className="space-y-4">
          {requests.map((request) => (
            <RequestCard
              key={request._id}
              request={request}
              onDone={(message) => {
                success("Request updated", message);
                void load();
              }}
            />
          ))}
        </div>
      )}

      {recent.length > 0 && (
        <div className="mt-8">
          <h2 className="mb-2 text-sm font-semibold text-slate-700">Recent decisions</h2>
          <ul className="divide-y divide-slate-100 rounded-2xl border border-slate-200 bg-white">
            {recent.map((item) => (
              <li key={item._id} className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-sm">
                <span className="text-slate-700">
                  {item.cashierName || "Cashier"} — {item.items.length} item(s), requested{" "}
                  {item.requestedDiscountType === "percent"
                    ? `${item.requestedDiscount}%`
                    : money(item.requestedDiscount)}
                </span>
                <span
                  className={cn(
                    "rounded-full px-2 py-0.5 text-xs font-semibold capitalize",
                    item.status === "approved" && "bg-emerald-100 text-emerald-700",
                    item.status === "used" && "bg-blue-100 text-blue-700",
                    item.status === "rejected" && "bg-red-100 text-red-700",
                    item.status === "expired" && "bg-slate-100 text-slate-600"
                  )}
                >
                  {item.status}
                  {item.decidedByName ? ` · ${item.decidedByName}` : ""}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function RequestCard({
  request,
  onDone,
}: {
  request: DiscountApprovalDto;
  onDone: (message: string) => void;
}) {
  const [discount, setDiscount] = useState(String(request.requestedDiscount));
  const [discountType, setDiscountType] = useState<"amount" | "percent">(request.requestedDiscountType);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState<"approve" | "reject" | null>(null);

  const submit = async (action: "approve" | "reject") => {
    const value = Number(discount) || 0;
    if (action === "approve") {
      if (value < 0) {
        error("Invalid discount", "Enter a valid discount value");
        return;
      }
      if (discountType === "percent" && value > 100) {
        error("Invalid discount", "A percentage discount cannot exceed 100%");
        return;
      }
    }
    setBusy(action);
    try {
      const res = await fetch(`/api/pos/discount-requests/${request._id}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          action === "approve"
            ? { action, discount: value, discountType, note: note.trim() }
            : { action, note: note.trim() }
        ),
      });
      const data = await res.json();
      if (!res.ok) {
        error("Could not update request", apiErrorMessage(data, "Request failed"));
        return;
      }
      onDone(
        action === "approve"
          ? `Approved for ${request.cashierName || "the cashier"}`
          : `Rejected for ${request.cashierName || "the cashier"}`
      );
    } catch {
      error("Not saved", "Could not reach the local server");
    } finally {
      setBusy(null);
    }
  };

  const requestedLabel =
    request.requestedDiscountType === "percent"
      ? `${request.requestedDiscount}%`
      : money(request.requestedDiscount);

  return (
    <div className="rounded-2xl border border-slate-200 bg-white shadow-sm" data-testid={`discount-request-${request._id}`}>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-4 py-3">
        <div>
          <p className="text-sm font-semibold text-slate-900">
            {request.cashierName || "Cashier"} requested{" "}
            <span className="text-blue-700">{requestedLabel}</span> off
          </p>
          <p className="text-xs text-slate-500">
            {new Date(request.createdAt).toLocaleString()}
            {request.customerName ? ` · Customer: ${request.customerName}` : " · Walk-in"}
            {request.reason ? ` · Reason: ${request.reason}` : ""}
          </p>
        </div>
        {request.belowCost && (
          <span className="rounded-full bg-red-100 px-2.5 py-0.5 text-xs font-semibold text-red-700">
            Below cost
          </span>
        )}
      </div>

      <div className="overflow-x-auto">
        <table className="w-full min-w-[520px] text-xs">
          <thead className="bg-slate-50 uppercase text-slate-500">
            <tr>
              <th className="px-4 py-2 text-left">Item</th>
              <th className="px-3 py-2 text-right">Qty</th>
              <th className="px-3 py-2 text-right">Price</th>
              <th className="px-3 py-2 text-right">Cost</th>
              <th className="px-3 py-2 text-right">After discount / unit</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {request.items.map((item, i) => {
              const gross = item.unitPrice * item.quantity;
              const manual =
                item.unitDiscountType === "percent"
                  ? (gross * Math.min(100, item.unitDiscount)) / 100
                  : Math.min(gross, item.unitDiscount);
              const offer = (gross * Math.min(100, item.offerPercent)) / 100;
              const lineNet = Math.max(0, gross - manual - offer);
              const saleDiscountAmount =
                request.requestedDiscountType === "percent"
                  ? (request.subtotal * Math.min(100, request.requestedDiscount)) / 100
                  : Math.min(request.subtotal, request.requestedDiscount);
              const share = request.subtotal > 0 ? (saleDiscountAmount * lineNet) / request.subtotal : 0;
              const unitAfter = item.quantity > 0 ? (lineNet - share) / item.quantity : 0;
              const below = item.costPrice > 0 && unitAfter < item.costPrice - 0.005;
              return (
                <tr key={`${item.productId ?? item.name}-${i}`}>
                  <td className="px-4 py-2">
                    <span className="font-medium text-slate-900">{item.name}</span>
                    {item.flavour && <span className="ms-1 text-slate-400">({item.flavour})</span>}
                    <span className="ms-1 rounded bg-slate-100 px-1 py-0.5 text-[10px] uppercase text-slate-500">
                      {item.pricingMode}
                    </span>
                  </td>
                  <td className="px-3 py-2 text-right">{item.quantity}</td>
                  <td className="px-3 py-2 text-right">{money(item.unitPrice)}</td>
                  <td className="px-3 py-2 text-right">{item.costPrice > 0 ? money(item.costPrice) : "—"}</td>
                  <td className={cn("px-3 py-2 text-right font-semibold", below ? "text-red-600" : "text-slate-700")}>
                    {money(unitAfter)}
                    {below && <span className="ms-1 text-[10px] uppercase">below cost</span>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className="grid gap-3 border-t border-slate-100 px-4 py-3 sm:grid-cols-[1fr_auto] sm:items-end">
        <div className="flex flex-wrap items-end gap-2">
          <label className="text-xs text-slate-500">
            <span className="mb-1 block font-medium text-slate-600">Allow discount</span>
            <div className="flex items-center gap-1">
              <input
                type="number"
                min="0"
                step="0.01"
                value={discount}
                onChange={(e) => setDiscount(e.target.value)}
                data-testid="approve-discount-value"
                className="w-24 rounded-lg border border-slate-300 px-2 py-1.5 text-right text-sm focus:border-blue-500 focus:outline-none"
              />
              <select
                value={discountType}
                onChange={(e) => setDiscountType(e.target.value as "amount" | "percent")}
                className="rounded-lg border border-slate-300 px-1.5 py-1.5 text-sm focus:border-blue-500 focus:outline-none"
              >
                <option value="amount">{currencySymbol()}</option>
                <option value="percent">%</option>
              </select>
            </div>
          </label>
          <label className="min-w-[180px] flex-1 text-xs text-slate-500">
            <span className="mb-1 block font-medium text-slate-600">Note (optional)</span>
            <input
              type="text"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="Message to the cashier"
              className="w-full rounded-lg border border-slate-300 px-2 py-1.5 text-sm focus:border-blue-500 focus:outline-none"
            />
          </label>
        </div>
        <div className="flex gap-2">
          <Button variant="secondary" loading={busy === "reject"} disabled={busy !== null} onClick={() => void submit("reject")}>
            Reject
          </Button>
          <Button loading={busy === "approve"} disabled={busy !== null} onClick={() => void submit("approve")}>
            Approve
          </Button>
        </div>
      </div>
    </div>
  );
}
