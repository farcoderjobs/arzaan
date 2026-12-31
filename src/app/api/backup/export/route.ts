import { NextRequest, NextResponse } from "next/server";
import { requireSessionUser } from "@/lib/session";
import { hasPermission } from "@/lib/authorization";
import { PERMISSIONS } from "@/lib/permissions";
import { forbidden } from "@/lib/api";
import { recordAuditLog, requestMeta } from "@/lib/audit";
import { createBackup } from "@/lib/backup";

/**
 * GET /api/backup/export — downloads the whole local database as one
 * compressed backup file. Admin-only (settings.manage).
 */
export async function GET(req: NextRequest) {
  try {
    const user = await requireSessionUser();
    if (!(await hasPermission(user, PERMISSIONS.settings.manage))) {
      return NextResponse.json(forbidden(), { status: 403 });
    }

    const { buffer, fileName, manifest } = await createBackup();

    await recordAuditLog({
      user,
      action: "backup.export",
      entityType: "Backup",
      entityId: null,
      newValue: {
        fileName,
        totalDocs: manifest.totalDocs,
        collections: manifest.collections.length,
        checksum: manifest.checksum,
      },
      note: `Backup exported: ${manifest.totalDocs} document(s) in ${manifest.collections.length} collection(s)`,
      ...requestMeta(req),
    });

    return new Response(new Uint8Array(buffer), {
      status: 200,
      headers: {
        "Content-Type": "application/gzip",
        "Content-Disposition": `attachment; filename="${fileName}"`,
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    console.error("GET /api/backup/export error:", error);
    return NextResponse.json({ error: "Could not create the backup" }, { status: 500 });
  }
}
