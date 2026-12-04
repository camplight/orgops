import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const basePath =
  process.env.VITE_USER_UI_BASE_PATH?.trim() ||
  process.env.VITE_UI_BASE_PATH?.trim() ||
  "/";
const appRoot = dirname(fileURLToPath(import.meta.url));
const apiProxyTarget = process.env.ORGOPS_DEV_API_PROXY_TARGET ?? "http://localhost:8787";
const wsProxyTarget = process.env.ORGOPS_DEV_WS_PROXY_TARGET ?? "ws://localhost:8787";
const buildId =
  process.env.ORGOPS_UI_BUILD_ID?.trim() ||
  `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

function orgopsBuildVersionPlugin(): Plugin {
  const payload = JSON.stringify({ buildId, builtAt: new Date().toISOString() });
  return {
    name: "orgops-build-version",
    generateBundle() {
      this.emitFile({
        type: "asset",
        fileName: "version.json",
        source: payload,
      });
    },
    configurePreviewServer(server) {
      server.middlewares.use((req, res, next) => {
        const url = (req.url ?? "").split("?")[0] ?? "";
        if (url === "/" || url.endsWith("/") || url.endsWith("/index.html") || url.endsWith("/version.json")) {
          res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
          res.setHeader("Pragma", "no-cache");
        } else if (url.includes("/assets/")) {
          res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
        }
        next();
      });
    },
  };
}

export default defineConfig({
  root: appRoot,
  base: basePath,
  define: {
    __ORGOPS_UI_BUILD_ID__: JSON.stringify(buildId),
  },
  plugins: [react(), orgopsBuildVersionPlugin()],
  server: {
    port: 5190,
    proxy: {
      "/api": apiProxyTarget,
      "/agents": apiProxyTarget,
      "/agent": apiProxyTarget,
      "/ws": {
        target: wsProxyTarget,
        ws: true
      }
    }
  },
  preview: {
    port: 4190
  }
});
