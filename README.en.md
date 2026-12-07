# dsh-heic-preview

**English** | [简体中文](./README.md)

Seamless **HEIC / HEIF** photo support for **DeepSeek Harness (DSH)**: drag & drop or paste photos directly from macOS Photos.app or Finder into the chat composer with instant JPEG thumbnail previews, plus an interactive zoomable right-sidebar viewer.

---

## Features

- **Composer Drag & Drop / Paste / File-Picker Auto-Transcoding**: Intercepts `.heic` / `.heif` files in capture phase, converts them to high-quality `image/jpeg` in ~`100 ms` (using a zero-copy path shortcut on DSH Desktop or raw-bytes upload on Web), and hands standard JPEG `File` objects to DSH's native attachment pipeline — giving you instant composer thumbnails, lightbox zoom, and multimodal vision input for every LLM.
- **Dual Right-Sidebar Preview Support**:
  - Works out of the box with DSH's built-in `@deepseek-ai/dsh-client-ui-sidebar-documentpreview` (`ctx.documentPreviews`);
  - Automatically registers with [`dsh-better-sidebar`](https://www.npmjs.com/package/dsh-better-sidebar) when present (`ctx.betterSidebar`);
  - Interactive zoom (`Fit` / `1:1` / `−` / `+` / `⌘+Wheel`), click-drag pan, resolution readout, one-click `JPG` or original `HEIC` download, and remote SSH workspace byte-stream fallback.
- **Hardware-Accelerated & Zero Heavy Dependencies**:
  - Uses macOS built-in Apple ImageIO (`/usr/bin/sips`) out of the box (~100 ms per 12MP photo, preserving EXIF orientation and color profile);
  - Cascades to `heif-convert`, `magick` (ImageMagick v7), `ffmpeg`, or optional `heic-convert` (WASM) on Linux & Windows;
  - Includes stat-addressed & content-SHA256 disk LRU caching, in-flight deduplication, and `ETag / 304` support.
- **Strict Security Fence**: Enforces loopback / `trustedHosts` / `Sec-Fetch-Site` origin validation and verifies ISO BMFF `ftyp` HEIC/HEIF magic bytes before reading or transcoding any file.

---

## Installation

```bash
dsh plugin --profile desktop add github:GUODnuli/dsh-heic-preview
```

Or from a local checkout:

```bash
git clone https://github.com/GUODnuli/dsh-heic-preview.git
cd dsh-heic-preview
npm run build
npm test

dsh plugin --profile desktop add link:$(pwd)
```

---

## License

[MIT](./LICENSE)
