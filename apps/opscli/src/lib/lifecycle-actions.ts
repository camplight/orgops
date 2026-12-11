import { resolve } from "node:path";
import {
  createStackLauncherShortcut,
  createUiShortcut,
  type ShortcutTarget,
} from "./browser";
import { ADMIN_UI_URL } from "./admin-ui";
import {
  DEFAULT_INSTALL_COMPONENTS,
  parseComponentsArg,
  type InstallComponent,
} from "./components";
import { USER_UI_URL } from "./install";
import { loadState, saveState } from "./runtime-state";
import { registerAutostartServices, unregisterAutostartServices } from "./service";

function resolveInstallDir(inputDir?: string) {
  return resolve(inputDir ?? loadState().installDir ?? "orgops");
}

export function registerServiceAction(options: { installDir?: string; components: InstallComponent[] }) {
  const installDir = resolveInstallDir(options?.installDir);
  const messages = registerAutostartServices(installDir, options.components);
  const prior = loadState();
  const serviceComponents = [...new Set([...(prior.serviceComponents ?? []), ...options.components])];
  saveState({
    ...prior,
    installDir,
    serviceRegistered: serviceComponents.length > 0,
    serviceComponents,
  });
  return {
    installDir,
    serviceRegistered: serviceComponents.length > 0,
    serviceComponents,
    messages,
  };
}

export function createShortcutAction(options?: {
  url?: string;
  target?: ShortcutTarget;
  installDir?: string;
  components?: string;
}) {
  const target = options?.target ?? "user-ui";
  if (target === "stack") {
    const installDir = resolveInstallDir(options?.installDir);
    const state = loadState();
    const components = options?.components?.trim()
      ? parseComponentsArg(options.components)
      : Array.isArray(state.installedComponents) && state.installedComponents.length > 0
        ? state.installedComponents
        : [...DEFAULT_INSTALL_COMPONENTS];
    const shortcutPath = createStackLauncherShortcut({
      installDir,
      componentsCsv: components.join(","),
    });
    return {
      target,
      installDir,
      components,
      url: `${USER_UI_URL}, ${ADMIN_UI_URL}`,
      shortcutPath,
    };
  }
  const fallbackUrl = target === "admin-ui" ? ADMIN_UI_URL : USER_UI_URL;
  const url = options?.url?.trim() || fallbackUrl;
  const shortcutPath = createUiShortcut(target, url);
  return { target, url, shortcutPath };
}

export function unregisterServiceAction(options: { installDir?: string; components: InstallComponent[] }) {
  const installDir = resolveInstallDir(options?.installDir);
  const messages = unregisterAutostartServices(installDir, options.components);
  const prior = loadState();
  const remaining = (prior.serviceComponents ?? []).filter(
    (component) => !options.components.includes(component)
  );
  saveState({
    ...prior,
    installDir,
    serviceRegistered: remaining.length > 0,
    serviceComponents: remaining,
  });
  return {
    installDir,
    serviceRegistered: remaining.length > 0,
    serviceComponents: remaining,
    messages,
  };
}
