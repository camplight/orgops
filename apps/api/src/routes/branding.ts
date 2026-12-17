import { Buffer } from "node:buffer";
import type { Hono } from "hono";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { schema, type OrgOpsDrizzleDb } from "@orgops/db";
import type { AccessControl, RequestUser } from "./access";

export type InstanceBranding = {
  appName: string;
  subtitle: string;
  primaryColor: string;
  accentColor: string;
  topbarBgColor: string;
  topbarTextColor: string;
  sidebarBgColor: string;
  iconUrl: string;
  hasUploadedIcon: boolean;
  updatedAt: number | null;
};

type BrandingRoutesDeps = {
  orm: OrgOpsDrizzleDb;
  access: AccessControl;
  jsonResponse: (c: any, data: unknown, status?: number) => Response;
  requireAuth: (c: any, next: any) => Response | Promise<Response | void> | void;
};

const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const ICON_DATA_URL_RE =
  /^data:(image\/(?:png|jpeg|jpg|webp|svg\+xml|x-icon|vnd\.microsoft\.icon));base64,([A-Za-z0-9+/=]+)$/;
const MAX_ICON_DATA_URL_CHARS = 360_000; // ~256 KB decoded

const optionalHexColor = z
  .string()
  .trim()
  .refine((value) => value === "" || HEX_COLOR_RE.test(value), {
    message: "Must be a valid hex color (#RGB or #RRGGBB) or empty.",
  });

const updateBrandingSchema = z.object({
  appName: z.string().trim().min(1).max(80).optional(),
  subtitle: z.string().trim().max(120).optional(),
  primaryColor: optionalHexColor.optional(),
  accentColor: optionalHexColor.optional(),
  topbarBgColor: optionalHexColor.optional(),
  topbarTextColor: optionalHexColor.optional(),
  sidebarBgColor: optionalHexColor.optional(),
  iconUrl: z
    .string()
    .trim()
    .max(500)
    .refine(
      (value) =>
        value === "" ||
        value.startsWith("/") ||
        value.startsWith("https://") ||
        value.startsWith("http://"),
      { message: "iconUrl must be an http(s) URL, relative path, or empty." },
    )
    .optional(),
  iconDataUrl: z
    .string()
    .trim()
    .max(MAX_ICON_DATA_URL_CHARS)
    .refine((value) => value === "" || ICON_DATA_URL_RE.test(value), {
      message: "iconDataUrl must be a base64 data URL (png, jpeg, webp, svg, ico) under 256 KB.",
    })
    .optional(),
});

