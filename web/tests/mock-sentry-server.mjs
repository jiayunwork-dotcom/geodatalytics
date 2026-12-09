// Minimal Sentry-compatible HTTP receiver used by
// `tests/sourcemap-regression.test.mjs`.
//
// It records every request, parses multipart uploads and keeps the captured
// `.map` payloads, and can switch between an accepting receiver (2xx) and an
// explicitly rejecting one (403). It implements just enough of the Sentry API
// surface for both the classic release-files upload performed by
// `scripts/upload-sourcemaps.mjs` and the build plugin's release/chunk calls.

import http from "node:http";

function parseMultipart(body, boundary) {
  const delimiter = Buffer.from(`--${boundary}`);
  const parts = [];
  let start = body.indexOf(delimiter);
  while (start !== -1) {
    start += delimiter.length;
    if (body.slice(start, start + 2).toString("ascii") === "--") {
      break;
    }
    if (body[start] === 0x0d && body[start + 1] === 0x0a) {
      start += 2;
    }
    const headerEnd = body.indexOf(Buffer.from("\r\n\r\n"), start);
    if (headerEnd === -1) {
      break;
    }
    const headers = body.slice(start, headerEnd).toString("utf8");
    const contentStart = headerEnd + 4;
    const nextDelimiter = body.indexOf(delimiter, contentStart);
    if (nextDelimiter === -1) {
      break;
    }
    let contentEnd = nextDelimiter;
    if (body.slice(contentEnd - 2, contentEnd).toString("ascii") === "\r\n") {
      contentEnd -= 2;
    }
    const nameMatch = headers.match(/name="([^"]*)"/);
    const filenameMatch = headers.match(/filename="([^"]*)"/);
    const contentTypeMatch = headers.match(/Content-Type:\s*([^\r\n]+)/i);
    parts.push({
      name: nameMatch?.[1],
      filename: filenameMatch?.[1],
      contentType: contentTypeMatch?.[1]?.trim(),
      content: body.slice(contentStart, contentEnd),
    });
    start = nextDelimiter;
  }
  return parts;
}

export async function createMockSentryReceiver({ mode = "accept" } = {}) {
  const requests = [];
  const mapCaptures = [];
  let currentMode = mode;

  const server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) {
      chunks.push(chunk);
    }
    const body = Buffer.concat(chunks);
    const url = new URL(request.url, "http://127.0.0.1");
    requests.push({
      method: request.method,
      path: url.pathname,
      url: request.url,
      headers: request.headers,
      body,
    });

    const contentType = request.headers["content-type"] ?? "";
    if (contentType.includes("multipart/form-data")) {
      const boundaryMatch = contentType.match(
        /boundary=(?:"([^"]+)"|([^;]+))/i,
      );
      const boundary = boundaryMatch?.[1] ?? boundaryMatch?.[2]?.trim();
      if (boundary) {
        for (const part of parseMultipart(body, boundary)) {
          if (part.filename && part.filename.endsWith(".map")) {
            mapCaptures.push({
              filename: part.filename,
              content: part.content,
              path: url.pathname,
              receivedAt: Date.now(),
            });
          }
        }
      }
    }

    if (currentMode === "reject") {
      response.writeHead(403, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          detail: "Mock Sentry receiver explicitly rejected this upload.",
        }),
      );
      return;
    }

    // The new @sentry/vite-plugin asks for chunk-upload configuration first.
    // Answer with a permissive configuration pointing back at this receiver;
    // the regression assertions rely on the classic uploader's captures.
    if (request.method === "GET" && url.pathname.includes("/chunk-upload/")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          url: `http://127.0.0.1:${server.address().port}/chunk-upload`,
          chunkSize: 2 * 1024 * 1024 * 1024,
          chunksPerRequest: 1,
          maxRequestSize: 2 * 1024 * 1024 * 1024,
          maxFileSize: 2 * 1024 * 1024 * 1024,
          maxWait: 300,
          hashAlgorithm: "sha1",
          concurrency: 1,
          compression: [],
        }),
      );
      return;
    }

    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({ ok: true, id: "mock-sentry-id", state: "ok" }),
    );
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;

  return {
    port,
    url: `http://127.0.0.1:${port}`,
    requests,
    mapCaptures,
    setMode(nextMode) {
      currentMode = nextMode;
    },
    reset() {
      requests.length = 0;
      mapCaptures.length = 0;
    },
    async close() {
      await new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}
