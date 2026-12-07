/**
 * dsh-heic-preview shared pure helpers (Node + Browser).
 * Zero runtime dependencies; unit-tested in Node and inlined into lib/client.js.
 */

export const HEIC_EXTENSIONS = ["heic", "heif"];

export const HEIC_MIME_TYPES = [
  "image/heic",
  "image/heif",
  "image/heic-sequence",
  "image/heif-sequence",
];

/** ISO BMFF `ftyp` major/compatible brands that identify HEIC / HEIF containers. */
export const HEIC_FTYP_BRANDS = [
  "heic",
  "heix",
  "hevc",
  "hevx",
  "heim",
  "heis",
  "hevm",
  "hevs",
  "mif1",
  "msf1",
];

/**
 * Check whether a file name or path ends with `.heic` or `.heif`.
 * @param {string} nameOrPath
 * @returns {boolean}
 */
export function isHeicExtension(nameOrPath) {
  if (typeof nameOrPath !== "string" || nameOrPath.length === 0) return false;
  const clean = nameOrPath.split(/[?#]/)[0];
  return /\.(?:heic|heif)$/i.test(clean);
}

/**
 * Check whether a MIME string represents HEIC / HEIF.
 * @param {string} mime
 * @returns {boolean}
 */
export function isHeicMime(mime) {
  if (typeof mime !== "string" || mime.length === 0) return false;
  const normalized = mime.split(";")[0].trim().toLowerCase();
  return HEIC_MIME_TYPES.includes(normalized);
}

/**
 * Check whether a browser File-like object (`{ name, type }`) is HEIC / HEIF.
 * macOS Photos / Finder drags may report `image/heic` or an empty `type` with `.heic` extension.
 * @param {{ name?: string, type?: string } | null | undefined} file
 * @returns {boolean}
 */
export function isHeicFileLike(file) {
  if (!file || typeof file !== "object") return false;
  return isHeicMime(file.type ?? "") || isHeicExtension(file.name ?? "");
}

/**
 * Verify ISO Base Media File Format (`ftyp`) header bytes for HEIC/HEIF brands.
 * Layout:
 *   bytes 0..3: uint32 big-endian box size (>= 16)
 *   bytes 4..7: ASCII "ftyp"
 *   bytes 8..11: major_brand (4 ASCII chars)
 *   bytes 12..15: minor_version
 *   bytes 16..boxSize-1: compatible_brands[] (each 4 ASCII chars)
 * @param {Uint8Array} bytes - at least the first 16..64 bytes of the file.
 * @returns {boolean}
 */
export function isHeicMagicBytes(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 12) return false;
  if (
    bytes[4] !== 0x66 || // 'f'
    bytes[5] !== 0x74 || // 't'
    bytes[6] !== 0x79 || // 'y'
    bytes[7] !== 0x70    // 'p'
  ) {
    return false;
  }
  const boxSize =
    ((bytes[0] << 24) >>> 0) +
    ((bytes[1] << 16) >>> 0) +
    ((bytes[2] << 8) >>> 0) +
    bytes[3];
  const limit = Math.min(bytes.byteLength, boxSize >= 16 ? boxSize : 64, 128);
  const readBrand = (offset) =>
    String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]).toLowerCase();

  if (HEIC_FTYP_BRANDS.includes(readBrand(8))) return true;
  for (let offset = 16; offset + 4 <= limit; offset += 4) {
    if (HEIC_FTYP_BRANDS.includes(readBrand(offset))) return true;
  }
  return false;
}

/**
 * Convert a `.heic` / `.heif` filename into a `.jpg` filename.
 * @param {string} name
 * @returns {string}
 */
export function toJpegFileName(name) {
  if (typeof name !== "string" || name.trim() === "") return "photo.jpg";
  const base = name.replace(/[/\\]+$/, "").split(/[/\\]/).pop() || "photo";
  if (/\.(?:heic|heif)$/i.test(base)) {
    return base.replace(/\.(?:heic|heif)$/i, ".jpg");
  }
  return `${base}.jpg`;
}

/**
 * Parse DSH `dsh-resource://file/...` URI into `{ scope, sessionId?, path }`.
 * Mirrors `@deepseek-ai/dsh-util-workspace-path`'s `parseFileAddress`.
 * @param {string} address
 * @returns {{ scope: 'session', sessionId: string, path: string } | { scope: 'absolute', path: string } | undefined}
 */
export function parseDshFileAddress(address) {
  const PREFIX = "dsh-resource://file/";
  if (typeof address !== "string" || !address.startsWith(PREFIX)) return undefined;
  try {
    const end = address.search(/[?#]/);
    const tail = address.slice(PREFIX.length, end === -1 ? undefined : end);
    const parts = tail.split("/");
    const scope = parts[0];
    const rest = parts.slice(1);
    if (scope === "session") {
      const id = rest[0];
      const segments = rest.slice(1);
      if (!id || segments.length === 0) return undefined;
      return {
        scope: "session",
        sessionId: decodeURIComponent(id),
        path: segments.map(decodeURIComponent).join("/"),
      };
    }
    if (scope === "absolute") {
      const unc = rest[0] === "" && rest.length > 1;
      const segments = (unc ? rest.slice(1) : rest).map(decodeURIComponent);
      if (segments.length === 0 || segments[0] === "") return undefined;
      if (unc) return { scope: "absolute", path: `//${segments.join("/")}` };
      const isDrive = /^[A-Za-z]:$/.test(segments[0]);
      return {
        scope: "absolute",
        path: isDrive ? segments.join("/") : `/${segments.join("/")}`,
      };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Build the `/heic-preview/image` endpoint URL.
 * @param {{ path: string, sessionId?: string, cwd?: string, rev?: number | string, download?: boolean, raw?: boolean }} opts
 * @returns {string}
 */
export function buildHeicPreviewUrl(opts) {
  const params = new URLSearchParams();
  params.set("path", opts.path);
  if (opts.sessionId) params.set("sessionId", opts.sessionId);
  if (opts.cwd) params.set("cwd", opts.cwd);
  if (opts.rev !== undefined && opts.rev !== null) params.set("rev", String(opts.rev));
  if (opts.download) params.set("download", "1");
  if (opts.raw) params.set("raw", "1");
  return `/heic-preview/image?${params.toString()}`;
}
