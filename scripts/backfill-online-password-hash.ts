/**
 * Backfill: give online (center) users the missing `passwordHash`.
 *
 * Online user rows were created without a hash, so `login()` rejects them with
 * "Invalid credentials" (the schema marks the field required and the login path
 * refuses a missing hash). This sets every user document that has no
 * `passwordHash` — or has it as null/empty — to the bcrypt hash of
 * "Password", the same starting password the existing online accounts use.
 *
 * Safe to run repeatedly: only documents still missing a hash are touched, and
 * `updatedAt` is deliberately left alone so queued shop-side sync pushes are
 * not treated as stale against the center.
 *
 * Usage:
 *   npx tsx scripts/backfill-online-password-hash.ts --dry-run
 *   npx tsx scripts/backfill-online-password-hash.ts
 */
import { config as loadDotenv } from "dotenv";

loadDotenv();

const STARTER_PASSWORD = "Password";

async function main() {
  const dryRun = process.argv.includes("--dry-run");

  // MONGODB_URI is the center/online database for the deployed instance; the
  // shop's own database is MONGODB_LOCAL_URI and is left untouched here.
  const uri = process.env.MONGODB_URI;
  const dbName = process.env.MONGODB_DB_NAME ?? "";
  if (!uri) throw new Error("MONGODB_URI is not set");
  if (!dbName) throw new Error("MONGODB_DB_NAME is not set");

  const mongoose = (await import("mongoose")).default;
  const { User } = await import("../src/models");
  const { hashPassword } = await import("../src/utils/auth");

  await mongoose.connect(uri, { dbName, serverSelectionTimeoutMS: 20_000 });
  const host = (mongoose.connection.host ?? "").replace(/^[^@]*@/, "");
  console.log(`[backfill] Connected to "${dbName}" on ${host}${dryRun ? " (dry run)" : ""}`);

  const filter = {
    $or: [
      { passwordHash: { $exists: false } },
      { passwordHash: null },
      { passwordHash: "" },
    ],
  };

  const missing = await User.find(filter).select("email status").lean();
  console.log(`[backfill] users missing passwordHash: ${missing.length}`);
  for (const user of missing) {
    console.log(`  - ${user.email} (${user.status})`);
  }

  if (missing.length === 0) {
    console.log("[backfill] Nothing to do.");
  } else {
    const hash = hashPassword(STARTER_PASSWORD);
    const result = await User.updateMany(
      filter,
      { $set: { passwordHash: hash } },
      { timestamps: false }
    );
    console.log(
      dryRun
        ? `[backfill] Dry run: would set passwordHash on ${result.matchedCount} users.`
        : `[backfill] Set passwordHash on ${result.modifiedCount} users.`
    );
  }

  await mongoose.disconnect();
}

main().catch((err) => {
  console.error("[backfill] FAILED:", err);
  process.exit(1);
});
