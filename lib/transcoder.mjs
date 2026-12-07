/**
 * Cross-platform HEIC/HEIF -> JPEG transcoder with disk LRU cache & in-flight deduplication.
 *
 * Backend priority:
 *  1. macOS `/usr/bin/sips` (Apple ImageIO hardware-accelerated, ~100ms for 12MP, 0 dependencies)
 *  2. `heif-convert` (libheif CLI on Linux / macOS Homebrew)
 *  3. `magick` (ImageMagick v7)
 *  4. `ffmpeg` (FFmpeg HEVC still decoder)
 *  5. Optional npm `heic-convert` (pure JS/WASM fallback when installed)
 */
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, open, readdir, readFile, realpath, rm, stat, utimes, writeFile } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { isHeicMagicBytes } from "./heic-core.mjs";

const execFileAsync = promisify(execFile);

const DEFAULT_CACHE_DIR = join(tmpdir(), "dsh-heic-preview-cache-v1");
const DEFAULT_QUALITY = 88;
const MAX_CACHE_ENTRIES = 80;
const TRANSCODE_TIMEOUT_MS = 30_000;

export class HeicTranscodeError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {number} [status]
   */
  constructor(code, message, status = 400) {
    super(message);
    this.name = "HeicTranscodeError";
    this.code = code;
    this.status = status;
  }
}

/**
 * Read the first `length` bytes of a file to verify its magic signature without buffering 50MB.
 * @param {string} filePath
 * @param {number} [length]
 * @returns {Promise<Uint8Array>}
 */
export async function readHeaderBytes(filePath, length = 64) {
  const fh = await open(filePath, "r");
  try {
    const buf = Buffer.alloc(length);
    const { bytesRead } = await fh.read(buf, 0, length, 0);
    return new Uint8Array(buf.buffer, buf.byteOffset, bytesRead);
  } finally {
    await fh.close();
  }
}

