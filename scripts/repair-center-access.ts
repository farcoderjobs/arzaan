/**
 * Repairs access on the CENTER (online) database.
 *
 * Two kinds of rows arrive from a shop node with the shop's own ObjectIds and
 * end up unusable, because the center's `permissions` documents have different
 * `_id`s than the shop's:
 *
 *  1. roles created in the shop UI carry `permissions` arrays whose ids do not
 *     exist at the center → the role resolves to zero permissions → the sidebar
 *     shows "No data" and every permission-guarded API answers 403.
 *  2. users carry a `roleId` that never reached the center at all → same result.
 *
 * This script rebuilds the known shop-created roles' permission arrays by NAME
 * and re-points the users whose role is missing at a real center role. It never
 * touches passwords, branches or status.
 *
 * Usage:
 *   npx tsx scripts/repair-center-access.ts            # dry run, prints the plan
 *   npx tsx scripts/repair-center-access.ts --apply    # writes the changes
 */
import { config as loadDotenv } from "dotenv";
import mongoose from "mongoose";

loadDotenv();

/** Permission names for the roles that were created in the shop's Roles screen. */
const ROLE_PERMISSIONS_BY_NAME: Record<string, string[]> = {
  "Warehouse Manager": [
    "dashboard.view",
    "products.view",
    "products.update",
    "categories.view",
    "inventory.view",
    "inventory.adjust",
    "inventory.count",
    "transfers.view",
    "transfers.create",
    "transfers.dispatch",
    "transfers.receive",
    "transfers.cancel",
    "suppliers.view",
    "reports.inventory",
  ],
  "Inventory Officer": [
    "dashboard.view",
    "products.view",
    "inventory.view",
    "inventory.count",
    "transfers.view",
    "transfers.receive",
  ],
  "Sales Person": [
    "dashboard.view",
    "products.view",
    "departments.view",
    "sales.view",
    "sales.create",
    "sales.cancel",
    "sales.refund",
    "sales.discount",
    "bonus.view",
    "bonus.redeem",
    "employee_purchases.view",
    "employee_purchases.process",
    "employee_purchases.apply_benefit",
    "customers.view",
    "customers.payment",
    "cash_register.view",
    "cash_register.open",
    "cash_register.close",
  ],
  "Social Media Manager": [
    "dashboard.view",
    "store.view",
    "store.manage",
    "store.orders",
    "reports.store",
    "reports.sales",
    "reports.products",
  ],
};

/**
 * Accounts whose `roleId` points at a role that does not exist at the center.
 * The original role names are gone with the shop documents, so each account is
 * mapped to the closest center role instead of being left without access.
 */
const USER_ROLE_BY_EMAIL: Record<string, string> = {
  "admin@pos.local": "SuperAdmin",
  "ab.karim.tahsin@gmail.com": "Manager",
  "kareem@gmail.com": "Manager",
  "cashier@pos.local": "Cashier",
  "salar@gmail.com": "Cashier",
  "ahmad@gmail.com": "Cashier",
  "shahzad.amiri1383@gmail.com": "Manager",
  "razaq@gmail.com": "Manager",
};

async function main() {
  const apply = process.argv.includes("--apply");
  const uri = (process.env.MONGODB_URI ?? "").trim();
  if (!uri) throw new Error("MONGODB_URI is not set");

  const conn = await mongoose
    .createConnection(uri, { dbName: process.env.MONGODB_DB_NAME ?? undefined })
    .asPromise();

  try {
    const db = conn.db!;
    const permissions = await db.collection("permissions").find({}).project({ _id: 1, name: 1 }).toArray();
    const idByName = new Map<string, string>(permissions.map((p) => [String(p.name), String(p._id)]));
    const nameById = new Map<string, string>(permissions.map((p) => [String(p._id), String(p.name)]));

    const roles = await db.collection("roles").find({}).toArray();
    const roleByName = new Map<string, (typeof roles)[number]>(roles.map((r) => [String(r.name), r]));

    console.log(apply ? "APPLYING" : "DRY RUN — nothing will be written");
    console.log(`center permissions=${permissions.length} roles=${roles.length}\n`);

    // 1. Roles whose permission references do not resolve.
    let roleChanges = 0;
    for (const [roleName, permissionNames] of Object.entries(ROLE_PERMISSIONS_BY_NAME)) {
      const role = roleByName.get(roleName);
      if (!role) {
        console.log(`role ${roleName}: not present at the center — skipped`);
        continue;
      }
      const current = ((role.permissions ?? []) as unknown[]).map(String);
      const resolved = current.filter((id) => nameById.has(id));
      if (resolved.length > 0) {
        console.log(`role ${roleName}: already resolves ${resolved.length} permissions — skipped`);
        continue;
      }
      const missingNames = permissionNames.filter((n) => !idByName.has(n));
      if (missingNames.length > 0) throw new Error(`unknown permission names for ${roleName}: ${missingNames.join(", ")}`);
      const ids = permissionNames.map((n) => new mongoose.Types.ObjectId(idByName.get(n)!));
      console.log(`role ${roleName}: ${current.length} dangling refs -> ${ids.length} permissions (${permissionNames.join(", ")})`);
      if (apply) await db.collection("roles").updateOne({ _id: role._id }, { $set: { permissions: ids } });
      roleChanges += 1;
    }

    // 2. Users whose roleId does not resolve to a center role.
    const users = await db.collection("users").find({}).toArray();
    let userChanges = 0;
    for (const user of users) {
      const roleId = user.roleId ? String(user.roleId) : "";
      const role = roles.find((r) => String(r._id) === roleId);
      const currentResolved = role ? ((role.permissions ?? []) as unknown[]).map(String).filter((id) => nameById.has(id)).length : 0;
      if (role && currentResolved > 0) continue;

      const email = String(user.email);
      if (role && currentResolved === 0) {
        console.log(`user ${email}: keeps repaired role "${String(role.name)}"`);
        continue;
      }
      const targetName = USER_ROLE_BY_EMAIL[email];
      if (!targetName) {
        console.log(`user ${email}: role missing and no mapping — left untouched, needs a decision`);
        continue;
      }
      const target = roleByName.get(targetName);
      if (!target) throw new Error(`center role "${targetName}" not found (needed by ${email})`);
      console.log(`user ${email}: role ${roleId ? roleId.slice(-6) + " (missing)" : "unset"} -> ${targetName}`);
      if (apply) await db.collection("users").updateOne({ _id: user._id }, { $set: { roleId: target._id } });
      userChanges += 1;
    }

    console.log(`\n${apply ? "changed" : "would change"}: ${roleChanges} roles, ${userChanges} users`);
    if (!apply) console.log("run again with --apply to write these changes");

    if (apply) {
      // Re-verify: every active user must resolve at least one permission.
      const freshRoles = await db.collection("roles").find({}).toArray();
      const byId = new Map(freshRoles.map((r) => [String(r._id), r]));
      const freshUsers = await db.collection("users").find({}).toArray();
      let broken = 0;
      for (const user of freshUsers) {
        const role = byId.get(String(user.roleId ?? ""));
        const count = role ? ((role.permissions ?? []) as unknown[]).map(String).filter((id) => nameById.has(id)).length : 0;
        if (count === 0) {
          broken += 1;
          console.log(`STILL BROKEN: ${String(user.email)}`);
        }
      }
      console.log(`\nverification: ${freshUsers.length - broken}/${freshUsers.length} users resolve permissions`);
    }
  } finally {
    await conn.close();
  }
}

main().catch((error) => {
  console.error("FAILED:", error instanceof Error ? error.message : error);
  process.exit(1);
});
