import { randomUUID } from "node:crypto";
import type { Hono } from "hono";
import { and, asc, eq } from "drizzle-orm";
import { z } from "zod";
import { schema, type OrgOpsDrizzleDb } from "@orgops/db";
import type { AccessControl, RequestUser } from "./access";

export const DEFAULT_SIDEBAR_GROUP_ORDER = [
  "pinned",
  "recents",
  "folders",
  "direct",
  "channels",
  "shared",
] as const;

export type SidebarGroupKey = (typeof DEFAULT_SIDEBAR_GROUP_ORDER)[number];

const ALLOWED_GROUP_KEYS = new Set<string>(DEFAULT_SIDEBAR_GROUP_ORDER);

type SidebarRoutesDeps = {
  orm: OrgOpsDrizzleDb;
  access: AccessControl;
  jsonResponse: (c: any, data: unknown, status?: number) => Response;
  requireAuth: (c: any, next: any) => Response | Promise<Response | void> | void;
};

function normalizeGroupOrder(raw: unknown): SidebarGroupKey[] {
  const input = Array.isArray(raw) ? raw : [];
  const seen = new Set<string>();
  const result: SidebarGroupKey[] = [];
  for (const item of input) {
    if (typeof item === "string" && ALLOWED_GROUP_KEYS.has(item) && !seen.has(item)) {
      seen.add(item);
      result.push(item as SidebarGroupKey);
    }
  }
  for (const fallback of DEFAULT_SIDEBAR_GROUP_ORDER) {
    if (!seen.has(fallback)) result.push(fallback);
  }
  return result;
}

function parseJsonStringArray(raw: string | null | undefined, maxItems = 200): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const entry of parsed) {
      if (typeof entry === "string" && entry.trim() && !seen.has(entry.trim())) {
        seen.add(entry.trim());
        out.push(entry.trim());
        if (out.length >= maxItems) break;
      }
    }
    return out;
  } catch {
    return [];
  }
}

function parseCollapsedGroups(raw: string | null | undefined): Record<string, boolean> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, boolean> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === "boolean") out[key] = value;
    }
    return out;
  } catch {
    return {};
  }
}

function requireHumanId(user: RequestUser | undefined): string | null {
  if (!user || user.username === "runner" || !user.id) return null;
  return user.id;
}

const createFolderSchema = z.object({
  name: z.string().trim().min(1).max(80),
  parentFolderId: z.string().trim().min(1).nullable().optional(),
  pinned: z.boolean().optional(),
  sortOrder: z.number().int().min(0).max(100000).optional(),
});

const updateFolderSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  parentFolderId: z.string().trim().min(1).nullable().optional(),
  pinned: z.boolean().optional(),
  sortOrder: z.number().int().min(0).max(100000).optional(),
  collapsed: z.boolean().optional(),
});

const assignFolderChannelSchema = z.object({
  channelId: z.string().trim().min(1),
  folderId: z.string().trim().min(1).nullable(),
  sortOrder: z.number().int().min(0).max(100000).optional(),
});

const updatePreferencesSchema = z.object({
  groupOrder: z.array(z.string()).optional(),
  collapsedGroups: z.record(z.string(), z.boolean()).optional(),
  pinnedChannelIds: z.array(z.string().trim().min(1)).max(200).optional(),
  recentChannelIds: z.array(z.string().trim().min(1)).max(50).optional(),
});

