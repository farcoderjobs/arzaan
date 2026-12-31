import { Metadata } from "next";
import { redirect } from "next/navigation";
import { requireSessionUser } from "@/lib/session";
import { hasPermission } from "@/lib/authorization";
import { PERMISSIONS } from "@/lib/permissions";
import { DiscountApprovalsClient } from "./discount-approvals-client";

export const metadata: Metadata = { title: "Discount Approvals" };

export default async function DiscountApprovalsPage() {
  const user = await requireSessionUser();
  if (!(await hasPermission(user, PERMISSIONS.sales.approveDiscount))) {
    redirect("/dashboard");
  }
  return <DiscountApprovalsClient />;
}