export function registerBrandingRoutes(app: Hono, deps: BrandingRoutesDeps) {
  const { orm, access, jsonResponse, requireAuth } = deps;

  function readBrandingRow() {
    return orm
      .select()
      .from(schema.instanceBrandingSettings)
      .where(eq(schema.instanceBrandingSettings.id, 1))
      .get();
  }

  function toPublicBranding(): InstanceBranding {
    const row = readBrandingRow();
    if (!row) {
      return {
        appName: "OrgOps",
        subtitle: "User workspace",
        primaryColor: "#2563eb",
        accentColor: "#0ea5e9",
        topbarBgColor: "",
        topbarTextColor: "",
        sidebarBgColor: "",
        iconUrl: "",
        hasUploadedIcon: false,
        updatedAt: null,
      };
    }
    const hasUploadedIcon = Boolean(row.icon_data_url && row.icon_data_url.trim());
    const effectiveIconUrl = hasUploadedIcon
      ? `/api/branding/icon?v=${row.updated_at}`
      : row.icon_url || "";
    return {
      appName: row.app_name || "OrgOps",
      subtitle: row.subtitle ?? "User workspace",
      primaryColor: row.primary_color || "#2563eb",
      accentColor: row.accent_color || "#0ea5e9",
      topbarBgColor: row.topbar_bg_color || "",
      topbarTextColor: row.topbar_text_color || "",
      sidebarBgColor: row.sidebar_bg_color || "",
      iconUrl: effectiveIconUrl,
      hasUploadedIcon,
      updatedAt: row.updated_at,
    };
  }

  // Public endpoint so login screens, favicons, and embedded host apps can load branding before auth.
  app.get("/api/branding", (c) => {
    return jsonResponse(c, toPublicBranding());
  });

  app.get("/api/branding/icon", (c) => {
    const row = readBrandingRow();
    const raw = row?.icon_data_url?.trim() ?? "";
    const match = raw.match(ICON_DATA_URL_RE);
    if (!match) {
      return jsonResponse(c, { error: "No uploaded icon configured" }, 404);
    }
    const mime = match[1];
    const bytes = Buffer.from(match[2], "base64");
    return new Response(bytes, {
      status: 200,
      headers: {
        "content-type": mime,
        "cache-control": "public, max-age=300",
        "x-content-type-options": "nosniff",
      },
    });
  });

  app.put("/api/admin/branding", requireAuth, async (c) => {
    const user = (c as any).get("user") as RequestUser | undefined;
    if (!access.canManageInstance(user)) {
      return jsonResponse(c, { error: "Forbidden" }, 403);
    }
    const body = await c.req.json().catch(() => null);
    const parsed = updateBrandingSchema.safeParse(body);
    if (!parsed.success) {
      return jsonResponse(c, { error: "Invalid branding settings", issues: parsed.error.issues }, 400);
    }

    const existing = readBrandingRow();
    const now = Date.now();
    const nextAppName = parsed.data.appName ?? existing?.app_name ?? "OrgOps";
    const nextSubtitle = parsed.data.subtitle ?? existing?.subtitle ?? "User workspace";
    const nextPrimaryColor =
      parsed.data.primaryColor !== undefined
        ? parsed.data.primaryColor || "#2563eb"
        : existing?.primary_color ?? "#2563eb";
    const nextAccentColor =
      parsed.data.accentColor !== undefined
        ? parsed.data.accentColor || "#0ea5e9"
        : existing?.accent_color ?? "#0ea5e9";
    const nextTopbarBgColor =
      parsed.data.topbarBgColor !== undefined
        ? parsed.data.topbarBgColor
        : existing?.topbar_bg_color ?? "";
    const nextTopbarTextColor =
      parsed.data.topbarTextColor !== undefined
        ? parsed.data.topbarTextColor
        : existing?.topbar_text_color ?? "";
    const nextSidebarBgColor =
      parsed.data.sidebarBgColor !== undefined
        ? parsed.data.sidebarBgColor
        : existing?.sidebar_bg_color ?? "";
    const nextIconUrl =
      parsed.data.iconUrl !== undefined ? parsed.data.iconUrl : existing?.icon_url ?? "";
    const nextIconDataUrl =
      parsed.data.iconDataUrl !== undefined
        ? parsed.data.iconDataUrl
        : existing?.icon_data_url ?? "";

    orm
      .insert(schema.instanceBrandingSettings)
      .values({
        id: 1,
        app_name: nextAppName,
        subtitle: nextSubtitle,
        primary_color: nextPrimaryColor,
        accent_color: nextAccentColor,
        topbar_bg_color: nextTopbarBgColor,
        topbar_text_color: nextTopbarTextColor,
        sidebar_bg_color: nextSidebarBgColor,
        icon_url: nextIconUrl,
        icon_data_url: nextIconDataUrl,
        updated_at: now,
      })
      .onConflictDoUpdate({
        target: schema.instanceBrandingSettings.id,
        set: {
          app_name: nextAppName,
          subtitle: nextSubtitle,
          primary_color: nextPrimaryColor,
          accent_color: nextAccentColor,
          topbar_bg_color: nextTopbarBgColor,
          topbar_text_color: nextTopbarTextColor,
          sidebar_bg_color: nextSidebarBgColor,
          icon_url: nextIconUrl,
          icon_data_url: nextIconDataUrl,
          updated_at: now,
        },
      })
      .run();

    return jsonResponse(c, toPublicBranding());
  });
}
