/**
 * dsh-heic-preview — host half.
 *
 * Registers `/heic-preview/*` on the DSH webServer:
 *  - `GET /heic-preview/image?path=...&sessionId=...` -> serves cached JPEG preview
 *    (or raw `.heic` / `.jpg` download when `?download=1`).
 *  - `POST /heic-preview/transcode` -> transcodes either an on-disk path
 *    (`application/json` `{ path }`, zero-copy Desktop fast path) or raw uploaded
 *    HEIC bytes (`application/octet-stream` / `image/heic`, Web & SSH fallback)
 *    into `image/jpeg` bytes for seamless chat composer drag-and-drop & paste.
 *
 * Security:
 *  - Enforces the same loopback / `webRuntime.trustedHosts` + anti-CSRF Host/Origin
 *    fence as DSH's own `/api` gateway.
 *  - Verifies both `.heic`/`.heif` magic `ftyp` header bytes (`isHeicMagicBytes`)
 *    before touching or serving any file, so non-HEIC local files can never be read.
 */
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { isHeicExtension, isHeicMagicBytes, toJpegFileName } from "./heic-core.mjs";
import { createHeicTranscoder, HeicTranscodeError, readHeaderBytes } from "./transcoder.mjs";

export const name = "dsh-heic-preview";
export const inject = ["webServer"];

const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;

// ── Browser-trust security fence (mirrors @deepseek-ai/dsh-client-connection) ─

function header(headers, key) {
  const value = headers?.[key];
  return typeof value === "string" ? value : undefined;
}

function parseAuthority(authority) {
  try {
    return new URL(`http://${authority}`);
  } catch {
    return undefined;
  }
}

export function isLoopbackHostname(hostname) {
  if (hostname === "localhost" || hostname === "[::1]" || hostname === "::1") return true;
  const parts = hostname.split(".");
  return (
    parts.length === 4 &&
    parts[0] === "127" &&
    parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)
  );
}

function canonicalAuthority(entry, entryUrl) {
  const port = entryUrl.port !== "" ? entryUrl.port : new URL(`https://${entry}`).port;
  return port === "" ? entryUrl.hostname : `${entryUrl.hostname}:${port}`;
}

function isTrustedAuthority(hostUrl, trustedHosts) {
  return trustedHosts.some((entry) => {
    const entryUrl = parseAuthority(entry);
    if (entryUrl === undefined) return false;
    return canonicalAuthority(entry, entryUrl) === entryUrl.hostname
      ? entryUrl.hostname === hostUrl.hostname
      : entryUrl.host === hostUrl.host;
  });
}

export function isTrustedApiRequest(request, trustedHosts = []) {
  const host = header(request.headers, "host");
  if (host === undefined) return false;
  const hostUrl = parseAuthority(host);
  if (hostUrl === undefined) return false;
  if (!isLoopbackHostname(hostUrl.hostname) && !isTrustedAuthority(hostUrl, trustedHosts)) return false;
  if (header(request.headers, "sec-fetch-site") === "cross-site") return false;
  const origin = header(request.headers, "origin");
  if (origin === undefined) return true;
  try {
    return new URL(origin).host === hostUrl.host;
  } catch {
    return false;
  }
}

// ── Session working-directory resolution ─────────────────────────────────────

function sessionCwdOf(ctx, sessionId, clientCwd) {
  if (sessionId) {
    const sessions = ctx.get?.("sessions") ?? ctx.sessions;
    const session = sessions?.get?.(sessionId);
    const headerCwd = (session && ctx.get?.("workingDirectory")?.get?.(session)) ?? session?.header?.cwd;
    if (typeof headerCwd === "string" && headerCwd !== "") return headerCwd;
  }
  if (typeof clientCwd === "string" && clientCwd !== "") {
    return resolve(clientCwd);
  }
  return process.cwd();
}

function resolveRequestedPath(ctx, rawPath, sessionId, clientCwd) {
  if (typeof rawPath !== "string" || rawPath.trim() === "") {
    throw new HeicTranscodeError("bad-request", "path is required", 400);
  }
  if (rawPath.startsWith("/") || /^[A-Za-z]:[\\/]/.test(rawPath) || rawPath.startsWith("\\\\")) {
    return resolve(rawPath);
  }
  const cwd = sessionCwdOf(ctx, sessionId, clientCwd);
  return resolve(cwd, rawPath);
}

function readRequestBody(req, maxBytes) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    req.on("data", (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        rejectBody(new HeicTranscodeError("too-large", "Request body exceeds maximum image size", 413));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolveBody(Buffer.concat(chunks));
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      rejectBody(err);
    });
  });
}

function writeJsonError(res, error) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const status = error instanceof HeicTranscodeError ? error.status : 500;
  const code = error instanceof HeicTranscodeError ? error.code : "internal";
  const body = Buffer.from(
    JSON.stringify({
      ok: false,
      error: { code, message: error?.message ?? String(error) },
    }),
  );
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(body.length),
    "cache-control": "no-store",
  });
  res.end(body);
}

