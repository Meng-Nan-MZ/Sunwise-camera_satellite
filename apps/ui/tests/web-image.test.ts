import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync, inflateSync } from 'node:zlib';
import {
  applyNoise,
  decodeGrayPng,
  encodeGrayPng,
  resizeLanczos,
  processCapture,
} from '../src/web/imagePipeline.ts';

function crc(bytes: Uint8Array) {
  let value = 0xffffffff;
  for (const byte of bytes) {
    value ^= byte;
    for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  }
  return (value ^ 0xffffffff) >>> 0;
}
test('PNG independently inflates to exact grayscale scanlines and every chunk CRC matches', async () => {
  const png = await encodeGrayPng(Uint8Array.of(0, 127, 255, 3, 5, 8), 3, 2);
  assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const compressed: Uint8Array[] = [];
  const names: string[] = [];
  for (let offset = 8; offset < png.length; ) {
    const size = view.getUint32(offset);
    const name = new TextDecoder().decode(png.subarray(offset + 4, offset + 8));
    names.push(name);
    assert.equal(
      view.getUint32(offset + size + 8),
      crc(png.subarray(offset + 4, offset + size + 8)),
    );
    if (name === 'IHDR') {
      assert.equal(view.getUint32(offset + 8), 3);
      assert.equal(view.getUint32(offset + 12), 2);
      assert.deepEqual([...png.subarray(offset + 16, offset + 21)], [8, 0, 0, 0, 0]);
    }
    if (name === 'IDAT') compressed.push(png.subarray(offset + 8, offset + 8 + size));
    offset += size + 12;
  }
  assert.deepEqual(names, ['IHDR', 'IDAT', 'IEND']);
  assert.deepEqual([...inflateSync(Buffer.concat(compressed))], [0, 0, 127, 255, 0, 3, 5, 8]);
});
test('noise repeatability, seed separation, bounds and source immutability', () => {
  const pixels = new Uint8Array(10000).fill(128);
  const noise = { enabled: true, gaussian_sigma: 0.012, poisson_peak: 96 };
  const first = applyNoise(pixels, noise, 42);
  assert.deepEqual(first, applyNoise(pixels, noise, 42));
  assert.notDeepEqual(first, applyNoise(pixels, noise, 43));
  assert.ok(first.some((v) => v !== 128));
  assert.ok(pixels.every((v) => v === 128));
  const mean = first.reduce((a, b) => a + b, 0) / first.length;
  const variance = first.reduce((a, b) => a + (b - mean) ** 2, 0) / first.length;
  assert.ok(Math.abs(mean - 128) < 2);
  assert.ok(variance > 250 && variance < 450);
  assert.deepEqual(applyNoise(pixels, { ...noise, enabled: false }, 42), pixels);
});
test('Poisson handles zero and large intensities without unbounded loops', () => {
  assert.ok(
    applyNoise(
      new Uint8Array(100),
      { enabled: true, gaussian_sigma: 0, poisson_peak: 96 },
      0,
    ).every((v) => v === 0),
  );
  const result = applyNoise(
    new Uint8Array(10000).fill(128),
    { enabled: true, gaussian_sigma: 0, poisson_peak: 1e7 },
    1,
  );
  assert.ok(result.every((v) => v >= 127 && v <= 129));
});
test('Lanczos preserves constant fields and exact-size images; reduces a checkerboard', () => {
  assert.ok(resizeLanczos(new Uint8Array(64).fill(71), 8, 8, 4, 4).every((v) => v === 71));
  assert.deepEqual(
    resizeLanczos(Uint8Array.of(2, 9, 20, 30), 2, 2, 2, 2),
    Uint8Array.of(2, 9, 20, 30),
  );
  const checker = Uint8Array.from(
    { length: 64 * 64 },
    (_, i) => (((i % 64) + Math.floor(i / 64)) % 2) * 255,
  );
  const reduced = resizeLanczos(checker, 64, 64, 32, 32);
  assert.ok([...reduced.subarray(33, 63)].every((v) => v >= 127 && v <= 128));
});
test('image pipeline rejects invalid dimensions, pixels, noise, seeds and malformed capture', async () => {
  for (const [w, h] of [
    [0, 2],
    [2.5, 1],
    [1, Infinity],
    [1000000, 1000000],
  ])
    await assert.rejects(encodeGrayPng(Uint8Array.of(1), w, h));
  await assert.rejects(encodeGrayPng(Uint8Array.of(1), 2, 2));
  const valid = { enabled: true, gaussian_sigma: 0.1, poisson_peak: 96 };
  for (const seed of [NaN, -1, 1.2, 4294967296])
    assert.throws(() => applyNoise(Uint8Array.of(1), valid, seed));
  for (const noise of [
    { ...valid, gaussian_sigma: NaN },
    { ...valid, gaussian_sigma: -1 },
    { ...valid, poisson_peak: 0 },
    { ...valid, poisson_peak: Infinity },
  ])
    assert.throws(() => applyNoise(Uint8Array.of(1), noise, 0));
  await assert.rejects(processCapture({ png_base64: 'corrupt!', metadata: {} }, valid, 0));
});
test('capture rejects CRC corruption and truncated PNG before platform image decoding', async () => {
  const png = await encodeGrayPng(new Uint8Array(2048 * 2048), 2048, 2048);
  const corrupt = png.slice();
  corrupt[29] ^= 1;
  const noise = { enabled: false, gaussian_sigma: 0, poisson_peak: 96 };
  await assert.rejects(
    processCapture({ png_base64: Buffer.from(corrupt).toString('base64'), metadata: {} }, noise, 0),
    /CRC/,
  );
  await assert.rejects(
    processCapture(
      { png_base64: Buffer.from(png.subarray(0, png.length - 3)).toString('base64'), metadata: {} },
      noise,
      0,
    ),
    /truncated|incomplete/i,
  );
});

