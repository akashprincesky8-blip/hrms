/**
 * Nypun HRMS icon generator — pure Node, zero dependencies.
 *
 * Draws the brand icon (indigo gradient rounded square, pixel-built "N",
 * amber accent dot) and encodes PNG files from scratch using zlib.
 * Generated on demand (npm run icons / predev / prebuild) so the repo
 * carries no binary icon files.
 */
import zlib from "node:zlib";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.join(root, "public", "icons");
fs.mkdirSync(outDir, { recursive: true });

// ---------- PNG encoding ----------

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function pngEncode(width, height, rgba) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0; // filter: none
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    chunk("IHDR", ihdr),
    chunk("IDAT", idat),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// ---------- Drawing ----------

const TOP = [99, 102, 241]; // indigo-500
const BOTTOM = [55, 48, 163]; // indigo-800
const WHITE = [255, 255, 255];
const AMBER = [245, 158, 11];

/** 10x14 pixel "N": left stroke, right stroke, diagonal. */
function letterN() {
  const rows = [];
  for (let y = 0; y < 14; y++) {
    const row = [];
    const d = 2 + Math.round((y * 6) / 13);
    for (let x = 0; x < 10; x++) row.push(x < 2 || x >= 8 || x === d || x === d + 1 ? 1 : 0);
    rows.push(row);
  }
  return rows;
}

const N = letterN();

function drawIcon(size, { maskable = false } = {}) {
  const SS = 4; // supersampling factor for smooth edges
  const W = size * SS;
  const buf = Buffer.alloc(W * W * 4);

  const radius = maskable ? 0 : W * 0.22;
  const letterW = W * (maskable ? 0.42 : 0.5);
  const letterH = (letterW * 14) / 10;
  const letterX = W / 2 - letterW / 2;
  const letterY = W * (maskable ? 0.24 : 0.2);
  const dotR = W * (maskable ? 0.07 : 0.1);
  const dotCx = W * 0.78;
  const dotCy = W * 0.8;

  const insideRounded = (x, y) => {
    if (radius === 0) return true;
    const cx = Math.min(Math.max(x, radius), W - radius);
    const cy = Math.min(Math.max(y, radius), W - radius);
    const dx = x - cx;
    const dy = y - cy;
    return dx * dx + dy * dy <= radius * radius || (x >= radius && x <= W - radius) || (y >= radius && y <= W - radius);
  };

  for (let y = 0; y < W; y++) {
    const t = y / (W - 1);
    const r = Math.round(TOP[0] + (BOTTOM[0] - TOP[0]) * t);
    const g = Math.round(TOP[1] + (BOTTOM[1] - TOP[1]) * t);
    const b = Math.round(TOP[2] + (BOTTOM[2] - TOP[2]) * t);

    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      let rr = r;
      let gg = g;
      let bb = b;
      let aa = insideRounded(x, y) ? 255 : 0;

      // letter
      const lx = Math.floor(((x - letterX) / letterW) * 10);
      const ly = Math.floor(((y - letterY) / letterH) * 14);
      if (lx >= 0 && lx < 10 && ly >= 0 && ly < 14 && N[ly][lx]) {
        rr = WHITE[0];
        gg = WHITE[1];
        bb = WHITE[2];
      }

      // accent dot
      const ddx = x - dotCx;
      const ddy = y - dotCy;
      if (ddx * ddx + ddy * ddy <= dotR * dotR) {
        rr = AMBER[0];
        gg = AMBER[1];
        bb = AMBER[2];
      }

      buf[i] = rr;
      buf[i + 1] = gg;
      buf[i + 2] = bb;
      buf[i + 3] = aa;
    }
  }

  // box-downsample SS×SS → smooth edges
  const out = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const i = ((y * SS + sy) * W + x * SS + sx) * 4;
          r += buf[i];
          g += buf[i + 1];
          b += buf[i + 2];
          a += buf[i + 3];
        }
      }
      const n = SS * SS;
      const o = (y * size + x) * 4;
      out[o] = Math.round(r / n);
      out[o + 1] = Math.round(g / n);
      out[o + 2] = Math.round(b / n);
      out[o + 3] = Math.round(a / n);
    }
  }
  return pngEncode(size, size, out);
}

// Every size the manifest, iOS (apple-touch-icon) and Windows tiles ask for.
const SIZES = [48, 72, 96, 128, 144, 152, 180, 192, 256, 384, 512];
const outputs = [
  ...SIZES.map((size) => [`icon-${size}.png`, size, {}]),
  ["maskable-192.png", 192, { maskable: true }],
  ["maskable-512.png", 512, { maskable: true }],
  ["apple-touch-icon.png", 180, {}],
  ["favicon-32.png", 32, {}],
];
for (const [name, size, opts] of outputs) {
  const file = path.join(outDir, name);
  fs.writeFileSync(file, drawIcon(size, opts));
  console.log("saved", path.relative(root, file));
}
console.log("done");
