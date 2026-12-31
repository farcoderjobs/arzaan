import { Metadata } from "next";
import { redirect } from "next/navigation";
import { requireSessionUser } from "@/lib/session";
import { hasPermission } from "@/lib/authorization";
import { PERMISSIONS } from "@/lib/permissions";
import { BackupClient } from "./backup-client";

export const metadata: Metadata = { title: "Backup" };

export default async function BackupPage() {
  const user = await requireSessionUser();
  if (!(await hasPermission(user, PERMISSIONS.settings.manage))) {
    redirect("/dashboard");
  }
  return <BackupClient />;
}