function pngChunk(name: string, data: Uint8Array) {
  const out = new Uint8Array(data.length + 12),
    view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out.set(new TextEncoder().encode(name), 4);
  out.set(data, 8);
  view.setUint32(data.length + 8, crc(out.subarray(4, data.length + 8)));
  return out;
}
function handPng(width: number, height: number, raw: Uint8Array, ihdr = [8, 0, 0, 0, 0]) {
  const header = new Uint8Array(13),
    view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  header.set(ihdr, 8);
  return new Uint8Array(
    Buffer.concat([
      Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10),
      pngChunk('IHDR', header),
      pngChunk('IDAT', deflateSync(raw)),
      pngChunk('IEND', new Uint8Array()),
    ]),
  );
}
/** Reference encoder applying one PNG filter type to every scanline. */
function filtered(pixels: Uint8Array, width: number, height: number, filter: number) {
  const raw = new Uint8Array((width + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width + 1)] = filter;
    for (let x = 0; x < width; x++) {
      const at = (xx: number, yy: number) => (xx >= 0 && yy >= 0 ? pixels[yy * width + xx] : 0);
      const a = at(x - 1, y),
        b = at(x, y - 1),
        c = at(x - 1, y - 1);
      const p = a + b - c,
        paeth =
          Math.abs(p - a) <= Math.abs(p - b) && Math.abs(p - a) <= Math.abs(p - c)
            ? a
            : Math.abs(p - b) <= Math.abs(p - c)
              ? b
              : c;
      const predictor = [0, a, b, (a + b) >>> 1, paeth][filter];
      raw[y * (width + 1) + 1 + x] = (pixels[y * width + x] - predictor) & 255;
    }
  }
  return raw;
}
test('decodeGrayPng round-trips encodeGrayPng exactly, including a full 1024² frame', async () => {
  const small = Uint8Array.of(0, 127, 255, 3, 5, 8);
  assert.deepEqual(await decodeGrayPng(await encodeGrayPng(small, 3, 2)), {
    pixels: small,
    width: 3,
    height: 2,
  });
  const frame = Uint8Array.from({ length: 1024 * 1024 }, (_, i) => (i * 31 + (i >> 9)) & 255);
  const decoded = await decodeGrayPng(await encodeGrayPng(frame, 1024, 1024));
  assert.equal(decoded.width, 1024);
  assert.equal(decoded.height, 1024);
  assert.deepEqual(decoded.pixels, frame);
});
test('decodeGrayPng reverses every standard PNG scanline filter', async () => {
  const width = 7,
    height = 5,
    pixels = Uint8Array.from({ length: width * height }, (_, i) => (i * 97 + 13) & 255);
  for (let filter = 0; filter <= 4; filter++) {
    const png = handPng(width, height, filtered(pixels, width, height, filter));
    assert.deepEqual((await decodeGrayPng(png)).pixels, pixels, `filter ${filter}`);
  }
});
test('decodeGrayPng rejects unsupported formats and corrupt data', async () => {
  const good = await encodeGrayPng(Uint8Array.of(1, 2, 3, 4), 2, 2);
  const raw = Uint8Array.of(0, 1, 2, 0, 3, 4);
  const corruptCrc = good.slice();
  corruptCrc[good.length - 1] ^= 1;
  const bad: [string, Uint8Array][] = [
    ['signature', Uint8Array.from(good, (v, i) => (i === 0 ? 0 : v))],
    ['crc', corruptCrc],
    ['truncated', good.subarray(0, good.length - 4)],
    ['trailing', new Uint8Array(Buffer.concat([good, Uint8Array.of(0)]))],
    ['rgb', handPng(2, 2, raw, [8, 2, 0, 0, 0])],
    ['16-bit', handPng(2, 2, raw, [16, 0, 0, 0, 0])],
    ['interlaced', handPng(2, 2, raw, [8, 0, 0, 0, 1])],
    ['filter type', handPng(2, 2, Uint8Array.of(5, 1, 2, 0, 3, 4))],
    ['short data', handPng(2, 2, Uint8Array.of(0, 1, 2))],
  ];
  for (const [name, png] of bad) await assert.rejects(decodeGrayPng(png), Error, name);
});
