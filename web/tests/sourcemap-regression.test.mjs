// End-to-end regression tests for the GeoDatalytics web source-map handling.
//
// Run with:  npm run test:sourcemaps
//
// It drives the real `npm run build` / `npm run serve` commands against a
// local mock Sentry receiver and verifies the complete contract from the task:
//   1. Three builds with fixed source / VITE_API_ROOT / CF_PAGES_COMMIT_SHA
//      (no upload configured, receiver accepts, receiver rejects) produce
//      byte-identical `dist` file names and contents; no standalone maps or
//      sourceMappingURL references ever ship.
//   2. No token -> the receiver receives zero requests.
//   3. Rejection -> the build still exits 0 and the terminal clearly reports
//      the upload failure.
//   4. Two different VITE_API_ROOT values with the same release SHA each get
//      accepted uploads; the delivered entry script and the on-demand color
//      picker chunk resolve back to the exact source files/lines/columns in
//      their own version, and the later upload does not break the earlier
//      site's results.
//   5. With `dist` moved away, `npm run serve` still serves the source map for
//      /src/utils/framePreviewLayer.ts.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  TraceMap,
  generatedPositionFor,
  originalPositionFor,
} from "@jridgewell/trace-mapping";
import { createMockSentryReceiver } from "./mock-sentry-server.mjs";

const WEB_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIST_DIR = join(WEB_DIR, "dist");
const FPL_SOURCE_REL = "src/utils/framePreviewLayer.ts";
const VANILLA_SOURCE_REL =
  "node_modules/vanilla-picker/dist/vanilla-picker.mjs";

const RELEASE_SHA = "a1b2c3d4e5f60718293a4b5c6d7e8f0011223344";
const MATRIX_API_ROOT = "https://matrix-api.example.test/";
const API_ROOT_A = "https://api-a.example.test/";
const API_ROOT_B = "https://api-b.example.test/";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function walkFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const fullPath = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await walkFiles(fullPath)));
    } else if (entry.isFile()) {
      files.push(fullPath);
    }
  }
  return files;
}

async function snapshotDist(distDir) {
  const snapshot = new Map();
  for (const file of await walkFiles(distDir)) {
    const relativePath = relative(distDir, file).split("\\").join("/");
    const hash = createHash("sha256")
      .update(await readFile(file))
      .digest("hex");
    snapshot.set(relativePath, hash);
  }
  return snapshot;
}

function snapshotEntries(snapshot) {
  return [...snapshot.entries()].sort(([a], [b]) => a.localeCompare(b));
}

async function assertDistIsClean(distDir) {
  const files = await walkFiles(distDir);
  const mapFiles = files.filter((file) => file.endsWith(".map"));
  assert.deepEqual(
    mapFiles,
    [],
    "dist must not contain standalone source maps",
  );
  for (const file of files) {
    if (!/\.(js|mjs|cjs|css|html)$/i.test(file)) {
      continue;
    }
    const content = await readFile(file, "utf8");
    assert.ok(
      !/sourceMappingURL/i.test(content),
      `${relative(distDir, file)} must not contain a sourceMappingURL reference`,
    );
  }
}

function buildEnvironment(overrides = {}) {
  const env = { ...process.env };
  // The regression must not inherit a real Sentry configuration from the shell.
  for (const key of [
    "SENTRY_AUTH_TOKEN",
    "SENTRY_URL",
    "SENTRY_ORG",
    "SENTRY_PROJECT",
  ]) {
    delete env[key];
  }
  env.VITE_API_ROOT = MATRIX_API_ROOT;
  env.CF_PAGES_COMMIT_SHA = RELEASE_SHA;
  return { ...env, ...overrides };
}

function runBuild(env, { timeoutMs = 240_000 } = {}) {
  const started = Date.now();
  return new Promise((resolvePromise) => {
    const child = spawn("npm", ["run", "build"], {
      cwd: WEB_DIR,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, timeoutMs);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolvePromise({
        code,
        signal,
        durationMs: Date.now() - started,
        output: `${stdout}\n${stderr}`,
        stdout,
        stderr,
      });
    });
  });
}

async function waitForHttp(url, { timeoutMs = 90_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.status > 0) {
        return response;
      }
    } catch (error) {
      lastError = error;
    }
    await sleep(500);
  }
  throw new Error(
    `Timed out waiting for ${url} (${lastError?.message ?? "no response"})`,
  );
}