export function registerSidebarRoutes(app: Hono, deps: SidebarRoutesDeps) {
  const { orm, access, jsonResponse, requireAuth } = deps;

  function wouldCreateCycle(
    humanId: string,
    folderId: string,
    candidateParentId: string | null,
  ): boolean {
    if (!candidateParentId) return false;
    if (candidateParentId === folderId) return true;
    const rows = orm
      .select({
        id: schema.humanSidebarFolders.id,
        parentFolderId: schema.humanSidebarFolders.parent_folder_id,
      })
      .from(schema.humanSidebarFolders)
      .where(eq(schema.humanSidebarFolders.human_id, humanId))
      .all();
    const parentById = new Map<string, string | null>();
    for (const row of rows) parentById.set(row.id, row.parentFolderId ?? null);
    const visited = new Set<string>([folderId]);
    let cursor: string | null = candidateParentId;
    while (cursor) {
      if (visited.has(cursor)) return true;
      visited.add(cursor);
      cursor = parentById.get(cursor) ?? null;
    }
    return false;
  }

  function readSidebarState(humanId: string) {
    const folders = orm
      .select()
      .from(schema.humanSidebarFolders)
      .where(eq(schema.humanSidebarFolders.human_id, humanId))
      .orderBy(asc(schema.humanSidebarFolders.sort_order), asc(schema.humanSidebarFolders.created_at))
      .all()
      .map((row) => ({
        id: row.id,
        name: row.name,
        parentFolderId: row.parent_folder_id ?? null,
        pinned: Boolean(row.pinned),
        sortOrder: row.sort_order,
        collapsed: Boolean(row.collapsed),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      }));

    const assignments = orm
      .select()
      .from(schema.humanSidebarFolderChannels)
      .where(eq(schema.humanSidebarFolderChannels.human_id, humanId))
      .orderBy(
        asc(schema.humanSidebarFolderChannels.sort_order),
        asc(schema.humanSidebarFolderChannels.created_at),
      )
      .all();

    const channelFolderMap: Record<string, string> = {};
    for (const row of assignments) {
      channelFolderMap[row.channel_id] = row.folder_id;
    }

    const prefs = orm
      .select()
      .from(schema.humanSidebarPreferences)
      .where(eq(schema.humanSidebarPreferences.human_id, humanId))
      .get();

    let groupOrder: SidebarGroupKey[] = [...DEFAULT_SIDEBAR_GROUP_ORDER];
    if (prefs?.group_order_json) {
      try {
        groupOrder = normalizeGroupOrder(JSON.parse(prefs.group_order_json));
      } catch {
        groupOrder = [...DEFAULT_SIDEBAR_GROUP_ORDER];
      }
    }

    return {
      folders,
      channelFolderMap,
      groupOrder,
      collapsedGroups: parseCollapsedGroups(prefs?.collapsed_groups_json),
      pinnedChannelIds: parseJsonStringArray(prefs?.pinned_channel_ids_json, 200),
      recentChannelIds: parseJsonStringArray(prefs?.recent_channel_ids_json, 50),
    };
  }

  app.get("/api/me/sidebar", requireAuth, (c) => {
    const user = (c as any).get("user") as RequestUser | undefined;
    const humanId = requireHumanId(user);
    if (!humanId) return jsonResponse(c, { error: "Human session required" }, 403);
    return jsonResponse(c, readSidebarState(humanId));
  });

  app.put("/api/me/sidebar/preferences", requireAuth, async (c) => {
    const user = (c as any).get("user") as RequestUser | undefined;
    const humanId = requireHumanId(user);
    if (!humanId) return jsonResponse(c, { error: "Human session required" }, 403);
    const body = await c.req.json().catch(() => null);
    const parsed = updatePreferencesSchema.safeParse(body);
    if (!parsed.success) {
      return jsonResponse(c, { error: "Invalid sidebar preferences", issues: parsed.error.issues }, 400);
    }
    const current = readSidebarState(humanId);
    const nextGroupOrder = parsed.data.groupOrder
      ? normalizeGroupOrder(parsed.data.groupOrder)
      : current.groupOrder;
    const nextCollapsedGroups = parsed.data.collapsedGroups ?? current.collapsedGroups;
    const nextPinned = parsed.data.pinnedChannelIds
      ? [...new Set(parsed.data.pinnedChannelIds)]
      : current.pinnedChannelIds;
    const nextRecents = parsed.data.recentChannelIds
      ? [...new Set(parsed.data.recentChannelIds)].slice(0, 50)
      : current.recentChannelIds;
    const now = Date.now();

    orm
      .insert(schema.humanSidebarPreferences)
      .values({
        human_id: humanId,
        group_order_json: JSON.stringify(nextGroupOrder),
        collapsed_groups_json: JSON.stringify(nextCollapsedGroups),
        pinned_channel_ids_json: JSON.stringify(nextPinned),
        recent_channel_ids_json: JSON.stringify(nextRecents),
        updated_at: now,
      })
      .onConflictDoUpdate({
        target: schema.humanSidebarPreferences.human_id,
        set: {
          group_order_json: JSON.stringify(nextGroupOrder),
          collapsed_groups_json: JSON.stringify(nextCollapsedGroups),
          pinned_channel_ids_json: JSON.stringify(nextPinned),
          recent_channel_ids_json: JSON.stringify(nextRecents),
          updated_at: now,
        },
      })
      .run();

    return jsonResponse(c, readSidebarState(humanId));
  });

  app.post("/api/me/sidebar/folders", requireAuth, async (c) => {
    const user = (c as any).get("user") as RequestUser | undefined;
    const humanId = requireHumanId(user);
    if (!humanId) return jsonResponse(c, { error: "Human session required" }, 403);
    const body = await c.req.json().catch(() => null);
    const parsed = createFolderSchema.safeParse(body);
    if (!parsed.success) {
      return jsonResponse(c, { error: "Invalid folder input", issues: parsed.error.issues }, 400);
    }
    const parentFolderId = parsed.data.parentFolderId ?? null;
    if (parentFolderId) {
      const parent = orm
        .select({ id: schema.humanSidebarFolders.id })
        .from(schema.humanSidebarFolders)
        .where(
          and(
            eq(schema.humanSidebarFolders.id, parentFolderId),
            eq(schema.humanSidebarFolders.human_id, humanId),
          ),
        )
        .get();
      if (!parent) return jsonResponse(c, { error: "Parent folder not found" }, 404);
    }
    const now = Date.now();
    const id = randomUUID();
    orm
      .insert(schema.humanSidebarFolders)
      .values({
        id,
        human_id: humanId,
        parent_folder_id: parentFolderId,
        name: parsed.data.name,
        pinned: parsed.data.pinned ? 1 : 0,
        sort_order: parsed.data.sortOrder ?? 0,
        collapsed: 0,
        created_at: now,
        updated_at: now,
      })
      .run();
    return jsonResponse(
      c,
      {
        folder: {
          id,
          name: parsed.data.name,
          parentFolderId,
          pinned: Boolean(parsed.data.pinned),
          sortOrder: parsed.data.sortOrder ?? 0,
          collapsed: false,
          createdAt: now,
          updatedAt: now,
        },
        sidebar: readSidebarState(humanId),
      },
      201,
    );
  });

  app.patch("/api/me/sidebar/folders/:id", requireAuth, async (c) => {
    const user = (c as any).get("user") as RequestUser | undefined;
    const humanId = requireHumanId(user);
    if (!humanId) return jsonResponse(c, { error: "Human session required" }, 403);
    const folderId = c.req.param("id");
    const existing = orm
      .select()
      .from(schema.humanSidebarFolders)
      .where(
        and(
          eq(schema.humanSidebarFolders.id, folderId),
          eq(schema.humanSidebarFolders.human_id, humanId),
        ),
      )
      .get();
    if (!existing) return jsonResponse(c, { error: "Folder not found" }, 404);

    const body = await c.req.json().catch(() => null);
    const parsed = updateFolderSchema.safeParse(body);
    if (!parsed.success) {
      return jsonResponse(c, { error: "Invalid folder update", issues: parsed.error.issues }, 400);
    }

    const nextParentId =
      parsed.data.parentFolderId !== undefined
        ? parsed.data.parentFolderId
        : existing.parent_folder_id ?? null;

    if (nextParentId) {
      const parent = orm
        .select({ id: schema.humanSidebarFolders.id })
        .from(schema.humanSidebarFolders)
        .where(
          and(
            eq(schema.humanSidebarFolders.id, nextParentId),
            eq(schema.humanSidebarFolders.human_id, humanId),
          ),
        )
        .get();
      if (!parent) return jsonResponse(c, { error: "Parent folder not found" }, 404);
      if (wouldCreateCycle(humanId, folderId, nextParentId)) {
        return jsonResponse(c, { error: "Cannot move a folder inside itself or its subfolder" }, 400);
      }
    }

    const now = Date.now();
    orm
      .update(schema.humanSidebarFolders)
      .set({
        name: parsed.data.name ?? existing.name,
        parent_folder_id: nextParentId,
        pinned: parsed.data.pinned !== undefined ? (parsed.data.pinned ? 1 : 0) : existing.pinned,
        sort_order: parsed.data.sortOrder ?? existing.sort_order,
        collapsed:
          parsed.data.collapsed !== undefined ? (parsed.data.collapsed ? 1 : 0) : existing.collapsed,
        updated_at: now,
      })
      .where(eq(schema.humanSidebarFolders.id, folderId))
      .run();

    return jsonResponse(c, { ok: true, sidebar: readSidebarState(humanId) });
  });

  app.delete("/api/me/sidebar/folders/:id", requireAuth, (c) => {
    const user = (c as any).get("user") as RequestUser | undefined;
    const humanId = requireHumanId(user);
    if (!humanId) return jsonResponse(c, { error: "Human session required" }, 403);
    const folderId = c.req.param("id");
    const existing = orm
      .select()
      .from(schema.humanSidebarFolders)
      .where(
        and(
          eq(schema.humanSidebarFolders.id, folderId),
          eq(schema.humanSidebarFolders.human_id, humanId),
        ),
      )
      .get();
    if (!existing) return jsonResponse(c, { error: "Folder not found" }, 404);

    // Promote direct subfolders to the deleted folder's parent so nested folders are preserved.
    orm
      .update(schema.humanSidebarFolders)
      .set({
        parent_folder_id: existing.parent_folder_id ?? null,
        updated_at: Date.now(),
      })
      .where(
        and(
          eq(schema.humanSidebarFolders.human_id, humanId),
          eq(schema.humanSidebarFolders.parent_folder_id, folderId),
        ),
      )
      .run();

    orm
      .delete(schema.humanSidebarFolderChannels)
      .where(
        and(
          eq(schema.humanSidebarFolderChannels.human_id, humanId),
          eq(schema.humanSidebarFolderChannels.folder_id, folderId),
        ),
      )
      .run();

    orm
      .delete(schema.humanSidebarFolders)
      .where(eq(schema.humanSidebarFolders.id, folderId))
      .run();

    return jsonResponse(c, { ok: true, sidebar: readSidebarState(humanId) });
  });

  app.put("/api/me/sidebar/folders/assign", requireAuth, async (c) => {
    const user = (c as any).get("user") as RequestUser | undefined;
    const humanId = requireHumanId(user);
    if (!humanId) return jsonResponse(c, { error: "Human session required" }, 403);
    const body = await c.req.json().catch(() => null);
    const parsed = assignFolderChannelSchema.safeParse(body);
    if (!parsed.success) {
      return jsonResponse(c, { error: "Invalid assignment", issues: parsed.error.issues }, 400);
    }

    const { channelId, folderId, sortOrder } = parsed.data;
    if (!access.canViewChannel(user, channelId)) {
      return jsonResponse(c, { error: "Channel not found" }, 404);
    }

    if (folderId === null) {
      orm
        .delete(schema.humanSidebarFolderChannels)
        .where(
          and(
            eq(schema.humanSidebarFolderChannels.human_id, humanId),
            eq(schema.humanSidebarFolderChannels.channel_id, channelId),
          ),
        )
        .run();
      return jsonResponse(c, { ok: true, sidebar: readSidebarState(humanId) });
    }

    const folder = orm
      .select({ id: schema.humanSidebarFolders.id })
      .from(schema.humanSidebarFolders)
      .where(
        and(
          eq(schema.humanSidebarFolders.id, folderId),
          eq(schema.humanSidebarFolders.human_id, humanId),
        ),
      )
      .get();
    if (!folder) return jsonResponse(c, { error: "Folder not found" }, 404);

    const now = Date.now();
    orm
      .insert(schema.humanSidebarFolderChannels)
      .values({
        human_id: humanId,
        channel_id: channelId,
        folder_id: folderId,
        sort_order: sortOrder ?? 0,
        created_at: now,
      })
      .onConflictDoUpdate({
        target: [
          schema.humanSidebarFolderChannels.human_id,
          schema.humanSidebarFolderChannels.channel_id,
        ],
        set: {
          folder_id: folderId,
          sort_order: sortOrder ?? 0,
        },
      })
      .run();

    return jsonResponse(c, { ok: true, sidebar: readSidebarState(humanId) });
  });
}
