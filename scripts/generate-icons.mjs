import { mkdirSync, writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const iconsDir = join(__dirname, '..', 'icons');
mkdirSync(iconsDir, { recursive: true });

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter: None
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const idat = deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function clamp(v, lo = 0, hi = 1) {
  return v < lo ? lo : v > hi ? hi : v;
}

function signedDistRoundedBox(px, py, cx, cy, hx, hy, r) {
  const dx = Math.abs(px - cx) - (hx - r);
  const dy = Math.abs(py - cy) - (hy - r);
  const out = Math.hypot(Math.max(dx, 0), Math.max(dy, 0));
  const inside = Math.min(Math.max(dx, dy), 0);
  return out + inside - r;
}

function distToSegment(px, py, x1, y1, x2, y2) {
  const vx = x2 - x1;
  const vy = y2 - y1;
  const wx = px - x1;
  const wy = py - y1;
  const c1 = vx * wx + vy * wy;
  if (c1 <= 0) return Math.hypot(px - x1, py - y1);
  const c2 = vx * vx + vy * vy;
  if (c2 <= c1) return Math.hypot(px - x2, py - y2);
  const b = c1 / c2;
  return Math.hypot(px - (x1 + b * vx), py - (y1 + b * vy));
}

function renderIcon(size) {
  const samples = size >= 48 ? 4 : 6;
  const rgba = Buffer.alloc(size * size * 4);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let rAcc = 0;
      let gAcc = 0;
      let bAcc = 0;
      let aAcc = 0;

      for (let sy = 0; sy < samples; sy++) {
        for (let sx = 0; sx < samples; sx++) {
          const nx = (x + (sx + 0.5) / samples) / size;
          const ny = (y + (sy + 0.5) / samples) / size;

          // Rounded square background
          const bgDist = signedDistRoundedBox(nx, ny, 0.5, 0.5, 0.46, 0.46, 0.22);
          if (bgDist > 0) continue;

          // Indigo-to-blue gradient with subtle top-left sheen
          const t = clamp(nx * 0.55 + ny * 0.55);
          let r = 79 + (37 - 79) * t;
          let g = 70 + (99 - 70) * t;
          let b = 229 + (235 - 229) * t;

          // Subtle violet glow bottom-left
          const glow = clamp(1 - Math.hypot(nx - 0.18, ny - 0.85) * 1.4) * 0.22;
          r = r + (168 - r) * glow;
          g = g + (85 - g) * glow;
          b = b + (247 - b) * glow;

          // Speaker body (left rect + cone trapezoid)
          const bodyDist = signedDistRoundedBox(nx, ny, 0.29, 0.5, 0.085, 0.11, 0.025);
          let isWhite = bodyDist <= 0;

          if (!isWhite && nx >= 0.30 && nx <= 0.51) {
            const k = (nx - 0.30) / 0.21;
            const halfH = 0.105 + k * 0.165;
            if (Math.abs(ny - 0.5) <= halfH) {
              isWhite = true;
            }
          }
          // Slightly round right corners of cone
          if (isWhite && nx > 0.49 && Math.abs(ny - 0.5) > 0.255) {
            isWhite = Math.hypot(nx - 0.49, Math.abs(ny - 0.5) - 0.25) <= 0.022;
          }

          // Two soundwave arcs on the right
          if (!isWhite) {
            const cx = 0.49;
            const cy = 0.5;
            const dist = Math.hypot(nx - cx, ny - cy);
            const angle = Math.abs(Math.atan2(ny - cy, nx - cx));
            const maxAngle = 0.92;
            const waveStroke = size <= 16 ? 0.036 : 0.028;

            const arc1R = 0.17;
            const arc2R = 0.29;
            const capCheck = (rad) => {
              const ex = cx + rad * Math.cos(maxAngle);
              const ey1 = cy + rad * Math.sin(maxAngle);
              const ey2 = cy - rad * Math.sin(maxAngle);
              return Math.min(Math.hypot(nx - ex, ny - ey1), Math.hypot(nx - ex, ny - ey2)) <= waveStroke;
            };

            const onArc1 = (angle <= maxAngle && Math.abs(dist - arc1R) <= waveStroke) || capCheck(arc1R);
            const onArc2 = (angle <= maxAngle && Math.abs(dist - arc2R) <= waveStroke) || capCheck(arc2R);
            // Make sure waves aren't too close to outer edge
            if (onArc1 || onArc2) {
              isWhite = true;
            }
          }

          // Subtle small Gemini 4-point sparkle in top-right corner
          if (!isWhite && size >= 48) {
            const sxp = nx - 0.78;
            const syp = ny - 0.22;
            const star = Math.pow(Math.abs(sxp) / 0.085, 0.55) + Math.pow(Math.abs(syp) / 0.085, 0.55);
            if (star <= 1) {
              const mix = 0.92;
              r = r + (254 - r) * mix;
              g = g + (240 - g) * mix;
              b = b + (138 - b) * mix;
            }
          }

          // Subtle border inner highlight
          const edge = clamp(1 + bgDist * 40);
          if (bgDist > -0.025) {
            r = r + (255 - r) * 0.12 * edge;
            g = g + (255 - g) * 0.12 * edge;
            b = b + (255 - b) * 0.12 * edge;
          }

          if (isWhite) {
            r = 255;
            g = 255;
            b = 255;
          }

          rAcc += r;
          gAcc += g;
          bAcc += b;
          aAcc += 255;
        }
      }

      const denom = samples * samples;
      const idx = (y * size + x) * 4;
      if (aAcc > 0) {
        rgba[idx] = Math.round(rAcc / (aAcc / 255));
        rgba[idx + 1] = Math.round(gAcc / (aAcc / 255));
        rgba[idx + 2] = Math.round(bAcc / (aAcc / 255));
        rgba[idx + 3] = Math.round(aAcc / denom);
      }
    }
  }

  // Silence unused helper warning
  void distToSegment;

  return encodePng(size, size, rgba);
}

for (const size of [16, 48, 128]) {
  const outPath = join(iconsDir, `icon${size}.png`);
  writeFileSync(outPath, renderIcon(size));
  console.log(`Generated ${outPath}`);
}
