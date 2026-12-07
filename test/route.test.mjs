import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createHeicRouteHandler, isTrustedApiRequest } from "../lib/index.js";
import { createHeicTranscoder } from "../lib/transcoder.mjs";

const execFileAsync = promisify(execFile);

function makeFakeHeicBytes() {
  const buf = Buffer.alloc(32);
  buf.writeUInt32BE(24, 0);
  buf.write("ftyp", 4, "ascii");
  buf.write("heic", 8, "ascii");
  buf.writeUInt32BE(0, 12);
  buf.write("mif1", 16, "ascii");
  buf.write("heic", 20, "ascii");
  return buf;
}

async function startTestServer(handler) {
  const server = createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  return {
    baseUrl,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test("isTrustedApiRequest enforces loopback/trustedHosts and blocks cross-site requests", () => {
  assert.equal(isTrustedApiRequest({ headers: { host: "127.0.0.1:58657" } }), true);
  assert.equal(isTrustedApiRequest({ headers: { host: "localhost:3080" } }), true);
  assert.equal(
    isTrustedApiRequest({
      headers: { host: "127.0.0.1:58657", "sec-fetch-site": "cross-site" },
    }),
    false,
  );
  assert.equal(
    isTrustedApiRequest({
      headers: { host: "127.0.0.1:58657", origin: "https://evil.example" },
    }),
    false,
  );
  assert.equal(isTrustedApiRequest({ headers: { host: "evil.example:8080" } }), false);
  assert.equal(
    isTrustedApiRequest({ headers: { host: "my-box.tailnet.ts.net:3080" } }, ["my-box.tailnet.ts.net:3080"]),
    true,
  );
});

test("HTTP route serves GET preview with ETag/304, POST JSON path, POST raw bytes, and rejects non-HEIC files", async () => {
  const tmp = await mkdtemp(join(tmpdir(), "dsh-heic-route-test-"));
  try {
    const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    const fakeJpegPath = join(tmp, "out.jpg");
    await writeFile(fakeJpegPath, fakeJpeg);

    const sampleHeicPath = join(tmp, "sample.heic");
    await writeFile(sampleHeicPath, makeFakeHeicBytes());

    const secretTxtPath = join(tmp, "secret.txt");
    await writeFile(secretTxtPath, "not an image");

    const stubTranscoder = {
      async transcodeFile(filePath) {
        assert.equal(filePath, sampleHeicPath);
        return { jpegPath: fakeJpegPath, etag: '"heic-test-etag"' };
      },
      async transcodeBuffer(buf) {
        assert.ok(buf.byteLength >= 24);
        return { jpegBuffer: fakeJpeg, etag: '"heic-buf-etag"' };
      },
    };

    const handler = createHeicRouteHandler({}, { transcoder: stubTranscoder });
    const srv = await startTestServer(handler);
    try {
      // 1. GET /heic-preview/image
      const getRes = await fetch(`${srv.baseUrl}/heic-preview/image?path=${encodeURIComponent(sampleHeicPath)}`);
      assert.equal(getRes.status, 200);
      assert.equal(getRes.headers.get("content-type"), "image/jpeg");
      assert.equal(getRes.headers.get("etag"), '"heic-test-etag"');
      assert.deepEqual(Buffer.from(await getRes.arrayBuffer()), fakeJpeg);

      // 2. 304 Not Modified with matching If-None-Match
      const cachedRes = await fetch(`${srv.baseUrl}/heic-preview/image?path=${encodeURIComponent(sampleHeicPath)}`, {
        headers: { "if-none-match": '"heic-test-etag"' },
      });
      assert.equal(cachedRes.status, 304);

      // 3. Reject non-HEIC file access (415)
      const txtRes = await fetch(`${srv.baseUrl}/heic-preview/image?path=${encodeURIComponent(secretTxtPath)}`);
      assert.equal(txtRes.status, 415);

      // 4. POST /heic-preview/transcode (JSON Desktop zero-copy path)
      const postJsonRes = await fetch(`${srv.baseUrl}/heic-preview/transcode`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: sampleHeicPath }),
      });
      assert.equal(postJsonRes.status, 200);
      assert.equal(postJsonRes.headers.get("content-type"), "image/jpeg");
      assert.deepEqual(Buffer.from(await postJsonRes.arrayBuffer()), fakeJpeg);

      // 5. POST /heic-preview/transcode (raw binary bytes fallback)
      const postRawRes = await fetch(`${srv.baseUrl}/heic-preview/transcode`, {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: makeFakeHeicBytes(),
      });
      assert.equal(postRawRes.status, 200);
      assert.deepEqual(Buffer.from(await postRawRes.arrayBuffer()), fakeJpeg);
    } finally {
      await srv.close();
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("macOS native sips end-to-end HEIC generation and JPEG transcode (runs on darwin)", async (t) => {
  if (process.platform !== "darwin") {
    t.skip("macOS sips test only runs on darwin");
    return;
  }
  const tmp = await mkdtemp(join(tmpdir(), "dsh-heic-sips-e2e-"));
  try {
    // Generate a 16x16 PNG then use macOS sips to encode a genuine .heic fixture!
    const png1x1 = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    const pngPath = join(tmp, "seed.png");
    const heicPath = join(tmp, "seed.heic");
    await writeFile(pngPath, png1x1);
    await execFileAsync("/usr/bin/sips", ["-s", "format", "heic", pngPath, "--out", heicPath]);

    const transcoder = createHeicTranscoder({ cacheDir: join(tmp, "cache") });
    const first = await transcoder.transcodeFile(heicPath);
    const jpegBytes = await readFile(first.jpegPath);
    assert.equal(jpegBytes[0], 0xff);
    assert.equal(jpegBytes[1], 0xd8);

    // Second call hits cache with identical path & ETag
    const second = await transcoder.transcodeFile(heicPath);
    assert.equal(second.etag, first.etag);
    assert.equal(second.jpegPath, first.jpegPath);

    // Buffer transcode path also produces valid JPEG
    const rawHeic = await readFile(heicPath);
    const fromBuf = await transcoder.transcodeBuffer(rawHeic);
    assert.equal(fromBuf.jpegBuffer[0], 0xff);
    assert.equal(fromBuf.jpegBuffer[1], 0xd8);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
