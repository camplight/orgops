import type { Screen } from "../../types";
import { brandingInitials, type InstanceBranding } from "../../branding";

type SidebarProps = {
  activeScreen: Screen;
  onScreenChange: (screen: Screen) => void;
  onScreenFocus?: (screen: Screen) => void;
  mobileOpen?: boolean;
  onCloseMobile?: () => void;
  branding?: InstanceBranding;
};

const NAV_ITEMS: { screen: Screen; label: string }[] = [
  { screen: "dashboard", label: "Dashboard" },
  { screen: "agents", label: "Agents" },
  { screen: "runners", label: "Runners" },
  { screen: "teams", label: "Teams" },
  { screen: "channels", label: "Channels" },
  { screen: "federation", label: "Federation" },
  { screen: "chat", label: "Chat" },
  { screen: "events", label: "Events Explorer" },
  { screen: "billing", label: "Billing" },
  { screen: "processes", label: "Processes" },
  { screen: "schedules", label: "Schedules" },
  { screen: "skills", label: "Skills" },
  { screen: "secrets", label: "Secrets" },
  { screen: "api-keys", label: "API keys" },
  { screen: "agent-invites", label: "Agent invites" },
  { screen: "humans", label: "Humans" },
  { screen: "settings", label: "Settings" },
  { screen: "profile", label: "Profile" }
];

export function Sidebar({
  activeScreen,
  onScreenChange,
  onScreenFocus,
  mobileOpen = false,
  onCloseMobile,
  branding
}: SidebarProps) {
  const handleClick = (screen: Screen) => {
    onScreenChange(screen);
    onScreenFocus?.(screen);
    onCloseMobile?.();
  };

  const appName = branding?.appName || "OrgOps";

  return (
    <aside
      className={`fixed inset-y-0 left-0 z-40 w-72 max-w-[85vw] md:max-w-none transform border-r border-slate-800 bg-slate-950 p-3 md:p-4 space-y-3 transition-transform duration-200 md:static md:min-h-dvh md:w-56 md:translate-x-0 ${
        mobileOpen ? "translate-x-0" : "-translate-x-full"
      }`}
      style={branding?.sidebarBgColor ? { backgroundColor: branding.sidebarBgColor } : undefined}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          {branding?.iconUrl ? (
            <img
              src={branding.iconUrl}
              alt={appName}
              className="w-7 h-7 rounded-lg object-cover shrink-0"
            />
          ) : (
            <span
              className="w-7 h-7 rounded-lg flex items-center justify-center text-xs font-bold text-white shrink-0"
              style={{ backgroundColor: branding?.primaryColor || "#2563eb" }}
            >
              {brandingInitials(appName)}
            </span>
          )}
          <div className="text-lg font-semibold text-slate-100 truncate">{appName}</div>
        </div>
        <button
          type="button"
          className="rounded bg-slate-800 hover:bg-slate-700 text-slate-200 px-2 py-1 text-xs md:hidden"
          onClick={onCloseMobile}
        >
          Close
        </button>
      </div>
      <nav className="flex flex-col gap-2 overflow-y-auto max-h-[calc(100dvh-5rem)]">
        {NAV_ITEMS.map(({ screen, label }) => (
          <button
            key={screen}
            type="button"
            className={`text-left w-full px-3 py-2 rounded text-sm ${
              activeScreen === screen
                ? "bg-slate-800 text-white"
                : "text-slate-300 hover:bg-slate-800"
            }`}
            onClick={() => handleClick(screen)}
          >
            {label}
          </button>
        ))}
      </nav>
    </aside>
  );
}
