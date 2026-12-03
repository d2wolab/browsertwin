// Tiles PNG screenshots into one image (box-downscaled), e.g. to show the rich layer's glow moving.
//   node packages/extension/scripts/compose-strip.mjs <out.png> <scale 1..4> <cols> <in1.png> <in2.png> ...   (env CROP=x,y,w,h, ZOOM=n)
// Pure Node (zlib); decodes 8-bit RGB/RGBA non-interlaced PNGs as written by Page.captureScreenshot.
import fs from "node:fs";
import zlib from "node:zlib";

function decode(buf) {
  let p = 8;
  let w = 0, h = 0, ct = 0;
  const idat = [];
  while (p < buf.length) {
    const len = buf.readUInt32BE(p);
    const type = buf.toString("latin1", p + 4, p + 8);
    const data = buf.subarray(p + 8, p + 8 + len);
    if (type === "IHDR") {
      w = data.readUInt32BE(0);
      h = data.readUInt32BE(4);
      if (data[8] !== 8 || data[12] !== 0) throw new Error("only 8-bit non-interlaced PNG");
      ct = data[9];
    } else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") break;
    p += 12 + len;
  }
  const bpp = ct === 6 ? 4 : ct === 2 ? 3 : 0;
  if (!bpp) throw new Error(`unsupported colour type ${ct}`);
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * bpp;
  const out = Buffer.alloc(w * h * 4);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    const line = Buffer.from(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? line[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      let v = line[i];
      if (f === 1) v += a;
      else if (f === 2) v += b;
      else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) {
        const pp = a + b - c;
        const pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      line[i] = v & 255;
    }
    for (let x = 0; x < w; x++) {
      out[(y * w + x) * 4] = line[x * bpp];
      out[(y * w + x) * 4 + 1] = line[x * bpp + 1];
      out[(y * w + x) * 4 + 2] = line[x * bpp + 2];
      out[(y * w + x) * 4 + 3] = bpp === 4 ? line[x * bpp + 3] : 255;
    }
    prev = line;
  }
  return { w, h, px: out };
}

const crcT = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc = (b) => { let c = 0xffffffff; for (const x of b) c = crcT[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const chunk = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
function encode(w, h, rgb) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) rgb.copy(raw, y * (w * 3 + 1) + 1, y * w * 3, (y + 1) * w * 3);
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw, { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
}

const [out, scaleArg, colsArg, ...inputs] = process.argv.slice(2);
if (!out || !inputs.length) throw new Error("usage: compose-strip.mjs <out.png> <scale> <cols> <in.png...>");
const k = Math.max(1, Math.min(4, Number(scaleArg) || 2));
const cols = Math.max(1, Number(colsArg) || inputs.length);
// Optional CROP=x,y,w,h (CSS px of the inputs) cuts the same region out of every input first.
const crop = (im) => {
  if (!process.env.CROP) return im;
  const [cx, cy, cw, ch] = process.env.CROP.split(",").map(Number);
  const px = Buffer.alloc(cw * ch * 4);
  for (let y = 0; y < ch; y++) im.px.copy(px, y * cw * 4, ((cy + y) * im.w + cx) * 4, ((cy + y) * im.w + cx + cw) * 4);
  return { w: cw, h: ch, px };
};
// Optional ZOOM=n enlarges every input n× with nearest-neighbour pixels (to inspect real pixels).
const zoom = (im) => {
  const z = Number(process.env.ZOOM || 1);
  if (z <= 1) return im;
  const w = im.w * z, h = im.h * z, px = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) im.px.copy(px, (y * w + x) * 4, (((y / z) | 0) * im.w + ((x / z) | 0)) * 4, (((y / z) | 0) * im.w + ((x / z) | 0)) * 4 + 4);
  return { w, h, px };
};
const imgs = inputs.map((f) => zoom(crop(decode(fs.readFileSync(f)))));
const tw = Math.floor(imgs[0].w / k), th = Math.floor(imgs[0].h / k), gap = 6;
const rows = Math.ceil(imgs.length / cols);
const W = cols * tw + (cols + 1) * gap, H = rows * th + (rows + 1) * gap;
const rgb = Buffer.alloc(W * H * 3, 40);
imgs.forEach((im, i) => {
  const ox = gap + (i % cols) * (tw + gap), oy = gap + Math.floor(i / cols) * (th + gap);
  for (let y = 0; y < th; y++) for (let x = 0; x < tw; x++) {
    let r = 0, g = 0, b = 0;
    for (let dy = 0; dy < k; dy++) for (let dx = 0; dx < k; dx++) {
      const o = ((y * k + dy) * im.w + (x * k + dx)) * 4;
      r += im.px[o]; g += im.px[o + 1]; b += im.px[o + 2];
    }
    const o = ((oy + y) * W + (ox + x)) * 3;
    rgb[o] = r / (k * k); rgb[o + 1] = g / (k * k); rgb[o + 2] = b / (k * k);
  }
});
fs.writeFileSync(out, encode(W, H, rgb));
console.log(`${out}: ${W}×${H}, ${(fs.statSync(out).size / 1024).toFixed(0)} KB`);
