// Plugins
import Vue from "@vitejs/plugin-vue";
import Vuetify, { transformAssetUrls } from "vite-plugin-vuetify";
import { sentryVitePlugin } from "@sentry/vite-plugin";

// Utilities
import { defineConfig } from "vite";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";

import packageJson from "./package.json" with { type: "json" };

// Build sanity check, to ensure environment is defined;
// this will not load from .env files (unless we used a different Vite syntax),
// but we set VITE_API_ROOT at the process level.
if (!process.env.VITE_API_ROOT) {
  throw new Error("VITE_API_ROOT must be defined.");
}

process.env.VITE_VERSION = packageJson.version;

export default defineConfig({
  plugins: [
    Vue({
      template: { transformAssetUrls },
    }),
    Vuetify({
      autoImport: true,
    }),
    sentryVitePlugin({
      org: "kitware-data",
      project: "geodatalytics-client",
      authToken: process.env.SENTRY_AUTH_TOKEN,
      // Standard Sentry env var (also read automatically by the plugin when
      // `url` is omitted); pointing it at a mock receiver is how the build
      // matrix in `tests/sourcemap-regression.test.mjs` exercises uploads.
      url: process.env.SENTRY_URL,
      // The plugin's own telemetry must never reach a test receiver and only
      // adds noise/time to the build.
      telemetry: false,
      release: {
        // Defined by: https://developers.cloudflare.com/pages/configuration/build-configuration/#environment-variables
        name: process.env.CF_PAGES_COMMIT_SHA,
      },
      // A rejected upload (e.g. an invalid token or a 4xx/5xx from Sentry)
      // must not fail the Pages build: the source maps are still produced and
      // `scripts/sanitize-dist.mjs` keeps `dist` clean regardless. The handler
      // therefore only reports the failure loudly on the terminal and returns
      // normally so `vite build` exits successfully.
      errorHandler: (error) => {
        console.error(
          `[sentry-sourcemaps] Sentry release/source-map upload failed; ` +
            `the build continues and no source maps are published: ${error?.message ?? error}`,
        );
        console.error(error);
      },
    }),
  ],
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  server: {
    // Bind all interfaces so `npm run serve` is reachable via both
    // 127.0.0.1 and localhost: the default localhost binding can be IPv6-only
    // (::1), which makes Node's fetch to http://localhost:8080 refuse.
    host: true,
    port: 8080,
    strictPort: true,
  },
  preview: {
    port: 8080,
    strictPort: true,
  },
  build: {
    sourcemap: true,
  },
});
