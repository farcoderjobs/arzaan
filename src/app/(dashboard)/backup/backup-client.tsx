"use client";

import { useState } from "react";
import Link from "next/link";
import { Button, FormField, Input, PageHeader, Select } from "@/components/ui";
import { success, error, warning } from "@/utils/toast";
import { apiErrorMessage } from "@/lib/api";

type RestoreResult = {
  mode: string;
  totalDocs: number;
  collections: Array<{ name: string; count: number }>;
  backupCreatedAt: string;
  syncMessage: string;
};

export function BackupClient() {
  const [downloading, setDownloading] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [password, setPassword] = useState("");
  const [mode, setMode] = useState<"replace" | "merge">("replace");
  const [resync, setResync] = useState(true);
  const [restoring, setRestoring] = useState(false);
  const [result, setResult] = useState<RestoreResult | null>(null);

  const downloadBackup = async () => {
    setDownloading(true);
    try {
      const res = await fetch("/api/backup/export", { cache: "no-store" });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        error("Backup failed", apiErrorMessage(body, "Could not create the backup"));
        return;
      }
      const blob = await res.blob();
      const disposition = res.headers.get("Content-Disposition") ?? "";
      const match = /filename="?([^";]+)"?/i.exec(disposition);
      const fileName = match?.[1] ?? `pos-backup-${new Date().toISOString().slice(0, 10)}.jsonl.gz`;
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = fileName;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      success("Backup downloaded", `${fileName} is saved on this computer. Copy it to the offline PC.`);
    } catch {
      error("Backup failed", "Could not reach the local server");
    } finally {
      setDownloading(false);
    }
  };

  const restore = async () => {
    if (!file) {
      warning("File required", "Choose a backup file first");
      return;
    }
    if (!password) {
      warning("Password required", "Enter your admin password to confirm");
      return;
    }
    const confirmed = window.confirm(
      mode === "replace"
        ? "Replace mode deletes the current data for every collection in the file before inserting the backup. Continue?"
        : "Merge mode keeps existing records and overwrites matching ones from the backup. Continue?"
    );
    if (!confirmed) return;
    setRestoring(true);
    setResult(null);
    try {
      const form = new FormData();
      form.append("file", file);
      form.append("password", password);
      form.append("mode", mode);
      form.append("resync", resync ? "true" : "false");
      const res = await fetch("/api/backup/import", { method: "POST", body: form });
      const data = await res.json();
      if (!res.ok) {
        error("Restore failed", apiErrorMessage(data, "Could not restore the backup"));
        return;
      }
      setResult(data.data as RestoreResult);
      setPassword("");
      success("Backup restored", `${data.data.totalDocs} document(s) loaded`);
    } catch {
      error("Restore failed", "Could not reach the local server");
    } finally {
      setRestoring(false);
    }
  };

  return (
    <div>
      <PageHeader
        title="Backup"
        description="Save the database to one file on this computer and move it to the offline PC. You can upload a backup file here to restore it on the online or offline computer."
      />

      <div className="grid gap-5 lg:grid-cols-2">
        <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
          <h2 className="text-base font-semibold text-slate-900">Download backup</h2>
          <p className="mt-1 text-sm text-slate-500">
            This file holds every business collection in the local database: products, stock, sales,
            customers, suppliers, purchases, staff, settings and logs. Copy it to a USB drive or the
            offline computer.
          </p>
          <p className="mt-2 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-700">
            The file contains business and login data. Keep it safe and do not share it.
          </p>
          <Button className="mt-4" loading={downloading} onClick={() => void downloadBackup()} data-testid="download-backup">
            Download backup file
          </Button>
        </section>

        <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
          <h2 className="text-base font-semibold text-slate-900">Upload and restore</h2>
          <p className="mt-1 text-sm text-slate-500">
            Upload a backup file to put its data into this database. Restoring an old file can undo
            later sales, so check the date inside the file first.
          </p>
          <div className="mt-4 space-y-3">
            <FormField label="Backup file" required>
              <Input
                type="file"
                accept=".gz,.jsonl,.json"
                onChange={(e) => setFile(e.target.files?.[0] ?? null)}
                data-testid="backup-file"
              />
            </FormField>
            <FormField label="Admin password" required hint="Required to confirm the restore">
              <Input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="current-password"
                data-testid="backup-password"
              />
            </FormField>
            <FormField label="Restore mode">
              <Select
                value={mode}
                onChange={(v) => setMode(v as "replace" | "merge")}
                options={[
                  { value: "replace", label: "Replace (delete current data and insert the backup)" },
                  { value: "merge", label: "Merge (keep data, overwrite matching records)" },
                ]}
              />
            </FormField>
            <label className="flex items-start gap-2 text-sm text-slate-600">
              <input
                type="checkbox"
                checked={resync}
                onChange={(e) => setResync(e.target.checked)}
                className="mt-0.5 h-4 w-4 rounded border-slate-300 text-blue-600"
              />
              <span>
                Sync with the online database after restore
                <span className="block text-xs text-slate-400">
                  Re-pushes every document so both the local and online databases match.
                </span>
              </span>
            </label>
            <Button loading={restoring} onClick={() => void restore()} data-testid="restore-backup">
              Restore backup
            </Button>
          </div>

          {result && (
            <div className="mt-4 rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-800">
              <p className="font-semibold">
                Backup restored ({result.mode}) — {result.totalDocs} document(s) in {result.collections.length} collection(s)
              </p>
              <p className="mt-1 text-xs text-emerald-700">
                Backup date: {new Date(result.backupCreatedAt).toLocaleString()}
              </p>
              {result.syncMessage && <p className="mt-1 text-xs text-emerald-700">{result.syncMessage}</p>}
              <Link href="/sync" className="mt-2 inline-block text-xs font-semibold underline">
                Open Sync Center
              </Link>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
