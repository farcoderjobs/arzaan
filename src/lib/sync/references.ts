import mongoose from "mongoose";
import { Branch, PermissionModel, Role } from "@/models";

/**
 * Cross-database reference resolution.
 *
 * The shop and the center each seed their own `permissions` catalogue, so the
 * SAME permission has a different `_id` on each side. A pushed row can only
 * carry the shop's ids, and those ids mean nothing at the center:
 *
 *  - a role arrives with `permissions` pointing at documents that do not exist
 *    there → `getUserPermissions()` resolves zero permissions → every guarded
 *    API (dashboard, sync status, …) answers 403 even though the same user is
 *    fully authorized on the shop;
 *  - a user's `roleId` can point at a role that never reached the center.
 *
 * Ids therefore cannot be trusted across databases. The natural key is
 * replicated next to them and the receiving side translates:
 *
 *   roles → permission NAMES   users → role NAME (+ its permission names),
 *                                     branch CODE
 *
 * and `NATURAL_KEY_FIELD` lets the receiver treat reference rows that already
 * exist under another `_id` as the same record instead of colliding with the
 * unique indexes (`roles.name`, `permissions.name`, `branches.code`,
 * `users.email`).
 */

/** Fields that identify a reference record independently of its `_id`. */
export const NATURAL_KEY_FIELD: Record<string, string> = {
  permissions: "name",
  roles: "name",
  branches: "code",
  users: "email",
};

export type ReferenceHints = {
  /** Permission names behind a role document's `permissions` ids. */
  permissionNames?: string[];
  /** Role name behind a user document's `roleId`. */
  roleName?: string;
  /** The role's permission names, so the receiver can recreate it if missing. */
  rolePermissionNames?: string[];
  /** Branch code behind a user document's `branchId`. */
  branchCode?: string | null;
};

/** Minimal collection access the receiver needs (mongoose or a raw driver). */
export type CollectionAccess = {
  findOne(
    collection: string,
    filter: Record<string, unknown>,
    projection?: Record<string, unknown>
  ): Promise<Record<string, unknown> | null>;
  insertOne(collection: string, doc: Record<string, unknown>): Promise<void>;
};

function objectIdList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map(String).filter((id) => mongoose.Types.ObjectId.isValid(id));
}

function objectId(value: unknown): string | null {
  if (typeof value !== "string" || !mongoose.Types.ObjectId.isValid(value)) return null;
  return value;
}

async function permissionNamesByIds(ids: string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const docs = (await PermissionModel.find({ _id: { $in: ids } })
    .select("name")
    .lean()) as Array<{ _id: unknown; name?: string }>;
  const byId = new Map(docs.map((doc) => [String(doc._id), doc.name]));
  return ids
    .map((id) => byId.get(id))
    .filter((name): name is string => typeof name === "string" && name.length > 0);
}

/**
 * Shop side: reads the names behind the ids a document carries, so they can
 * travel with the push. Only `roles` and `users` hold cross-database ids that
 * access control depends on.
 */
export async function collectReferenceHints(
  collection: string,
  doc: Record<string, unknown>
): Promise<ReferenceHints | null> {
  if (collection === "roles") {
    // Always sent, even when empty: clearing a role's permissions locally must
    // clear it on the receiver too.
    return { permissionNames: await permissionNamesByIds(objectIdList(doc.permissions)) };
  }

  if (collection !== "users") return null;

  const hints: ReferenceHints = {};

  const roleId = objectId(doc.roleId);
  if (roleId) {
    const role = (await Role.findById(roleId).select("name permissions").lean()) as
      | { name?: string; permissions?: unknown }
      | null;
    if (role?.name) {
      hints.roleName = role.name;
      const names = await permissionNamesByIds(objectIdList(role.permissions));
      if (names.length > 0) hints.rolePermissionNames = names;
    }
  }

  const branchId = objectId(doc.branchId);
  if (branchId) {
    const branch = (await Branch.findById(branchId).select("code").lean()) as
      | { code?: string }
      | null;
    if (branch?.code) hints.branchCode = branch.code;
  }

  return Object.keys(hints).length > 0 ? hints : null;
}

/** Receiver side: the receiver's id for each permission name, creating it if absent. */
async function permissionIdsForNames(
  names: string[],
  access: CollectionAccess
): Promise<unknown[]> {
  const ids: unknown[] = [];
  for (const name of names) {
    const existing = await access.findOne("permissions", { name }, { _id: 1 });
    if (existing) {
      ids.push(existing._id);
      continue;
    }
    const _id = new mongoose.Types.ObjectId();
    const now = new Date();
    await access.insertOne("permissions", {
      _id,
      name,
      description: "",
      category: "",
      createdAt: now,
      updatedAt: now,
    });
    ids.push(_id);
  }
  return ids;
}

/**
 * Receiver side: rewrites a pushed `roles`/`users` document's id references to
 * the ids of the receiving database. Mutates `doc` in place.
 */
export async function resolveReferenceIds(
  collection: string,
  doc: Record<string, unknown>,
  hints: ReferenceHints | null | undefined,
  access: CollectionAccess
): Promise<void> {
  if (!hints) return;

  if (collection === "roles") {
    if (hints.permissionNames) {
      doc.permissions = await permissionIdsForNames(hints.permissionNames, access);
    }
    return;
  }

  if (collection !== "users") return;

  if (hints.roleName) {
    const role = await access.findOne("roles", { name: hints.roleName }, { _id: 1 });
    if (role) {
      doc.roleId = role._id;
    } else {
      const _id = new mongoose.Types.ObjectId();
      const now = new Date();
      await access.insertOne("roles", {
        _id,
        name: hints.roleName,
        description: "",
        isSystem: false,
        permissions: await permissionIdsForNames(hints.rolePermissionNames ?? [], access),
        createdAt: now,
        updatedAt: now,
      });
      doc.roleId = _id;
    }
  }

  if (hints.branchCode) {
    const branch = await access.findOne("branches", { code: hints.branchCode }, { _id: 1 });
    // A branch the center does not know yet keeps the shop's id: the branch row
    // itself replicates, and a dangling id is no worse than none.
    if (branch) doc.branchId = branch._id;
  }
}

/**
 * The id the pushed row must be written to. Reference collections are the same
 * record when their natural key matches, even if the two databases generated
 * different `_id`s — writing by the shop's id would hit the unique index.
 */
export async function naturalKeyTargetId(
  collection: string,
  doc: Record<string, unknown>,
  access: CollectionAccess,
  fallbackId: string
): Promise<string> {
  const field = NATURAL_KEY_FIELD[collection];
  if (!field) return fallbackId;
  const value = doc[field];
  if (typeof value !== "string" || value.trim() === "") return fallbackId;
  const existing = await access.findOne(collection, { [field]: value.trim() }, { _id: 1 });
  return existing ? String(existing._id) : fallbackId;
}
