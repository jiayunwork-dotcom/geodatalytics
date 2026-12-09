#!/usr/bin/env node
// Upload the generated source maps to Sentry (or a Sentry-compatible receiver)
// before `scripts/sanitize-dist.mjs` removes them from `dist`.
//
// This is the deterministic, environment-driven half of the source-map flow:
// the official `@sentry/vite-plugin` (configured in `vite.config.ts`) also
// uploads during the Vite build using Sentry's debug-id/chunk protocol; this
// script additionally ships the exact Vite-produced `.map` files to the
// classic release-files API, which any Sentry-compatible receiver (including a
// local mock used by the regression tests) can capture.
//
// Contract:
// - No `SENTRY_AUTH_TOKEN` -> skip without making any request.
// - Upload/HTTP errors are reported loudly on stderr but never make the build
//   fail: a rejecting receiver must leave `npm run build` green.

import { readdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_SENTRY_URL = "https://sentry.io";
const DEFAULT_ORG = "kitware-data";
const DEFAULT_PROJECT = "geodatalytics-client";

async function findMapFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const maps = [];
  for (const entry of entries) {
    const fullPath = join(directory, entry.name);
    if (entry.isDirectory()) {
      maps.push(...(await findMapFiles(fullPath)));
    } else if (entry.isFile() && entry.name.endsWith(".map")) {
      maps.push(fullPath);
    }
  }
  return maps.sort();
}

/**
 * Upload every `.map` under `distDir` to the Sentry release files API.
 *
 * @param {object} options
 * @param {string} options.distDir
 * @param {string} options.token
 * @param {string} [options.url]
 * @param {string} [options.org]
 * @param {string} [options.project]
 * @param {string} [options.release]
 * @param {typeof fetch} [options.fetchImpl]
 * @returns {Promise<{ uploaded: Array<{ file: string, status: number }>,
 *                    failed: Array<{ file: string, error: string }>,
 *                    skipped: boolean, reason?: string }>}
 */
export async function uploadSourceMaps(options) {
  const {
    distDir,
    token,
    url = process.env.SENTRY_URL || DEFAULT_SENTRY_URL,
    org = process.env.SENTRY_ORG || DEFAULT_ORG,
    project = process.env.SENTRY_PROJECT || DEFAULT_PROJECT,
    release = process.env.CF_PAGES_COMMIT_SHA,
    fetchImpl = fetch,
  } = options;

  if (!token) {
    return { uploaded: [], failed: [], skipped: true, reason: "no-auth-token" };
  }
  if (!release) {
    return { uploaded: [], failed: [], skipped: true, reason: "no-release" };
  }

  const mapFiles = await findMapFiles(distDir);
  const baseUrl = url.replace(/\/+$/, "");
  const endpoint = `${baseUrl}/api/0/projects/${encodeURIComponent(org)}/${encodeURIComponent(
    project,
  )}/releases/${encodeURIComponent(release)}/files/`;

  const uploaded = [];
  const failed = [];

  for (const mapFile of mapFiles) {
    const fileName = mapFile.split(/[\\/]/).pop();
    try {
      const mapBytes = await readFile(mapFile);
      const form = new FormData();
      form.append(
        "file",
        new Blob([mapBytes], { type: "application/json" }),
        fileName,
      );
      const response = await fetchImpl(endpoint, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: form,
      });
      if (!response.ok) {
        const detail = (await response.text().catch(() => "")).slice(0, 500);
        throw new Error(
          `HTTP ${response.status} ${response.statusText} ${detail}`.trim(),
        );
      }
      uploaded.push({ file: fileName, status: response.status });
    } catch (error) {
      failed.push({
        file: fileName,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return { uploaded, failed, skipped: false, endpoint };
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : undefined;
const modulePath = fileURLToPath(import.meta.url);
if (invokedPath === modulePath) {
  const defaultDistDir = resolve(dirname(modulePath), "..", "dist");
  const distDir = process.argv[2] ? resolve(process.argv[2]) : defaultDistDir;
  uploadSourceMaps({ distDir, token: process.env.SENTRY_AUTH_TOKEN })
    .then((result) => {
      if (result.skipped) {
        const reason =
          result.reason === "no-release"
            ? "CF_PAGES_COMMIT_SHA is not set"
            : "SENTRY_AUTH_TOKEN is not set";
        console.log(
          `[upload-sourcemaps] Skipping Sentry upload (${reason}); no request was sent.`,
        );
        return;
      }
      for (const item of result.uploaded) {
        console.log(
          `[upload-sourcemaps] Uploaded ${item.file} -> ${result.endpoint} (HTTP ${item.status})`,
        );
      }
      if (result.failed.length > 0) {
        console.error(
          `[upload-sourcemaps] ERROR: ${result.failed.length} source map(s) failed to upload to Sentry; ` +
            `the build will continue and dist will still be sanitized:`,
        );
        for (const item of result.failed) {
          console.error(`[upload-sourcemaps]   ✗ ${item.file}: ${item.error}`);
        }
      } else {
        console.log(
          `[upload-sourcemaps] Successfully uploaded ${result.uploaded.length} source map(s) to Sentry release ${process.env.CF_PAGES_COMMIT_SHA}.`,
        );
      }
    })
    .catch((error) => {
      // Never turn an upload problem into a failed build.
      console.error(
        "[upload-sourcemaps] ERROR: source map upload step failed:",
        error,
      );
    });
}
