import mongoose from "mongoose";
import { EJSON } from "bson";
import { createHash } from "node:crypto";
import { gzipSync, gunzipSync } from "node:zlib";
import { connectDB } from "@/lib/mongodb";
import { SYNC_COLLECTION_PRIORITY } from "@/lib/sync/collections";

/**
 * Manual offline backup.
 *
 * Format: one gzip-compressed NDJSON file.
 *   line 1: {"__backup":{"format":"retail-pos-backup","version":1,...}}
 *   line 2..n: {"c":"collection name","d":{document in MongoDB EJSON}}
 *
 * Only business collections are exported. Sync bookkeeping and the local
 * licence document stay on the machine because they describe this installation,
 * not the business. Restoring is restricted to the same known collection list.
 */

export const BACKUP_FORMAT = "retail-pos-backup";
export const BACKUP_VERSION = 1;
export const MAX_BACKUP_BYTES = 200 * 1024 * 1024;

export type BackupCollectionInfo = { name: string; count: number };

export type BackupManifest = {
  format: typeof BACKUP_FORMAT;
  version: number;
  createdAt: string;
  dbName: string;
  node: string;
  collections: BackupCollectionInfo[];
  totalDocs: number;
  checksum: string;
};

export type ParsedBackup = {
  manifest: BackupManifest;
  docsByCollection: Map<string, Array<Record<string, unknown>>>;
};

export class BackupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BackupError";
  }
}

function allowedCollections(): Set<string> {
  return new Set(Object.keys(SYNC_COLLECTION_PRIORITY));
}

function orderedCollections(names: string[]): string[] {
  return [...names].sort(
    (a, b) => (SYNC_COLLECTION_PRIORITY[a] ?? 999) - (SYNC_COLLECTION_PRIORITY[b] ?? 999) || a.localeCompare(b)
  );
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function db() {
  if (!mongoose.connection.db) throw new BackupError("Database is not connected");
  return mongoose.connection.db;
}

/** Reads every business collection and returns a gzip backup file. */
export async function createBackup(): Promise<{
  buffer: Buffer;
  fileName: string;
  manifest: BackupManifest;
}> {
  await connectDB();
  const database = db();
  const allowed = allowedCollections();
  const existingRaw = await database.listCollections({}, { nameOnly: true }).toArray();
  const names = orderedCollections(
    existingRaw
      .map((c) => c.name)
      .filter((name) => allowed.has(name) && !name.startsWith("system."))
  );

  const dataLines: string[] = [];
  const collections: BackupCollectionInfo[] = [];
  let totalDocs = 0;
  for (const name of names) {
    const docs = await database.collection(name).find({}).toArray();
    for (const doc of docs) {
      dataLines.push(EJSON.stringify({ c: name, d: doc }, { relaxed: false }));
    }
    collections.push({ name, count: docs.length });
    totalDocs += docs.length;
  }

  const dataText = dataLines.join("\n");
  const manifest: BackupManifest = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    createdAt: new Date().toISOString(),
    dbName: database.databaseName,
    node: process.env.SYNC_NODE_ID || "local",
    collections,
    totalDocs,
    checksum: sha256(dataText),
  };

  const content = `${EJSON.stringify({ __backup: manifest }, { relaxed: false })}\n${dataText}${dataText ? "\n" : ""}`;
  const stamp = manifest.createdAt.replace(/[:.]/g, "-");
  return {
    buffer: gzipSync(Buffer.from(content, "utf8")),
    fileName: `pos-backup-${stamp}.jsonl.gz`,
    manifest,
  };
}

/** Decompresses and validates a backup file (format, version, checksum, counts). */
export function parseBackup(buffer: Buffer): ParsedBackup {
  let text: string;
  try {
    text = gunzipSync(buffer).toString("utf8");
  } catch {
    throw new BackupError("This file is not a valid backup file (it could not be decompressed)");
  }
  const lines = text.split("\n").filter((line) => line.length > 0);
  if (lines.length === 0) throw new BackupError("The backup file is empty");

  let header: { __backup?: BackupManifest };
  try {
    header = EJSON.parse(lines[0], { relaxed: false }) as { __backup?: BackupManifest };
  } catch {
    throw new BackupError("The backup header is unreadable");
  }
  const manifest = header.__backup;
  if (!manifest || manifest.format !== BACKUP_FORMAT) {
    throw new BackupError("This file is not a Retail POS backup");
  }
  if (manifest.version !== BACKUP_VERSION) {
    throw new BackupError(`Unsupported backup version ${manifest.version} (this app reads version ${BACKUP_VERSION})`);
  }

  const dataLines = lines.slice(1);
  if (sha256(dataLines.join("\n")) !== manifest.checksum) {
    throw new BackupError("The backup file is corrupted or incomplete (checksum mismatch)");
  }

  const allowed = allowedCollections();
  const docsByCollection = new Map<string, Array<Record<string, unknown>>>();
  for (const line of dataLines) {
    let row: { c?: string; d?: Record<string, unknown> };
    try {
      row = EJSON.parse(line, { relaxed: false }) as { c?: string; d?: Record<string, unknown> };
    } catch {
      throw new BackupError("A data row in the backup file is unreadable");
    }
    if (!row.c || !row.d || typeof row.d !== "object") {
      throw new BackupError("A data row in the backup file is missing its collection");
    }
    if (!allowed.has(row.c)) {
      throw new BackupError(`Collection "${row.c}" is not allowed in a backup`);
    }
    const list = docsByCollection.get(row.c) ?? [];
    list.push(row.d);
    docsByCollection.set(row.c, list);
  }

  const declared = new Map(manifest.collections.map((c) => [c.name, c.count]));
  for (const [name, docs] of docsByCollection) {
    if (declared.get(name) !== docs.length) {
      throw new BackupError(`The backup count for "${name}" does not match the file`);
    }
  }

  return { manifest, docsByCollection };
}

export type RestoreSummary = {
  mode: "replace" | "merge";
  totalDocs: number;
  collections: Array<{ name: string; count: number }>;
  manifest: BackupManifest;
};

/** Restores a validated backup into the configured database. */
export async function restoreBackup(
  buffer: Buffer,
  mode: "replace" | "merge" = "replace"
): Promise<RestoreSummary> {
  const parsed = parseBackup(buffer);
  await connectDB();
  const database = db();
  const names = orderedCollections([...parsed.docsByCollection.keys()]);
  const collections: Array<{ name: string; count: number }> = [];
  let totalDocs = 0;

  for (const name of names) {
    const docs = parsed.docsByCollection.get(name) ?? [];
    const collection = database.collection(name);
    if (mode === "replace") {
      await collection.deleteMany({});
      for (let i = 0; i < docs.length; i += 500) {
        const chunk = docs.slice(i, i + 500);
        if (chunk.length > 0) await collection.insertMany(chunk, { ordered: true });
      }
    } else {
      for (let i = 0; i < docs.length; i += 500) {
        const chunk = docs.slice(i, i + 500).filter((doc) => doc._id !== undefined);
        if (chunk.length > 0) {
          const ops = chunk.map((doc) => ({
            replaceOne: { filter: { _id: doc._id }, replacement: doc, upsert: true },
          }));
          await collection.bulkWrite(
            ops as unknown as Parameters<typeof collection.bulkWrite>[0],
            { ordered: false }
          );
        }
      }
    }
    collections.push({ name, count: docs.length });
    totalDocs += docs.length;
  }

  return { mode, totalDocs, collections, manifest: parsed.manifest };
}
