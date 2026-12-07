/*!
 * dsh-heic-preview — browser client bundle.
 *
 * Provides three capabilities in DeepSeek Harness:
 *  1. Composer Drag & Drop / Paste / File-Picker HEIC -> JPEG auto-transcoding
 *     (photos dragged from macOS Photos.app or Finder appear immediately as
 *     image attachment thumbnails and work with all multimodal LLMs).
 *  2. Official right-sidebar preview (`@deepseek-ai/dsh-client-ui-sidebar-documentpreview`
 *     via `ctx.documentPreviews` + `sidebar.right.tab.document` slot).
 *  3. Optional `dsh-better-sidebar` file viewer registration (`ctx.betterSidebar`).
 */
window.__ModuleLoader__.load({
  id: "dsh-heic-preview",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    "use strict";

    const React = require("react");
    const { useCallback, useEffect, useMemo, useRef, useState } = React;
    const h = React.createElement;

    /**
 * dsh-heic-preview shared pure helpers (Node + Browser).
 * Zero runtime dependencies; unit-tested in Node and inlined into lib/client.js.
 */

const HEIC_EXTENSIONS = ["heic", "heif"];

const HEIC_MIME_TYPES = [
  "image/heic",
  "image/heif",
  "image/heic-sequence",
  "image/heif-sequence",
];

/** ISO BMFF `ftyp` major/compatible brands that identify HEIC / HEIF containers. */
const HEIC_FTYP_BRANDS = [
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
function isHeicExtension(nameOrPath) {
  if (typeof nameOrPath !== "string" || nameOrPath.length === 0) return false;
  const clean = nameOrPath.split(/[?#]/)[0];
  return /\.(?:heic|heif)$/i.test(clean);
}

/**
 * Check whether a MIME string represents HEIC / HEIF.
 * @param {string} mime
 * @returns {boolean}
 */
function isHeicMime(mime) {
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
function isHeicFileLike(file) {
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
function isHeicMagicBytes(bytes) {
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
function toJpegFileName(name) {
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
function parseDshFileAddress(address) {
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
function buildHeicPreviewUrl(opts) {
  const params = new URLSearchParams();
  params.set("path", opts.path);
  if (opts.sessionId) params.set("sessionId", opts.sessionId);
  if (opts.cwd) params.set("cwd", opts.cwd);
  if (opts.rev !== undefined && opts.rev !== null) params.set("rev", String(opts.rev));
  if (opts.download) params.set("download", "1");
  if (opts.raw) params.set("raw", "1");
  return `/heic-preview/image?${params.toString()}`;
}


    const HEIC_DOCUMENT_PREVIEW_ID = "dsh-heic-preview/document";
    const syntheticEvents = new WeakSet();

    function isZhLocale() {
      try {
        const lang = (document.documentElement.lang || navigator.language || "").toLowerCase();
        return lang.startsWith("zh");
      } catch {
        return true;
      }
    }

    function copy() {
      const zh = isZhLocale();
      return zh
        ? {
            viewerTitle: "HEIC 图片",
            convertingOne: "正在转换 HEIC 照片…",
            convertingMany: (n) => `正在转换 ${n} 张 HEIC 照片…`,
            convertFailed: "HEIC 照片转换失败，已按原文件附加",
            loading: "正在解码 HEIC 图片…",
            failed: "无法解码或加载该 HEIC 图片",
            fit: "适应窗口",
            actual: "1:1",
            zoomIn: "放大",
            zoomOut: "缩小",
            downloadJpg: "下载 JPG",
            downloadRaw: "原图 HEIC",
          }
        : {
            viewerTitle: "HEIC Image",
            convertingOne: "Converting HEIC photo…",
            convertingMany: (n) => `Converting ${n} HEIC photos…`,
            convertFailed: "HEIC conversion failed; attached original file",
            loading: "Decoding HEIC image…",
            failed: "Failed to decode or load this HEIC image",
            fit: "Fit",
            actual: "1:1",
            zoomIn: "Zoom in",
            zoomOut: "Zoom out",
            downloadJpg: "Download JPG",
            downloadRaw: "Original HEIC",
          };
    }

    // ── Host transcode client (Desktop zero-copy path -> raw bytes fallback) ──

    async function transcodeBrowserHeicFile(file) {
      let hostPath = "";
      try {
        const bridge = globalThis.__DSH_HOST_PATHS__;
        if (bridge && typeof bridge.pathFor === "function") {
          hostPath = bridge.pathFor(file) || "";
        }
      } catch {
        hostPath = "";
      }

      let response = null;
      if (hostPath !== "") {
        try {
          const res = await fetch("/heic-preview/transcode", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ path: hostPath }),
          });
          if (res.ok) response = res;
        } catch {
          response = null;
        }
      }

      if (response === null) {
        const bytes = await file.arrayBuffer();
        const res = await fetch("/heic-preview/transcode", {
          method: "POST",
          headers: { "content-type": "application/octet-stream" },
          body: bytes,
        });
        if (!res.ok) {
          let detail = `HTTP ${res.status}`;
          try {
            const errJson = await res.json();
            if (errJson?.error?.message) detail = errJson.error.message;
          } catch {}
          throw new Error(detail);
        }
        response = res;
      }

      const jpegBlob = await response.blob();
      if (!jpegBlob || jpegBlob.size === 0) {
        throw new Error("Empty JPEG output");
      }
      return new File([jpegBlob], toJpegFileName(file.name || "photo.heic"), {
        type: "image/jpeg",
        lastModified: file.lastModified || Date.now(),
      });
    }

    // ── Non-blocking floating conversion pill near composer ──────────────────

    function showConvertingBanner(anchorEl, text, isError = false) {
      try {
        const doc = anchorEl?.ownerDocument || document;
        const badge = doc.createElement("div");
        badge.setAttribute("data-heic-converting-toast", "1");
        Object.assign(badge.style, {
          position: "fixed",
          zIndex: "99999",
          padding: "6px 12px",
          borderRadius: "999px",
          fontSize: "12px",
          lineHeight: "18px",
          fontWeight: "500",
          color: isError ? "#ffb4ab" : "var(--dsw-alias-label-primary, #e6e8ee)",
          background: isError
            ? "rgba(120, 28, 28, 0.92)"
            : "var(--dsw-alias-bg-elevated, rgba(32, 35, 44, 0.92))",
          border: "1px solid var(--dsw-alias-border-default, rgba(255, 255, 255, 0.14))",
          boxShadow: "0 6px 20px rgba(0, 0, 0, 0.28)",
          backdropFilter: "blur(10px)",
          pointerEvents: "none",
          transition: "opacity 160ms ease",
          opacity: "1",
        });
        const rect = anchorEl?.getBoundingClientRect?.();
        if (rect && rect.width > 0) {
          badge.style.left = `${Math.round(rect.left + rect.width / 2)}px`;
          badge.style.top = `${Math.max(12, Math.round(rect.top - 38))}px`;
          badge.style.transform = "translateX(-50%)";
        } else {
          badge.style.right = "24px";
          badge.style.bottom = "96px";
        }
        badge.textContent = text;
        doc.body.appendChild(badge);
        return () => {
          badge.style.opacity = "0";
          setTimeout(() => badge.remove(), 180);
        };
      } catch {
        return () => {};
      }
    }

    function findActiveComposerCard() {
      const cards = [...document.querySelectorAll("[data-composer-card]")];
      return cards.find((el) => el.isConnected && el.closest("[inert], [hidden]") === null) || null;
    }

    // ── 1. Composer Drop / Paste / File-Picker Capture Interceptor ───────────

    function installComposerHeicInterceptor() {
      async function convertBatch(rawFiles, directorySet, anchorCard) {
        const t = copy();
        const heicCount = rawFiles.filter((f) => !directorySet.has(f) && isHeicFileLike(f)).length;
        const dismiss = showConvertingBanner(
          anchorCard,
          heicCount > 1 ? t.convertingMany(heicCount) : t.convertingOne,
        );
        let hadFailure = false;
        try {
          const results = await Promise.all(
            rawFiles.map(async (file) => {
              if (directorySet.has(file) || !isHeicFileLike(file)) return file;
              try {
                return await transcodeBrowserHeicFile(file);
              } catch (err) {
                hadFailure = true;
                console.warn("[dsh-heic-preview] Failed to transcode HEIC file:", file?.name, err);
                return file;
              }
            }),
          );
          return results;
        } finally {
          dismiss();
          if (hadFailure) {
            const dismissErr = showConvertingBanner(anchorCard, t.convertFailed, true);
            setTimeout(dismissErr, 2600);
          }
        }
      }

      const onDropCapture = (event) => {
        if (syntheticEvents.has(event)) return;
        const dt = event.dataTransfer;
        if (!dt || !dt.types || !dt.types.includes("Files")) return;
        const rawFiles = [...dt.files];
        if (rawFiles.length === 0) return;

        // Snapshot directory items synchronously before stopping the event.
        const directorySet = new Set();
        let fileIdx = 0;
        if (dt.items) {
          for (const item of dt.items) {
            if (item.kind !== "file") continue;
            const f = rawFiles[fileIdx++];
            if (typeof item.webkitGetAsEntry === "function" && item.webkitGetAsEntry()?.isDirectory === true && f) {
              directorySet.add(f);
            }
          }
        }

        const hasHeic = rawFiles.some((f) => !directorySet.has(f) && isHeicFileLike(f));
        if (!hasHeic) return;

        const composerCard = findActiveComposerCard();
        if (!composerCard) return;

        const dropTarget =
          event.target instanceof Element && event.target.isConnected ? event.target : composerCard;

        event.preventDefault();
        event.stopImmediatePropagation();

        // Dismiss DSH's DropOverlay immediately while transcoding completes (~100ms).
        try {
          window.dispatchEvent(new DragEvent("dragend"));
        } catch {
          window.dispatchEvent(new Event("dragend"));
        }

        void (async () => {
          const converted = await convertBatch(rawFiles, directorySet, composerCard);
          const nonDirFiles = converted.filter((f) => !directorySet.has(f));
          if (nonDirFiles.length === 0) return;
          const nextDt = new DataTransfer();
          for (const f of nonDirFiles) nextDt.items.add(f);
          const synthetic = new DragEvent("drop", {
            bubbles: true,
            cancelable: true,
            dataTransfer: nextDt,
          });
          syntheticEvents.add(synthetic);
          (dropTarget.isConnected ? dropTarget : composerCard).dispatchEvent(synthetic);
        })();
      };

      const onPasteCapture = (event) => {
        if (syntheticEvents.has(event)) return;
        const cb = event.clipboardData;
        if (!cb || !cb.items) return;

        const rawFiles = [];
        const directorySet = new Set();
        for (const item of cb.items) {
          if (item.kind !== "file") continue;
          const file = item.getAsFile();
          if (!file) continue;
          rawFiles.push(file);
          if (typeof item.webkitGetAsEntry === "function" && item.webkitGetAsEntry()?.isDirectory === true) {
            directorySet.add(file);
          }
        }
        if (!rawFiles.some((f) => !directorySet.has(f) && isHeicFileLike(f))) return;

        const composerCard = findActiveComposerCard();
        if (!composerCard) return;

        const plainText = cb.getData("text/plain") || "";
        const pasteTarget =
          event.target instanceof Node && event.target.isConnected ? event.target : composerCard;

        event.preventDefault();
        event.stopImmediatePropagation();

        void (async () => {
          const converted = await convertBatch(rawFiles, directorySet, composerCard);
          const nextDt = new DataTransfer();
          if (plainText !== "") nextDt.setData("text/plain", plainText);
          for (const f of converted) {
            if (!directorySet.has(f)) nextDt.items.add(f);
          }
          const synthetic = new ClipboardEvent("paste", {
            bubbles: true,
            cancelable: true,
            clipboardData: nextDt,
          });
          syntheticEvents.add(synthetic);
          (pasteTarget.isConnected ? pasteTarget : composerCard).dispatchEvent(synthetic);
        })();
      };

      const onClickCapture = (event) => {
        const el = event.target;
        if (!(el instanceof HTMLInputElement) || el.type !== "file") return;
        if (!el.closest("[data-composer-card]")) return;
        const accept = el.getAttribute("accept");
        if (accept && accept.includes("image/jpeg") && !accept.includes("image/heic")) {
          el.setAttribute("accept", `${accept},image/heic,image/heif,.heic,.heif`);
        }
      };

      const onChangeCapture = (event) => {
        if (syntheticEvents.has(event)) return;
        const input = event.target;
        if (!(input instanceof HTMLInputElement) || input.type !== "file") return;
        const composerCard = input.closest("[data-composer-card]");
        if (!composerCard || !input.files || input.files.length === 0) return;

        const rawFiles = [...input.files];
        if (!rawFiles.some(isHeicFileLike)) return;

        event.stopImmediatePropagation();

        void (async () => {
          const converted = await convertBatch(rawFiles, new Set(), composerCard);
          const nextDt = new DataTransfer();
          for (const f of converted) nextDt.items.add(f);
          input.files = nextDt.files;
          const synthetic = new Event("change", { bubbles: true });
          syntheticEvents.add(synthetic);
          input.dispatchEvent(synthetic);
        })();
      };

      window.addEventListener("drop", onDropCapture, true);
      window.addEventListener("paste", onPasteCapture, true);
      window.addEventListener("click", onClickCapture, true);
      window.addEventListener("change", onChangeCapture, true);

      return () => {
        window.removeEventListener("drop", onDropCapture, true);
        window.removeEventListener("paste", onPasteCapture, true);
        window.removeEventListener("click", onClickCapture, true);
        window.removeEventListener("change", onChangeCapture, true);
      };
    }

    // ── 2. Shared Zoomable HEIC Sidebar Preview Component ────────────────────

    function IconImageOutline16(size = 16) {
      return h(
        "svg",
        {
          width: size,
          height: size,
          viewBox: "0 0 16 16",
          fill: "none",
          xmlns: "http://www.w3.org/2000/svg",
        },
        [
          h("rect", {
            key: "r",
            x: 1.75,
            y: 2.5,
            width: 12.5,
            height: 11,
            rx: 2,
            stroke: "currentColor",
            strokeWidth: 1.4,
          }),
          h("circle", {
            key: "c",
            cx: 5.5,
            cy: 6,
            r: 1.2,
            fill: "currentColor",
          }),
          h("path", {
            key: "p",
            d: "M2.5 12l3.4-3.4a1 1 0 0 1 1.4 0L9.5 10.8l1.6-1.6a1 1 0 0 1 1.4 0l1.5 1.5",
            stroke: "currentColor",
            strokeWidth: 1.4,
            strokeLinecap: "round",
            strokeLinejoin: "round",
          }),
        ],
      );
    }

    function HeicViewerSurface({ sessionId, path, cwd, revision = 0, readRemoteBytes, onLoaded, onFailed }) {
      const t = copy();
      const directUrl = useMemo(
        () => buildHeicPreviewUrl({ sessionId, path, cwd, rev: revision }),
        [sessionId, path, cwd, revision],
      );
      const downloadJpgUrl = useMemo(
        () => buildHeicPreviewUrl({ sessionId, path, cwd, rev: revision, download: true }),
        [sessionId, path, cwd, revision],
      );
      const downloadRawUrl = useMemo(
        () => buildHeicPreviewUrl({ sessionId, path, cwd, rev: revision, download: true, raw: true }),
        [sessionId, path, cwd, revision],
      );

      const [imgSrc, setImgSrc] = useState(directUrl);
      const [status, setStatus] = useState("loading"); // 'loading' | 'ready' | 'failed'
      const [dimensions, setDimensions] = useState(null);
      const [zoomMode, setZoomMode] = useState("fit"); // 'fit' | number (scale)
      const [dragging, setDragging] = useState(false);
      const triedFallbackRef = useRef(false);
      const blobUrlRef = useRef(null);
      const viewportRef = useRef(null);
      const dragStartRef = useRef(null);

      useEffect(() => {
        triedFallbackRef.current = false;
        if (blobUrlRef.current) {
          URL.revokeObjectURL(blobUrlRef.current);
          blobUrlRef.current = null;
        }
        setImgSrc(directUrl);
        setStatus("loading");
        setDimensions(null);
      }, [directUrl]);

      useEffect(() => {
        return () => {
          if (blobUrlRef.current) {
            URL.revokeObjectURL(blobUrlRef.current);
            blobUrlRef.current = null;
          }
        };
      }, []);

      const handleImgLoad = useCallback(
        (e) => {
          const el = e.currentTarget;
          setDimensions({ width: el.naturalWidth, height: el.naturalHeight });
          setStatus("ready");
          onLoaded?.();
        },
        [onLoaded],
      );

      const handleImgError = useCallback(() => {
        if (!triedFallbackRef.current && typeof readRemoteBytes === "function" && sessionId) {
          triedFallbackRef.current = true;
          void (async () => {
            try {
              const res = await readRemoteBytes(sessionId, path);
              const bytes = res?.ok ? res.value?.data : res?.data;
              if (!bytes || bytes.byteLength === 0) throw new Error("No remote bytes");
              const resp = await fetch("/heic-preview/transcode", {
                method: "POST",
                headers: { "content-type": "application/octet-stream" },
                body: bytes,
              });
              if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
              const blob = await resp.blob();
              const objUrl = URL.createObjectURL(blob);
              blobUrlRef.current = objUrl;
              setImgSrc(objUrl);
            } catch {
              setStatus("failed");
              onFailed?.();
            }
          })();
          return;
        }
        setStatus("failed");
        onFailed?.();
      }, [readRemoteBytes, sessionId, path, onFailed]);

      const currentScale = typeof zoomMode === "number" ? zoomMode : 1;
      const stepZoom = (delta) => {
        setZoomMode((prev) => {
          const base = typeof prev === "number" ? prev : 1;
          const next = Math.round(Math.max(0.1, Math.min(5, base + delta)) * 100) / 100;
          return next;
        });
      };

      const onWheel = useCallback((e) => {
        if (!e.ctrlKey && !e.metaKey) return;
        e.preventDefault();
        const factor = e.deltaY < 0 ? 0.15 : -0.15;
        stepZoom(factor);
      }, []);

      const onMouseDown = useCallback(
        (e) => {
          if (zoomMode === "fit" || e.button !== 0) return;
          const vp = viewportRef.current;
          if (!vp) return;
          e.preventDefault();
          setDragging(true);
          dragStartRef.current = {
            x: e.clientX,
            y: e.clientY,
            scrollLeft: vp.scrollLeft,
            scrollTop: vp.scrollTop,
          };
        },
        [zoomMode],
      );

      useEffect(() => {
        if (!dragging) return;
        const onMove = (e) => {
          const vp = viewportRef.current;
          const start = dragStartRef.current;
          if (!vp || !start) return;
          vp.scrollLeft = start.scrollLeft - (e.clientX - start.x);
          vp.scrollTop = start.scrollTop - (e.clientY - start.y);
        };
        const onUp = () => setDragging(false);
        window.addEventListener("mousemove", onMove);
        window.addEventListener("mouseup", onUp);
        return () => {
          window.removeEventListener("mousemove", onMove);
          window.removeEventListener("mouseup", onUp);
        };
      }, [dragging]);

      const btnStyle = (active = false) => ({
        padding: "3px 8px",
        fontSize: "12px",
        lineHeight: "16px",
        borderRadius: "5px",
        border: "1px solid var(--dsw-alias-border-default, rgba(128, 128, 128, 0.25))",
        background: active
          ? "var(--dsw-alias-bg-active, rgba(76, 141, 255, 0.18))"
          : "var(--dsw-alias-bg-surface, transparent)",
        color: "var(--dsw-alias-label-primary, inherit)",
        cursor: "pointer",
        userSelect: "none",
      });

      const linkStyle = {
        fontSize: "12px",
        color: "var(--dsw-alias-link-normal, #4c8dff)",
        textDecoration: "none",
        whiteSpace: "nowrap",
      };

      return h(
        "div",
        {
          "data-heic-preview": "1",
          style: {
            display: "flex",
            flexDirection: "column",
            width: "100%",
            height: "100%",
            minHeight: "240px",
            boxSizing: "border-box",
            overflow: "hidden",
          },
        },
        [
          // Toolbar
          h(
            "div",
            {
              key: "toolbar",
              style: {
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: "8px",
                padding: "6px 12px",
                borderBottom: "1px solid var(--dsw-alias-border-subtle, rgba(128, 128, 128, 0.16))",
                fontSize: "12px",
                color: "var(--dsw-alias-label-secondary, #8b90a0)",
                flex: "none",
                flexWrap: "wrap",
              },
            },
            [
              h("div", { key: "left", style: { display: "flex", alignItems: "center", gap: "6px" } }, [
                h(
                  "button",
                  {
                    key: "fit",
                    type: "button",
                    style: btnStyle(zoomMode === "fit"),
                    onClick: () => setZoomMode("fit"),
                  },
                  t.fit,
                ),
                h(
                  "button",
                  {
                    key: "out",
                    type: "button",
                    title: t.zoomOut,
                    style: btnStyle(false),
                    onClick: () => stepZoom(-0.25),
                  },
                  "−",
                ),
                h(
                  "span",
                  { key: "pct", style: { minWidth: "42px", textAlign: "center" } },
                  zoomMode === "fit" ? "Auto" : `${Math.round(currentScale * 100)}%`,
                ),
                h(
                  "button",
                  {
                    key: "in",
                    type: "button",
                    title: t.zoomIn,
                    style: btnStyle(false),
                    onClick: () => stepZoom(0.25),
                  },
                  "+",
                ),
                h(
                  "button",
                  {
                    key: "1x",
                    type: "button",
                    style: btnStyle(zoomMode === 1),
                    onClick: () => setZoomMode(1),
                  },
                  t.actual,
                ),
              ]),
              h("div", { key: "right", style: { display: "flex", alignItems: "center", gap: "10px" } }, [
                dimensions &&
                  h(
                    "span",
                    { key: "dim" },
                    `${dimensions.width} × ${dimensions.height} · HEIC`,
                  ),
                !blobUrlRef.current &&
                  h(
                    "a",
                    { key: "dl-jpg", href: downloadJpgUrl, download: true, style: linkStyle },
                    t.downloadJpg,
                  ),
                !blobUrlRef.current &&
                  h(
                    "a",
                    { key: "dl-raw", href: downloadRawUrl, download: true, style: linkStyle },
                    t.downloadRaw,
                  ),
              ]),
            ],
          ),
          // Image Viewport
          h(
            "div",
            {
              key: "viewport",
              ref: viewportRef,
              onWheel,
              onMouseDown,
              style: {
                flex: "1 1 auto",
                minHeight: 0,
                overflow: "auto",
                display: "flex",
                alignItems: zoomMode === "fit" ? "center" : "flex-start",
                justifyContent: zoomMode === "fit" ? "center" : "flex-start",
                padding: "16px",
                cursor: zoomMode === "fit" ? "default" : dragging ? "grabbing" : "grab",
                boxSizing: "border-box",
              },
            },
            [
              status === "loading" &&
                h(
                  "div",
                  {
                    key: "loading",
                    style: {
                      color: "var(--dsw-alias-label-secondary, #8b90a0)",
                      fontSize: "13px",
                      padding: "24px",
                    },
                  },
                  t.loading,
                ),
              status === "failed" &&
                h(
                  "div",
                  {
                    key: "failed",
                    role: "alert",
                    style: {
                      color: "var(--dsw-alias-status-danger, #e5534b)",
                      fontSize: "13px",
                      padding: "24px",
                    },
                  },
                  t.failed,
                ),
              h("img", {
                key: imgSrc,
                src: imgSrc,
                alt: path,
                decoding: "async",
                onLoad: handleImgLoad,
                onError: handleImgError,
                style:
                  zoomMode === "fit"
                    ? {
                        display: status === "ready" ? "block" : "none",
                        maxWidth: "100%",
                        maxHeight: "100%",
                        width: "auto",
                        height: "auto",
                        objectFit: "contain",
                        borderRadius: "6px",
                        boxShadow: "0 2px 12px rgba(0, 0, 0, 0.16)",
                      }
                    : {
                        display: status === "ready" ? "block" : "none",
                        width: dimensions ? `${Math.round(dimensions.width * currentScale)}px` : "auto",
                        height: "auto",
                        maxWidth: "none",
                        maxHeight: "none",
                        margin: "auto",
                        borderRadius: "6px",
                        boxShadow: "0 2px 12px rgba(0, 0, 0, 0.16)",
                      },
              }),
            ],
          ),
        ],
      );
    }

    // ── 3. Official ui-sidebar-documentpreview & dsh-better-sidebar Adapters ─

    function createOfficialDocumentBody(ctx) {
      const readRemoteBytes = (sid, filePath) => {
        const remote = ctx.get?.("remote") ?? ctx.remote;
        return remote?.workspaceFiles?.readBytes?.(sid, filePath, {});
      };

      return function HeicDocumentBody(props) {
        const parsed = useMemo(() => parseDshFileAddress(props.resourceAddress), [props.resourceAddress]);
        const content = props.content;
        const revision = content?.kind === "renderer" ? content.revision : 0;

        const onLoaded = useCallback(() => {
          if (content?.kind === "renderer") {
            content.loaded(String(content.revision));
          }
        }, [content]);

        const onFailed = useCallback(() => {
          if (content?.kind === "renderer") {
            content.failed();
          }
        }, [content]);

        if (!parsed) {
          return h("p", { role: "alert", style: { padding: "16px" } }, copy().failed);
        }

        return h(HeicViewerSurface, {
          sessionId: parsed.scope === "session" ? parsed.sessionId : props.sessionId,
          path: parsed.path,
          revision,
          readRemoteBytes,
          onLoaded,
          onFailed,
        });
      };
    }

    function BetterSidebarHeicView(props) {
      const scope = props.scope || {};
      return h(HeicViewerSurface, {
        sessionId: scope.sessionId,
        cwd: scope.cwd,
        path: props.path,
        revision: 0,
      });
    }

    // ── Plugin Entry ─────────────────────────────────────────────────────────

    const inject = ["slots"];

    function apply(ctx) {
      // 1. Composer drag & drop / paste / file-picker HEIC -> JPEG auto-transcoding
      ctx.effect(() => installComposerHeicInterceptor(), "dsh-heic-preview: composer intake");

      // 2. Official DSH right-sidebar document preview registration
      ctx.inject(["documentPreviews"], (docCtx) => {
        const HeicDocumentBody = createOfficialDocumentBody(docCtx);
        docCtx.effect(
          () =>
            docCtx.documentPreviews.register({
              id: HEIC_DOCUMENT_PREVIEW_ID,
              extensions: HEIC_EXTENSIONS,
              binaryExtensions: HEIC_EXTENSIONS,
              priority: "extension",
              title: () => copy().viewerTitle,
              loading: "renderer",
              wrap: false,
            }),
          "dsh-heic-preview: documentPreviews metadata",
        );
        docCtx.effect(
          () =>
            docCtx.slots.inject("sidebar.right.tab.document", () =>
              docCtx.slots.register(
                {
                  name: "sidebar.right.tab.document",
                  key: HEIC_DOCUMENT_PREVIEW_ID,
                },
                HeicDocumentBody,
              ),
            ),
          "dsh-heic-preview: sidebar.right.tab.document body",
        );
      });

      // 3. Optional dsh-better-sidebar file viewer registration
      ctx.inject(["betterSidebar"], (bsCtx) => {
        bsCtx.effect(
          () =>
            bsCtx.betterSidebar.registerFileViewer({
              id: "heic",
              title: () => copy().viewerTitle,
              icon: (size) => IconImageOutline16(size),
              exts: HEIC_EXTENSIONS,
              fetchStrategy: "none",
              component: BetterSidebarHeicView,
            }),
          "dsh-heic-preview: betterSidebar file viewer",
        );
      });
    }

    exports.inject = inject;
    exports.apply = apply;
    return module.exports;
  },
});