function offsetToLineColumn(text, offset) {
  let line = 0;
  let column = 0;
  for (let i = 0; i < offset; i += 1) {
    if (text[i] === "\n") {
      line += 1;
      column = 0;
    } else {
      column += 1;
    }
  }
  return { line: line + 1, column }; // line is 1-based, column is 0-based
}

async function verifySiteMapping({
  label,
  siteDir,
  mapsDir,
  apiRoot,
  otherApiRoot,
}) {
  const assetsDir = join(siteDir, "assets");
  const assetNames = await readdir(assetsDir);
  const entryName = assetNames.find((name) =>
    /^index-[A-Za-z0-9_-]+\.js$/.test(name),
  );
  const pickerName = assetNames.find((name) =>
    /^vanilla-picker-[A-Za-z0-9_-]+\.js$/.test(name),
  );
  assert.ok(entryName, `${label}: homepage entry script exists`);
  assert.ok(
    pickerName,
    `${label}: color-picker chunk exists and is deliverable`,
  );

  const entryCode = await readFile(join(assetsDir, entryName), "utf8");
  assert.ok(
    entryCode.includes(apiRoot),
    `${label}: entry script requests ${apiRoot}`,
  );
  assert.ok(
    !entryCode.includes(otherApiRoot),
    `${label}: entry script must not contain the other API root ${otherApiRoot}`,
  );
  assert.ok(
    !/sourceMappingURL/i.test(entryCode),
    `${label}: entry has no map reference`,
  );

  // --- Homepage script -> framePreviewLayer.ts exact round trip -------------
  const entryMap = JSON.parse(
    await readFile(join(mapsDir, `${entryName}.map`), "utf8"),
  );
  assert.equal(entryMap.version, 3, `${label}: uploaded entry map is v3`);
  const entryTrace = new TraceMap(entryMap);
  const frameSourceKey = entryMap.sources.find((source) =>
    source.split("\\").join("/").endsWith(FPL_SOURCE_REL),
  );
  assert.ok(frameSourceKey, `${label}: entry map lists ${FPL_SOURCE_REL}`);

  const frameSourceLines = (
    await readFile(join(WEB_DIR, FPL_SOURCE_REL), "utf8")
  ).split("\n");
  const anchorLineIndex = frameSourceLines.findIndex((line) =>
    line.includes("return `${layerKey}.preview.${frameIndex}`"),
  );
  assert.notEqual(
    anchorLineIndex,
    -1,
    `${label}: locate previewSourceId anchor in source`,
  );
  const sourceLine = anchorLineIndex + 1; // 1-based
  const sourceColumn = frameSourceLines[anchorLineIndex].indexOf(".preview."); // 0-based
  assert.ok(sourceColumn >= 0);

  const generated = generatedPositionFor(entryTrace, {
    source: frameSourceKey,
    line: sourceLine,
    column: sourceColumn,
  });
  assert.ok(
    generated.line > 0,
    `${label}: source position maps to a generated position`,
  );
  const generatedLines = entryCode.split("\n");
  const context =
    generatedLines[generated.line - 1]?.slice(
      Math.max(0, generated.column - 24),
      generated.column + 24,
    ) ?? "";
  assert.ok(
    context.includes(".preview."),
    `${label}: generated position ${generated.line}:${generated.column} is the preview id template, got: ${context}`,
  );

  const backToSource = originalPositionFor(entryTrace, {
    line: generated.line,
    column: generated.column,
  });
  assert.equal(
    backToSource.source,
    frameSourceKey,
    `${label}: maps back to the same source`,
  );
  assert.equal(backToSource.line, sourceLine, `${label}: exact original line`);
  assert.equal(
    backToSource.column,
    sourceColumn,
    `${label}: exact original column`,
  );

  // --- On-demand color picker chunk -> vanilla-picker source ----------------
  const pickerCode = await readFile(join(assetsDir, pickerName), "utf8");
  const pickerMap = JSON.parse(
    await readFile(join(mapsDir, `${pickerName}.map`), "utf8"),
  );
  const pickerTrace = new TraceMap(pickerMap);
  const pickerSourceKey = pickerMap.sources.find((source) =>
    source.split("\\").join("/").endsWith(VANILLA_SOURCE_REL),
  );
  assert.ok(
    pickerSourceKey,
    `${label}: picker map lists ${VANILLA_SOURCE_REL}`,
  );

  const vanillaLines = (
    await readFile(join(WEB_DIR, VANILLA_SOURCE_REL), "utf8")
  ).split("\n");
  const vanillaAnchorLine =
    vanillaLines.findIndex((line) => line.includes("picker_wrapper")) + 1;
  assert.ok(
    vanillaAnchorLine > 0,
    `${label}: vanilla-picker anchor source line found`,
  );

  const pickerAnchorOffset = pickerCode.indexOf("picker_wrapper");
  assert.ok(
    pickerAnchorOffset >= 0,
    `${label}: delivered picker chunk contains picker_wrapper`,
  );
  const generatedPosition = offsetToLineColumn(pickerCode, pickerAnchorOffset);
  const pickerMapping = originalPositionFor(pickerTrace, generatedPosition);
  assert.ok(
    pickerMapping.source?.split("\\").join("/").endsWith(VANILLA_SOURCE_REL),
    `${label}: picker generated position resolves to vanilla-picker source, got ${pickerMapping.source}`,
  );
  assert.equal(
    pickerMapping.line,
    vanillaAnchorLine,
    `${label}: picker maps to exact source line`,
  );
}

