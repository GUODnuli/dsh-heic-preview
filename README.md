# dsh-heic-preview

[English](./README.en.md) | **简体中文**

为 **DeepSeek Harness (DSH)** 提供开箱即用的 **HEIC / HEIF（苹果实况/原片照片）** 无缝拖拽发图与侧边栏高清缩放预览支持。

---

## 解决什么痛点？

在默认状态下的 DeepSeek Harness 中：
1. **从 macOS「照片」App 或「访达」直接拖入 iPhone 原图（`.heic` / `.heif`）时**：由于 DSH 输入框仅白名单放行 `PNG / JPEG / WebP / GIF`，`.heic` 会被降级插入为 `@"/Users/.../xxx.heic"` 文本路径标签，**既看不到图片缩略图预览，也不会作为多模态图片发送给大模型**。
2. **点击 `@"...heic"` 标签或在右侧文件树打开 `.heic` 时**：由于 Electron（Chromium）与预编译 `sharp` 均未内置 HEVC 解码器，`.heic` 被列入二进制不可预览名单，提示“无法预览此文件”。

安装 `dsh-heic-preview` 后，无需修改或重编译 DSH 客户端，即可一站式打通：

- **输入框拖拽 / 粘贴 / 文件选择自动转码预览**：从 macOS「照片」App 或「访达」直接拖入、粘贴（`⌘V`）或选择 `.heic` / `.heif` 照片，插件在捕获阶段通过本机零拷贝通道约 **`100 ms`** 即时转为高清 JPEG `File`，直接在输入框上方生成**原生图片缩略图预览卡片**，点击可放大，发送后所有视觉大模型均可直接看图。
- **右侧栏高清交互式预览（双端兼容）**：
  - 同时支持 DSH 官方内置侧边栏（`@deepseek-ai/dsh-client-ui-sidebar-documentpreview`）与社区 [`dsh-better-sidebar`](https://www.npmjs.com/package/dsh-better-sidebar)；
  - 支持 **适应窗口 / `1:1` / 缩放按钮 / `⌘+滚轮`无级缩放 / 鼠标拖拽平移 / 分辨率显示 / 一键下载 JPG 或原图 HEIC**；
  - 支持远程 SSH 工作区自动回退读取字节流转码。
- **零重型依赖 & 硬件加速缓存**：
  - macOS 默认直接调用系统原生 Apple ImageIO（`/usr/bin/sips`）硬件加速解码，自动处理 EXIF 旋转方向与 Display P3 广色域映射；
  - Linux / Windows 自动级联支持 `heif-convert`（libheif）、ImageMagick `magick`、`ffmpeg` 或可选 `heic-convert`（WASM）；
  - 内置基于 `realpath + mtime + size` 与内容哈希的磁盘 LRU 缓存、并发请求去重与 `ETag / 304` 协商缓存，二次预览 `< 1 ms`。
- **严格安全边界**：复用与 DSH `/api` 网关同级的 Loopback / `trustedHosts` / `Sec-Fetch-Site` 同源校验，并在解码或读取前强制校验 ISO BMFF `ftyp`（`heic` / `mif1` 等）魔数签名，绝不读取或暴露任何非 HEIC 本地文件。

---

## 安装方式

### 方式一：通过 GitHub / npm 安装（推荐）

```bash
dsh plugin --profile desktop add github:GUODnuli/dsh-heic-preview
```

> 若使用 Web Profile，将 `--profile desktop` 替换为 `--profile web` 即可。

### 方式二：本地克隆与软链开发

```bash
git clone https://github.com/GUODnuli/dsh-heic-preview.git
cd dsh-heic-preview
npm run build
npm test

dsh plugin --profile desktop add link:$(pwd)
```

安装后刷新或重启一次 DeepSeek Harness 界面即可生效。

---

## 跨平台解码后端优先级

| 优先级 | 解码器 | 适用平台 | 说明 |
| :---: | :--- | :--- | :--- |
| 1 | `/usr/bin/sips` | macOS（系统自带） | Apple ImageIO 硬件加速，零外部依赖，约 `100 ms` 解码 1200 万像素原图 |
| 2 | `heif-convert` | Linux / macOS | `libheif` 官方命令行工具（如 `apt install libheif-examples` / `brew install libheif`） |
| 3 | `magick` | Windows / Linux / macOS | ImageMagick v7（自动执行 `-auto-orient`） |
| 4 | `ffmpeg` | Windows / Linux / macOS | FFmpeg 单帧 HEVC 解码 |
| 5 | `heic-convert` | 全平台 Node.js | 纯 JS/WASM 后备方案（按需安装 `npm i heic-convert`） |

---

## 目录结构与开发命令

```text
dsh-heic-preview/
├── cordis.patch.yml       # DSH Profile 自动挂载声明（含防重复挂载守卫）
├── lib/
│   ├── heic-core.mjs      # 前后端共享纯函数（扩展名、MIME、ftyp 魔数校验、dsh-resource 地址解析）
│   ├── transcoder.mjs     # 多后端 HEIC -> JPEG 转码器、并发去重与磁盘 LRU 缓存
│   ├── index.js           # Host 插件入口（/heic-preview/image 与 /heic-preview/transcode 安全路由）
│   └── client.js          # 构建产出的浏览器端零依赖 Bundle
├── src/
│   └── client-src.js      # 浏览器端源码（输入框拖拽/粘贴拦截 + 官方/BetterSidebar 双端缩放预览器）
├── scripts/
│   └── build-client.mjs   # 客户端 Bundle 构建与一致性校验脚本
└── test/
    ├── heic-core.test.mjs # 核心纯函数单元测试
    └── route.test.mjs     # 安全网关、ftyp 魔数拦截与 HTTP 转码路由测试
```

```bash
npm run build   # 重新生成 lib/client.js
npm run check   # 校验 lib/client.js 是否与源码同步
npm test        # 运行全部单元测试
```

---

## 开源协议

[MIT](./LICENSE)
