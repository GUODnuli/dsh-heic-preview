import assert from "node:assert/strict";
import test from "node:test";
import {
  buildHeicPreviewUrl,
  isHeicExtension,
  isHeicFileLike,
  isHeicMagicBytes,
  isHeicMime,
  parseDshFileAddress,
  toJpegFileName,
} from "../lib/heic-core.mjs";

function makeFtypHeader(majorBrand, compatibleBrands = []) {
  const totalSize = 16 + compatibleBrands.length * 4;
  const buf = Buffer.alloc(totalSize);
  buf.writeUInt32BE(totalSize, 0);
  buf.write("ftyp", 4, "ascii");
  buf.write(majorBrand.padEnd(4, " ").slice(0, 4), 8, "ascii");
  buf.writeUInt32BE(0, 12);
  compatibleBrands.forEach((brand, idx) => {
    buf.write(brand.padEnd(4, " ").slice(0, 4), 16 + idx * 4, "ascii");
  });
  return new Uint8Array(buf);
}

test("isHeicExtension & isHeicMime & isHeicFileLike detect HEIC/HEIF accurately", () => {
  assert.equal(isHeicExtension("IMG_0001.HEIC"), true);
  assert.equal(isHeicExtension("/Users/test/Photos Library.photoslibrary/originals/8/abc.heif?rev=1"), true);
  assert.equal(isHeicExtension("photo.jpg"), false);
  assert.equal(isHeicExtension(""), false);

  assert.equal(isHeicMime("image/heic"), true);
  assert.equal(isHeicMime("IMAGE/HEIF; charset=binary"), true);
  assert.equal(isHeicMime("image/jpeg"), false);

  assert.equal(isHeicFileLike({ name: "IMG_1234.heic", type: "" }), true);
  assert.equal(isHeicFileLike({ name: "blob", type: "image/heic" }), true);
  assert.equal(isHeicFileLike({ name: "IMG_1234.jpg", type: "image/jpeg" }), false);
});

test("isHeicMagicBytes validates ISO BMFF ftyp major & compatible HEIC brands", () => {
  assert.equal(isHeicMagicBytes(makeFtypHeader("heic", ["mif1", "heic"])), true);
  assert.equal(isHeicMagicBytes(makeFtypHeader("mif1", ["mif1", "heic"])), true);
  assert.equal(isHeicMagicBytes(makeFtypHeader("isom", ["isom", "mp41"])), false);
  assert.equal(isHeicMagicBytes(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1])), false);
  assert.equal(isHeicMagicBytes(new Uint8Array([1, 2, 3])), false);
});

test("toJpegFileName converts HEIC/HEIF suffixes cleanly", () => {
  assert.equal(toJpegFileName("84921F64-338C-4251-8356-A2B808FAF975.heic"), "84921F64-338C-4251-8356-A2B808FAF975.jpg");
  assert.equal(toJpegFileName("/path/to/IMG_0999.HEIF"), "IMG_0999.jpg");
  assert.equal(toJpegFileName(""), "photo.jpg");
});

test("parseDshFileAddress decodes session and absolute DSH file URIs", () => {
  const sessionAddr =
    "dsh-resource://file/session/session-123/%2FUsers%2Fdemo%2FPhotos%20Library.photoslibrary%2Foriginals%2F8%2Fa.heic";
  // Note: DSH encodes segment-by-segment; test segment-encoded path with spaces too:
  const segAddr =
    "dsh-resource://file/session/session-44c35caf//Users/demo/Photos%20Library.photoslibrary/originals/8/a.heic";
  assert.deepEqual(parseDshFileAddress(segAddr), {
    scope: "session",
    sessionId: "session-44c35caf",
    path: "/Users/demo/Photos Library.photoslibrary/originals/8/a.heic",
  });
  assert.ok(parseDshFileAddress(sessionAddr)?.sessionId === "session-123");

  const absPosix = "dsh-resource://file/absolute/Users/demo/Pictures/test%201.heic";
  assert.deepEqual(parseDshFileAddress(absPosix), {
    scope: "absolute",
    path: "/Users/demo/Pictures/test 1.heic",
  });

  const absWin = "dsh-resource://file/absolute/C:/Users/demo/test.heic";
  assert.deepEqual(parseDshFileAddress(absWin), {
    scope: "absolute",
    path: "C:/Users/demo/test.heic",
  });

  assert.equal(parseDshFileAddress("https://example.com/a.heic"), undefined);
});

test("buildHeicPreviewUrl encodes query parameters cleanly", () => {
  const url = buildHeicPreviewUrl({
    sessionId: "s-1",
    path: "/Users/me/Photos Library/a.heic",
    rev: 2,
    download: true,
  });
  assert.match(url, /^\/heic-preview\/image\?/);
  assert.match(url, /sessionId=s-1/);
  assert.match(url, /rev=2/);
  assert.match(url, /download=1/);
});