function stopProcessTree(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null || child.killed) {
      resolve();
      return;
    }
    const pid = child.pid;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    child.on("close", finish);
    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      try {
        child.kill("SIGTERM");
      } catch {
        /* already gone */
      }
    }
    setTimeout(() => {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    }, 5000).unref();
    setTimeout(finish, 10000).unref();
  });
}

test(
  "source maps: clean dist, deterministic matrix, independent per-version uploads, dev map",
  { timeout: 360_000 },
  async () => {
    const receiver = await createMockSentryReceiver({ mode: "accept" });
    const tempRoot = await mkdtemp(join(tmpdir(), "geodatalytics-sourcemaps-"));
    const backupDist = join(WEB_DIR, "dist.__regression_backup");
    await rm(backupDist, { recursive: true, force: true });

    try {
      // ------------------------------------------------------------------ //
      // Phase 1-3: identical fixed inputs, three upload conditions.       //
      // ------------------------------------------------------------------ //
      const snapshots = {};

      console.log("\n[regression] Phase 1: build with upload NOT configured");
      receiver.reset();
      const noneBuild = await runBuild(
        buildEnvironment({ SENTRY_URL: receiver.url }), // URL known, but no token
      );
      assert.equal(
        noneBuild.code,
        0,
        `no-upload build must succeed:\n${noneBuild.output}`,
      );
      assert.ok(
        noneBuild.durationMs < 65_000,
        `no-upload build took ${noneBuild.durationMs}ms (budget 65000ms)`,
      );
      assert.equal(
        receiver.requests.length,
        0,
        `receiver must receive no requests without upload config, got: ${receiver.requests
          .map((request) => `${request.method} ${request.path}`)
          .join(", ")}`,
      );
      await assertDistIsClean(DIST_DIR);
      snapshots.none = snapshotEntries(await snapshotDist(DIST_DIR));
      console.log(
        `[regression]   OK (${noneBuild.durationMs}ms, ${snapshots.none.length} dist files, 0 receiver requests)`,
      );

      console.log(
        "\n[regression] Phase 2: build with receiver ACCEPTING upload",
      );
      receiver.setMode("accept");
      receiver.reset();
      const acceptBuild = await runBuild(
        buildEnvironment({
          SENTRY_URL: receiver.url,
          SENTRY_AUTH_TOKEN: "test-auth-token-accept",
        }),
      );
      assert.equal(
        acceptBuild.code,
        0,
        `accept build must succeed:\n${acceptBuild.output}`,
      );
      assert.ok(
        acceptBuild.output.includes(
          "[upload-sourcemaps] Successfully uploaded 2 source map(s)",
        ),
        `uploader should report success:\n${acceptBuild.output}`,
      );
      assert.ok(
        receiver.mapCaptures.some((capture) =>
          capture.filename.startsWith("index-"),
        ),
        "receiver captured the homepage map",
      );
      assert.ok(
        receiver.mapCaptures.some((capture) =>
          capture.filename.startsWith("vanilla-picker-"),
        ),
        "receiver captured the color-picker map",
      );
      await assertDistIsClean(DIST_DIR);
      snapshots.accept = snapshotEntries(await snapshotDist(DIST_DIR));
      console.log(
        `[regression]   OK (${receiver.mapCaptures.length} map capture(s) at receiver)`,
      );

      console.log(
        "\n[regression] Phase 3: build with receiver explicitly REJECTING",
      );
      receiver.setMode("reject");
      receiver.reset();
      const rejectBuild = await runBuild(
        buildEnvironment({
          SENTRY_URL: receiver.url,
          SENTRY_AUTH_TOKEN: "test-auth-token-reject",
        }),
      );
      assert.equal(
        rejectBuild.code,
        0,
        `rejecting receiver must not fail the build:\n${rejectBuild.output}`,
      );
      assert.match(
        rejectBuild.output,
        /\[upload-sourcemaps\] ERROR:[\s\S]*HTTP 403/,
        "terminal must clearly show the upload failure with the HTTP status",
      );
      assert.match(
        rejectBuild.output,
        /\[sentry-sourcemaps\][^\n]*failed/i,
        "Sentry plugin failure must also be visible on the terminal",
      );
      await assertDistIsClean(DIST_DIR);
      snapshots.reject = snapshotEntries(await snapshotDist(DIST_DIR));
      console.log(
        "[regression]   OK (build exit 0; failure visible in terminal)",
      );

      console.log(
        "\n[regression] Phase 4: dist bytes identical across all three builds",
      );
      assert.deepEqual(
        snapshots.accept,
        snapshots.none,
        "accept vs no-upload dist differs",
      );
      assert.deepEqual(
        snapshots.reject,
        snapshots.none,
        "reject vs no-upload dist differs",
      );
      console.log(
        `[regression]   OK (${snapshots.none.length} files, identical names and SHA-256 bytes)`,
      );

      // ------------------------------------------------------------------ //
      // Phase 5-6: two API roots, same release SHA, independent versions.   //
      // ------------------------------------------------------------------ //
      receiver.setMode("accept");
      const siteADir = join(tempRoot, "siteA");
      const mapsADir = join(tempRoot, "mapsA");
      const siteBDir = join(tempRoot, "siteB");
      const mapsBDir = join(tempRoot, "mapsB");
      await mkdir(mapsADir, { recursive: true });
      await mkdir(mapsBDir, { recursive: true });

      console.log(
        `\n[regression] Phase 5a: production build for ${API_ROOT_A}`,
      );
      receiver.reset();
      const buildA = await runBuild(
        buildEnvironment({
          VITE_API_ROOT: API_ROOT_A,
          SENTRY_URL: receiver.url,
          SENTRY_AUTH_TOKEN: "test-auth-token-a",
        }),
      );
      assert.equal(
        buildA.code,
        0,
        `API-A build must succeed:\n${buildA.output}`,
      );
      await cp(DIST_DIR, siteADir, { recursive: true });
      for (const capture of receiver.mapCaptures) {
        await writeFile(join(mapsADir, capture.filename), capture.content);
      }
      const mapsACount = receiver.mapCaptures.length;
      console.log(
        `[regression]   site A saved with ${mapsACount} captured map(s)`,
      );

      console.log(
        `\n[regression] Phase 5b: production build for ${API_ROOT_B}`,
      );
      receiver.reset();
      const buildB = await runBuild(
        buildEnvironment({
          VITE_API_ROOT: API_ROOT_B,
          SENTRY_URL: receiver.url,
          SENTRY_AUTH_TOKEN: "test-auth-token-b",
        }),
      );
      assert.equal(
        buildB.code,
        0,
        `API-B build must succeed:\n${buildB.output}`,
      );
      await cp(DIST_DIR, siteBDir, { recursive: true });
      for (const capture of receiver.mapCaptures) {
        await writeFile(join(mapsBDir, capture.filename), capture.content);
      }
      console.log(
        `[regression]   site B saved with ${receiver.mapCaptures.length} captured map(s)`,
      );

      console.log(
        "\n[regression] Phase 6: symbolicate delivered chunks per version",
      );
      await verifySiteMapping({
        label: "site-A",
        siteDir: siteADir,
        mapsDir: mapsADir,
        apiRoot: API_ROOT_A,
        otherApiRoot: API_ROOT_B,
      });
      await verifySiteMapping({
        label: "site-B",
        siteDir: siteBDir,
        mapsDir: mapsBDir,
        apiRoot: API_ROOT_B,
        otherApiRoot: API_ROOT_A,
      });

      // The two homepage maps must correspond to different content hashes...
      const mapsA = await readdir(mapsADir);
      const mapsB = await readdir(mapsBDir);
      const entryMapA = mapsA.find((name) => name.startsWith("index-"));
      const entryMapB = mapsB.find((name) => name.startsWith("index-"));
      assert.ok(entryMapA && entryMapB);
      assert.notEqual(
        entryMapA,
        entryMapB,
        "the two API-root builds must produce differently hashed homepage scripts/maps",
      );

      // ...and after the second upload/build, site A still resolves with its
      // own captured map (the later upload must not invalidate the first site).
      await verifySiteMapping({
        label: "site-A-after-B",
        siteDir: siteADir,
        mapsDir: mapsADir,
        apiRoot: API_ROOT_A,
        otherApiRoot: API_ROOT_B,
      });
      console.log(
        "[regression]   OK (both sites resolve exactly; site A unaffected by upload B)",
      );

      // ------------------------------------------------------------------ //
      // Phase 7: dev server source map for framePreviewLayer.ts.             //
      // ------------------------------------------------------------------ //
      console.log(
        "\n[regression] Phase 7: npm run serve serves the module source map",
      );
      // Move `dist` away exactly as the acceptance scenario describes.
      await rename(DIST_DIR, backupDist);

      const serveEnv = buildEnvironment({
        VITE_API_ROOT: "https://serve-api.example.test/",
      });
      const serveChild = spawn("npm", ["run", "serve"], {
        cwd: WEB_DIR,
        env: serveEnv,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let serveOutput = "";
      serveChild.stdout.on("data", (chunk) => {
        serveOutput += chunk.toString();
      });
      serveChild.stderr.on("data", (chunk) => {
        serveOutput += chunk.toString();
      });

      try {
        await waitForHttp("http://127.0.0.1:8080/", { timeoutMs: 90_000 });

        let moduleCode = "";
        for (let attempt = 0; attempt < 60; attempt += 1) {
          const response = await fetch(
            "http://127.0.0.1:8080/src/utils/framePreviewLayer.ts",
          );
          if (response.ok) {
            moduleCode = await response.text();
            if (moduleCode.includes("sourceMappingURL=data:")) {
              break;
            }
          }
          await sleep(1000);
        }
        const inlineMatch = moduleCode.match(
          /sourceMappingURL=data:application\/json;base64,([A-Za-z0-9+/=]+)/,
        );
        assert.ok(
          inlineMatch,
          `dev module must carry an inline source map. Server output:\n${serveOutput}`,
        );
        const devMap = JSON.parse(
          Buffer.from(inlineMatch[1], "base64").toString("utf8"),
        );
        assert.ok(
          devMap.sources?.includes("framePreviewLayer.ts"),
          `dev map sources must include framePreviewLayer.ts, got ${JSON.stringify(devMap.sources)}`,
        );
        assert.ok(devMap.mappings?.length > 0, "dev map must contain mappings");

        const mapResponse = await fetch(
          "http://127.0.0.1:8080/src/utils/framePreviewLayer.ts.map",
        );
        assert.equal(
          mapResponse.status,
          200,
          "the standalone dev .map endpoint responds",
        );
        const directMap = await mapResponse.json();
        assert.equal(directMap.version, 3);
        assert.ok(directMap.mappings.length > 0);
        console.log(
          "[regression]   OK (inline + /src/utils/framePreviewLayer.ts.map)",
        );
      } finally {
        await stopProcessTree(serveChild);
        await rm(DIST_DIR, { recursive: true, force: true });
        // Put the moved-aside build output back so the working tree is as found.
        await rename(backupDist, DIST_DIR).catch(() => {});
      }
    } finally {
      await receiver.close().catch(() => {});
      await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
    }

    console.log("\n[regression] All source-map regression phases passed.\n");
  },
);
