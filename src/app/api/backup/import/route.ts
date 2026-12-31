import { NextRequest, NextResponse } from "next/server";
import { User } from "@/models";
import { connectDB } from "@/lib/mongodb";
import { requireSessionUser } from "@/lib/session";
import { hasPermission } from "@/lib/authorization";
import { PERMISSIONS } from "@/lib/permissions";
import { badRequest, forbidden, success } from "@/lib/api";
import { recordAuditLog, requestMeta } from "@/lib/audit";
import { verifyPassword } from "@/utils/auth";
import { BackupError, MAX_BACKUP_BYTES, restoreBackup } from "@/lib/backup";
import { markAllDirty, resetStuckRows } from "@/lib/sync/outbox";
import { syncNow } from "@/lib/sync/worker";

/**
 * POST /api/backup/import — uploads a backup file and restores it.
 * Admin-only (settings.manage) and the admin password is required again.
 * Supports "replace" (wipe and insert) or "merge" (upsert by _id).
 */
export async function POST(req: NextRequest) {
  try {
    await connectDB();
    const user = await requireSessionUser();
    if (!(await hasPermission(user, PERMISSIONS.settings.manage))) {
      return NextResponse.json(forbidden(), { status: 403 });
    }

    const form = await req.formData();
    const file = form.get("file");
    const password = String(form.get("password") ?? "");
    const modeRaw = String(form.get("mode") ?? "replace");
    const mode = modeRaw === "merge" ? "merge" : "replace";
    const resync = String(form.get("resync") ?? "") === "true";

    if (!(file instanceof File)) {
      return NextResponse.json(badRequest("Choose a backup file to upload"), { status: 400 });
    }
    if (file.size <= 0) {
      return NextResponse.json(badRequest("The backup file is empty"), { status: 400 });
    }
    if (file.size > MAX_BACKUP_BYTES) {
      return NextResponse.json(badRequest("The backup file is too large"), { status: 400 });
    }
    if (!password) {
      return NextResponse.json(badRequest("Enter your admin password to confirm the restore"), { status: 400 });
    }

    const account = await User.findById(user.id).select("+passwordHash").lean();
    const hash = (account as unknown as { passwordHash?: string } | null)?.passwordHash;
    if (!hash || !verifyPassword(password, hash)) {
      return NextResponse.json(badRequest("The admin password is not correct"), { status: 400 });
    }

    const buffer = Buffer.from(await file.arrayBuffer());
    let summary;
    try {
      summary = await restoreBackup(buffer, mode);
    } catch (error) {
      if (error instanceof BackupError) {
        return NextResponse.json(badRequest(error.message), { status: 400 });
      }
      throw error;
    }

    let syncMessage = "";
    if (resync) {
      try {
        await resetStuckRows();
        const marked = await markAllDirty({ userId: user.id, branchId: user.branchId });
        const run = await syncNow({ force: true, kind: "resync" });
        syncMessage = `${marked} document(s) queued. ${run.message}`;
      } catch (error) {
        syncMessage = "Sync could not run now. Open Sync Center and click Resync.";
        console.error("POST /api/backup/import resync error:", error);
      }
    }

    await recordAuditLog({
      user,
      action: "backup.import",
      entityType: "Backup",
      entityId: null,
      newValue: {
        mode,
        totalDocs: summary.totalDocs,
        collections: summary.collections.length,
        backupCreatedAt: summary.manifest.createdAt,
        backupNode: summary.manifest.node,
        resync,
      },
      note: `Backup restored (${mode}): ${summary.totalDocs} document(s) in ${summary.collections.length} collection(s)`,
      ...requestMeta(req),
    });

    return NextResponse.json(
      success(
        {
          mode: summary.mode,
          totalDocs: summary.totalDocs,
          collections: summary.collections,
          backupCreatedAt: summary.manifest.createdAt,
          syncMessage: resync ? syncMessage : "",
        },
        "Backup restored"
      )
    );
  } catch (error) {
    console.error("POST /api/backup/import error:", error);
    return NextResponse.json({ error: "Could not restore the backup" }, { status: 500 });
  }
}