function contentDispositionAttachment(filename) {
  const fallback = filename.replace(/[^\x20-\x7E]/g, "_").replace(/["\\]/g, "_");
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

/**
 * Create the HTTP request handler for `/heic-preview/*` (exported for unit tests).
 * @param {any} ctx
 * @param {{ transcoder?: ReturnType<typeof createHeicTranscoder> }} [options]
 */
export function createHeicRouteHandler(ctx, options = {}) {
  const transcoder = options.transcoder ?? createHeicTranscoder();
  const fence = (req) => isTrustedApiRequest(req, ctx?.get?.("webRuntime")?.trustedHosts ?? []);

  return async function handleHeicRoute(req, res) {
    if (!fence(req)) {
      res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
      res.end("forbidden");
      return;
    }

    try {
      const url = new URL(req.url ?? "/", "http://dsh.internal");
      const pathname = url.pathname;

      // 1. GET/HEAD /heic-preview/image (or /heic-preview)
      if (
        (pathname === "/heic-preview" || pathname === "/heic-preview/" || pathname === "/heic-preview/image") &&
        (req.method === "GET" || req.method === "HEAD")
      ) {
        const rawPath = url.searchParams.get("path");
        const sessionId = url.searchParams.get("sessionId") ?? undefined;
        const clientCwd = url.searchParams.get("cwd") ?? undefined;
        const download = url.searchParams.get("download") === "1";
        const raw = url.searchParams.get("raw") === "1";
        const qualityParam = Number(url.searchParams.get("quality") ?? "");
        const quality = Number.isFinite(qualityParam) && qualityParam >= 10 && qualityParam <= 100 ? qualityParam : undefined;

        const targetPath = resolveRequestedPath(ctx, rawPath, sessionId, clientCwd);
        if (!isHeicExtension(targetPath)) {
          const hdr = await readHeaderBytes(targetPath, 64).catch(() => new Uint8Array());
          if (!isHeicMagicBytes(hdr)) {
            throw new HeicTranscodeError("unsupported-extension", "Only HEIC/HEIF files are served by /heic-preview", 415);
          }
        }

        if (raw && download) {
          const info = await stat(targetPath);
          if (!info.isFile()) throw new HeicTranscodeError("not-a-file", "Target is not a regular file", 400);
          const hdr = await readHeaderBytes(targetPath, 64);
          if (!isHeicMagicBytes(hdr)) throw new HeicTranscodeError("invalid-heic", "Invalid HEIC header", 415);
          res.writeHead(200, {
            "content-type": "image/heic",
            "content-length": String(info.size),
            "content-disposition": contentDispositionAttachment(basename(targetPath)),
            "cache-control": "no-cache",
          });
          if (req.method === "HEAD") {
            res.end();
            return;
          }
          const stream = createReadStream(targetPath);
          stream.on("error", () => res.destroy());
          stream.pipe(res);
          return;
        }

        const { jpegPath, etag } = await transcoder.transcodeFile(targetPath, { quality });
        if (!download && header(req.headers, "if-none-match") === etag) {
          res.writeHead(304, { etag, "cache-control": "private, max-age=60" });
          res.end();
          return;
        }

        const jpegStat = await stat(jpegPath);
        const headers = {
          "content-type": "image/jpeg",
          "content-length": String(jpegStat.size),
          etag,
          "cache-control": "private, max-age=60",
        };
        if (download) {
          headers["content-disposition"] = contentDispositionAttachment(toJpegFileName(basename(targetPath)));
        }
        res.writeHead(200, headers);
        if (req.method === "HEAD") {
          res.end();
          return;
        }
        const stream = createReadStream(jpegPath);
        stream.on("error", () => res.destroy());
        stream.pipe(res);
        return;
      }

      // 2. POST /heic-preview/transcode
      if (pathname === "/heic-preview/transcode" && req.method === "POST") {
        const contentType = (header(req.headers, "content-type") ?? "").toLowerCase();
        const qualityParam = Number(url.searchParams.get("quality") ?? "");
        const quality = Number.isFinite(qualityParam) && qualityParam >= 10 && qualityParam <= 100 ? qualityParam : undefined;

        if (contentType.includes("application/json")) {
          const bodyBuf = await readRequestBody(req, 64 * 1024);
          let payload;
          try {
            payload = JSON.parse(bodyBuf.toString("utf8"));
          } catch {
            throw new HeicTranscodeError("bad-json", "Invalid JSON payload", 400);
          }
          const targetPath = resolveRequestedPath(ctx, payload?.path, payload?.sessionId, payload?.cwd);
          const { jpegPath, etag } = await transcoder.transcodeFile(targetPath, {
            quality: payload?.quality ?? quality,
          });
          const jpegStat = await stat(jpegPath);
          res.writeHead(200, {
            "content-type": "image/jpeg",
            "content-length": String(jpegStat.size),
            etag,
            "cache-control": "no-store",
          });
          const stream = createReadStream(jpegPath);
          stream.on("error", () => res.destroy());
          stream.pipe(res);
          return;
        }

        // Raw binary HEIC bytes upload (Web browser / remote SSH workspace fallback)
        const rawBytes = await readRequestBody(req, MAX_UPLOAD_BYTES);
        const { jpegBuffer, etag } = await transcoder.transcodeBuffer(rawBytes, { quality });
        res.writeHead(200, {
          "content-type": "image/jpeg",
          "content-length": String(jpegBuffer.length),
          etag,
          "cache-control": "no-store",
        });
        res.end(jpegBuffer);
        return;
      }

      res.writeHead(405, { "content-type": "text/plain; charset=utf-8" });
      res.end("method or path not allowed");
    } catch (error) {
      writeJsonError(res, error);
    }
  };
}

export function apply(ctx) {
  const handler = createHeicRouteHandler(ctx);
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: "prefix",
        path: "/heic-preview",
        handler,
      }),
    "dsh-heic-preview: /heic-preview route",
  );
}