async function fileExists(p) {
  try {
    await access(p, fsConstants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Try available system CLI or WASM transcoders in priority order to convert `inputPath` -> `outputPath` (JPEG).
 * @param {string} inputPath
 * @param {string} outputPath
 * @param {number} quality - 1..100
 * @returns {Promise<string>} backend identifier that succeeded
 */
async function runTranscodeBackends(inputPath, outputPath, quality) {
  const q = Math.max(10, Math.min(100, Math.round(quality || DEFAULT_QUALITY)));
  const errors = [];

  // 1. macOS native Apple ImageIO via /usr/bin/sips
  if (process.platform === "darwin") {
    try {
      await execFileAsync(
        "/usr/bin/sips",
        ["-s", "format", "jpeg", "-s", "formatOptions", String(q), inputPath, "--out", outputPath],
        { timeout: TRANSCODE_TIMEOUT_MS },
      );
      if (await fileExists(outputPath)) return "sips";
    } catch (err) {
      errors.push(`sips: ${err?.stderr?.trim() || err?.message || String(err)}`);
    }
  }

  // 2. libheif CLI (heif-convert)
  for (const cmd of ["heif-convert", "/opt/homebrew/bin/heif-convert", "/usr/local/bin/heif-convert"]) {
    try {
      await execFileAsync(cmd, ["-q", String(q), inputPath, outputPath], { timeout: TRANSCODE_TIMEOUT_MS });
      if (await fileExists(outputPath)) return "heif-convert";
    } catch (err) {
      if (err?.code !== "ENOENT") errors.push(`${cmd}: ${err?.message || String(err)}`);
    }
  }

  // 3. ImageMagick v7 (magick)
  try {
    await execFileAsync(
      "magick",
      [`${inputPath}[0]`, "-auto-orient", "-quality", String(q), outputPath],
      { timeout: TRANSCODE_TIMEOUT_MS },
    );
    if (await fileExists(outputPath)) return "magick";
  } catch (err) {
    if (err?.code !== "ENOENT") errors.push(`magick: ${err?.message || String(err)}`);
  }

  // 4. FFmpeg
  try {
    const qscale = Math.max(2, Math.min(15, Math.round((100 - q) / 6) + 2));
    await execFileAsync(
      "ffmpeg",
      ["-y", "-v", "error", "-i", inputPath, "-frames:v", "1", "-q:v", String(qscale), outputPath],
      { timeout: TRANSCODE_TIMEOUT_MS },
    );
    if (await fileExists(outputPath)) return "ffmpeg";
  } catch (err) {
    if (err?.code !== "ENOENT") errors.push(`ffmpeg: ${err?.message || String(err)}`);
  }

  // 5. Optional pure-JS/WASM npm package `heic-convert`
  try {
    const mod = await import("heic-convert");
    const convert = mod.default ?? mod;
    const inputBuffer = await readFile(inputPath);
    const outBuffer = await convert({
      buffer: inputBuffer,
      format: "JPEG",
      quality: q / 100,
    });
    await writeFile(outputPath, Buffer.from(outBuffer));
    return "heic-convert";
  } catch (err) {
    if (err?.code !== "ERR_MODULE_NOT_FOUND") {
      errors.push(`heic-convert: ${err?.message || String(err)}`);
    }
  }

  throw new HeicTranscodeError(
    "transcode-failed",
    `Unable to decode HEIC image. Ensure macOS sips, libheif (heif-convert), ImageMagick (magick), FFmpeg, or heic-convert is available.${errors.length > 0 ? ` Details: ${errors.join("; ")}` : ""}`,
    500,
  );
}

/**
 * Create a reusable HEIC transcoder service with bounded disk caching.
 * @param {{ cacheDir?: string, maxCacheEntries?: number, defaultQuality?: number }} [options]
 */
export function createHeicTranscoder(options = {}) {
  const cacheDir = options.cacheDir ?? DEFAULT_CACHE_DIR;
  const maxCacheEntries = options.maxCacheEntries ?? MAX_CACHE_ENTRIES;
  const defaultQuality = options.defaultQuality ?? DEFAULT_QUALITY;
  /** @type {Map<string, Promise<{ jpegPath: string, etag: string }>>} */
  const inflight = new Map();
  let dirReady = false;

  async function ensureCacheDir() {
    if (dirReady) return;
    await mkdir(cacheDir, { recursive: true });
    dirReady = true;
  }

  async function pruneCacheIfNeeded() {
    try {
      const names = (await readdir(cacheDir)).filter((n) => n.endsWith(".jpg"));
      if (names.length <= maxCacheEntries) return;
      const entries = await Promise.all(
        names.map(async (name) => {
          const full = join(cacheDir, name);
          try {
            const st = await stat(full);
            return { full, mtimeMs: st.mtimeMs };
          } catch {
            return null;
          }
        }),
      );
      const valid = entries.filter(Boolean).sort((a, b) => a.mtimeMs - b.mtimeMs);
      const toDelete = valid.slice(0, Math.max(0, valid.length - maxCacheEntries));
      await Promise.all(toDelete.map((item) => rm(item.full, { force: true }).catch(() => {})));
    } catch {
      // Cache pruning is best-effort.
    }
  }

  /**
   * Transcode an on-disk `.heic` / `.heif` file to a cached `.jpg` file.
   * @param {string} filePath
   * @param {{ quality?: number, maxBytes?: number }} [opts]
   * @returns {Promise<{ jpegPath: string, etag: string }>}
   */
  async function transcodeFile(filePath, opts = {}) {
    const quality = opts.quality ?? defaultQuality;
    const maxBytes = opts.maxBytes ?? 100 * 1024 * 1024;

    let canonical;
    let info;
    try {
      canonical = await realpath(filePath);
      info = await stat(canonical);
    } catch {
      throw new HeicTranscodeError("not-found", `HEIC file not found: "${filePath}"`, 404);
    }
    if (!info.isFile()) {
      throw new HeicTranscodeError("not-a-file", `"${filePath}" is not a regular file`, 400);
    }
    if (info.size === 0) {
      throw new HeicTranscodeError("empty-file", "HEIC file is empty", 400);
    }
    if (info.size > maxBytes) {
      throw new HeicTranscodeError("too-large", `HEIC file exceeds ${Math.round(maxBytes / (1024 * 1024))}MB limit`, 413);
    }

    const header = await readHeaderBytes(canonical, 64);
    if (!isHeicMagicBytes(header)) {
      throw new HeicTranscodeError("invalid-heic", "File does not have a valid HEIC/HEIF ftyp header", 415);
    }

    const key = createHash("sha256")
      .update(`file:${canonical}:${info.size}:${Math.trunc(info.mtimeMs)}:q${quality}`)
      .digest("hex")
      .slice(0, 32);
    const etag = `"heic-${key}"`;
    const cachedJpeg = join(cacheDir, `${key}.jpg`);

    await ensureCacheDir();
    if (await fileExists(cachedJpeg)) {
      const now = new Date();
      utimes(cachedJpeg, now, now).catch(() => {});
      return { jpegPath: cachedJpeg, etag };
    }

    let pending = inflight.get(key);
    if (!pending) {
      pending = (async () => {
        const tmpOut = join(cacheDir, `${key}.${randomUUID()}.tmp.jpg`);
        try {
          await runTranscodeBackends(canonical, tmpOut, quality);
          const outStat = await stat(tmpOut);
          if (outStat.size === 0) {
            throw new HeicTranscodeError("transcode-empty", "Transcoder produced an empty JPEG output", 500);
          }
          // Atomic rename within same cacheDir
          const { rename } = await import("node:fs/promises");
          await rename(tmpOut, cachedJpeg);
          void pruneCacheIfNeeded();
          return { jpegPath: cachedJpeg, etag };
        } finally {
          await rm(tmpOut, { force: true }).catch(() => {});
        }
      })();
      inflight.set(key, pending);
      pending.finally(() => {
        if (inflight.get(key) === pending) inflight.delete(key);
      }).catch(() => {});
    }
    return pending;
  }

  /**
   * Transcode an uploaded raw HEIC/HEIF buffer to a cached `.jpg` Buffer.
   * @param {Uint8Array | Buffer} bytes
   * @param {{ quality?: number, maxBytes?: number }} [opts]
   * @returns {Promise<{ jpegBuffer: Buffer, etag: string }>}
   */
  async function transcodeBuffer(bytes, opts = {}) {
    const quality = opts.quality ?? defaultQuality;
    const maxBytes = opts.maxBytes ?? 100 * 1024 * 1024;
    if (!bytes || bytes.byteLength === 0) {
      throw new HeicTranscodeError("empty-file", "Uploaded HEIC payload is empty", 400);
    }
    if (bytes.byteLength > maxBytes) {
      throw new HeicTranscodeError("too-large", `Uploaded HEIC exceeds ${Math.round(maxBytes / (1024 * 1024))}MB limit`, 413);
    }
    const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (!isHeicMagicBytes(view)) {
      throw new HeicTranscodeError("invalid-heic", "Uploaded payload does not have a valid HEIC/HEIF ftyp header", 415);
    }

    const digest = createHash("sha256").update(view).update(`:q${quality}`).digest("hex").slice(0, 32);
    const etag = `"heic-${digest}"`;
    const cachedJpeg = join(cacheDir, `${digest}.jpg`);

    await ensureCacheDir();
    if (await fileExists(cachedJpeg)) {
      const now = new Date();
      utimes(cachedJpeg, now, now).catch(() => {});
      return { jpegBuffer: await readFile(cachedJpeg), etag };
    }

    let pending = inflight.get(digest);
    if (!pending) {
      pending = (async () => {
        const id = randomUUID();
        const tmpIn = join(cacheDir, `${digest}.${id}.tmp.heic`);
        const tmpOut = join(cacheDir, `${digest}.${id}.tmp.jpg`);
        try {
          await writeFile(tmpIn, view);
          await runTranscodeBackends(tmpIn, tmpOut, quality);
          const { rename } = await import("node:fs/promises");
          await rename(tmpOut, cachedJpeg);
          void pruneCacheIfNeeded();
          return { jpegPath: cachedJpeg, etag };
        } finally {
          await rm(tmpIn, { force: true }).catch(() => {});
          await rm(tmpOut, { force: true }).catch(() => {});
        }
      })();
      inflight.set(digest, pending);
      pending.finally(() => {
        if (inflight.get(digest) === pending) inflight.delete(digest);
      }).catch(() => {});
    }

    const { jpegPath } = await pending;
    return { jpegBuffer: await readFile(jpegPath), etag };
  }

  return {
    cacheDir,
    transcodeFile,
    transcodeBuffer,
  };
}
