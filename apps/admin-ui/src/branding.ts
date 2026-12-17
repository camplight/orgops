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
  updatedAt: number;
};

export const DEFAULT_INSTANCE_BRANDING: InstanceBranding = {
  appName: "OrgOps",
  subtitle: "User workspace",
  primaryColor: "#2563eb",
  accentColor: "#0ea5e9",
  topbarBgColor: "",
  topbarTextColor: "",
  sidebarBgColor: "",
  iconUrl: "",
  hasUploadedIcon: false,
  updatedAt: 0,
};

export function brandingInitials(appName: string): string {
  const words = appName
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0) return "OO";
  if (words.length === 1) {
    const word = words[0];
    const capitals = word.match(/[A-Z]/g);
    if (capitals && capitals.length >= 2) {
      return `${capitals[0]}${capitals[1]}`;
    }
    return word.slice(0, 2).toUpperCase();
  }
  return `${words[0][0] ?? ""}${words[1][0] ?? ""}`.toUpperCase();
}

export function applyAdminBrandingToDocument(branding: InstanceBranding) {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.style.setProperty("--orgops-brand-primary", branding.primaryColor || "#2563eb");
  root.style.setProperty("--orgops-brand-accent", branding.accentColor || "#0ea5e9");
  if (branding.topbarBgColor) {
    root.style.setProperty("--orgops-topbar-bg", branding.topbarBgColor);
  } else {
    root.style.removeProperty("--orgops-topbar-bg");
  }
  if (branding.topbarTextColor) {
    root.style.setProperty("--orgops-topbar-text", branding.topbarTextColor);
  } else {
    root.style.removeProperty("--orgops-topbar-text");
  }
  if (branding.sidebarBgColor) {
    root.style.setProperty("--orgops-sidebar-bg", branding.sidebarBgColor);
  } else {
    root.style.removeProperty("--orgops-sidebar-bg");
  }
  document.title = `${branding.appName || "OrgOps"} Admin`;
  if (branding.iconUrl) {
    let link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
    if (!link) {
      link = document.createElement("link");
      link.rel = "icon";
      document.head.appendChild(link);
    }
    link.href = branding.iconUrl;
  }
}

export async function fetchPublicBranding(): Promise<InstanceBranding> {
  try {
    const response = await fetch("/api/branding", { credentials: "include" });
    if (!response.ok) return DEFAULT_INSTANCE_BRANDING;
    const data = (await response.json()) as Partial<InstanceBranding>;
    return {
      ...DEFAULT_INSTANCE_BRANDING,
      ...data,
    };
  } catch {
    return DEFAULT_INSTANCE_BRANDING;
  }
}
