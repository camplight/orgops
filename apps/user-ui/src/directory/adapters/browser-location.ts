import type { LocationPort } from "../ports/location-port";

const currentUrl = (): URL => new URL(window.location.href);

export const createBrowserLocation = (): LocationPort => ({
  linkedChannelId: () => currentUrl().searchParams.get("channel"),
  pendingShareToken: () => currentUrl().searchParams.get("share")?.trim() || null,
  showChannel: ({ channelId, replace }) => {
    const url = currentUrl();
    if (channelId) {
      url.searchParams.set("channel", channelId);
    } else {
      url.searchParams.delete("channel");
    }
    window.history[replace ? "replaceState" : "pushState"](null, "", url);
  },
  consumeShareToken: (channelId) => {
    const url = currentUrl();
    url.searchParams.delete("share");
    if (channelId) url.searchParams.set("channel", channelId);
    window.history.replaceState(null, "", url);
  },
  onNavigation: (listener) => {
    window.addEventListener("popstate", listener);
    return () => window.removeEventListener("popstate", listener);
  },
});
