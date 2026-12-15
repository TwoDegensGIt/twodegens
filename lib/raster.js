// A small drawing surface for the coin images: gradients, shapes with soft
// edges, and pictures (the emoji) scaled and turned. Colours are 0-255 RGB
// and each shape blends over what is under it, the way SVG paints.

import { encodePng } from './png.js';

export function createSurface(width, height) {
  return { width, height, rgb: new Float32Array(width * height * 3) };
}

// hsl(h 0-360, s 0-100, l 0-100) as [r, g, b], as CSS has it.
export function hsl(h, s, l) {
  const S = s / 100;
  const L = l / 100;
  const a = S * Math.min(L, 1 - L);
  const f = (n) => {
    const k = (n + h / 30) % 12;
    return 255 * (L - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)));
  };
  return [f(0), f(8), f(4)];
}

export const mix = (from, to, t) => [from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t, from[2] + (to[2] - from[2]) * t];
const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

// Gradients as colour functions of a point: what SVG's radialGradient and
// linearGradient draw with two stops.
export const radial = ({ cx, cy, r, from, to }) => (x, y) => mix(from, to, clamp01(Math.hypot(x - cx, y - cy) / r));
export const linear = ({ x1, y1, x2, y2, from, to }) => {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len2 = dx * dx + dy * dy || 1;
  return (x, y) => mix(from, to, clamp01(((x - x1) * dx + (y - y1) * dy) / len2));
};

// Every pixel, from paint(x, y) at the pixel's centre.
export function fill(s, paint) {
  const { width, height, rgb } = s;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const c = paint(x + 0.5, y + 0.5);
      const i = (y * width + x) * 3;
      rgb[i] = c[0];
      rgb[i + 1] = c[1];
      rgb[i + 2] = c[2];
    }
  }
}

// Blends paint over the pixels in box, as much as coverage(x, y) (0-1) says.
function blend(s, box, coverage, paint, opacity) {
  const { width, height, rgb } = s;
  const x0 = Math.max(0, Math.floor(box.x0));
  const y0 = Math.max(0, Math.floor(box.y0));
  const x1 = Math.min(width, Math.ceil(box.x1));
  const y1 = Math.min(height, Math.ceil(box.y1));
  const flat = typeof paint === 'function' ? null : paint;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const a = coverage(x + 0.5, y + 0.5) * opacity;
      if (a <= 0) continue;
      const c = flat ?? paint(x + 0.5, y + 0.5);
      const i = (y * width + x) * 3;
      rgb[i] += (c[0] - rgb[i]) * a;
      rgb[i + 1] += (c[1] - rgb[i + 1]) * a;
      rgb[i + 2] += (c[2] - rgb[i + 2]) * a;
    }
  }
}

// A disc; paint is a colour or a gradient.
export function circle(s, { cx, cy, r, paint, opacity = 1 }) {
  const box = { x0: cx - r - 1, y0: cy - r - 1, x1: cx + r + 1, y1: cy + r + 1 };
  blend(s, box, (x, y) => clamp01(r - Math.hypot(x - cx, y - cy) + 0.5), paint, opacity);
}

// The outline of a circle, `width` wide, centred on its edge.
export function ring(s, { cx, cy, r, width, paint, opacity = 1 }) {
  const half = width / 2;
  const out = r + half + 1;
  const box = { x0: cx - out, y0: cy - out, x1: cx + out, y1: cy + out };
  blend(s, box, (x, y) => clamp01(half - Math.abs(Math.hypot(x - cx, y - cy) - r) + 0.5), paint, opacity);
}

// A convex polygon, [[x, y], ...] in either direction. The edge is softened
// by the distance to the nearest side.
export function polygon(s, { points, paint, opacity = 1 }) {
  const n = points.length;
  let area = 0;
  for (let i = 0; i < n; i++) {
    const [x1, y1] = points[i];
    const [x2, y2] = points[(i + 1) % n];
    area += x1 * y2 - x2 * y1;
  }
  const sign = area >= 0 ? 1 : -1;
  const sides = points.map(([px, py], i) => {
    const [qx, qy] = points[(i + 1) % n];
    const len = Math.hypot(qx - px, qy - py) || 1;
    return { px, py, dx: (qx - px) / len, dy: (qy - py) / len };
  });
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  const box = { x0: Math.min(...xs) - 1, y0: Math.min(...ys) - 1, x1: Math.max(...xs) + 1, y1: Math.max(...ys) + 1 };
  blend(s, box, (x, y) => {
    let inside = Infinity;
    for (const e of sides) {
      const d = sign * (e.dx * (y - e.py) - e.dy * (x - e.px));
      if (d < inside) inside = d;
    }
    return clamp01(inside + 0.5);
  }, paint, opacity);
}

// A picture ({ width, height, pixels: RGBA }) w by h, centred on (cx, cy),
// turned `angle` degrees clockwise. Shrunk from a level of halvings so small
// copies stay smooth.
export function picture(s, { img, cx, cy, w, h, angle = 0, opacity = 1 }) {
  const levels = mipmaps(img);
  const shrink = Math.max(img.width / w, img.height / h);
  const level = levels[Math.max(0, Math.min(levels.length - 1, Math.floor(Math.log2(Math.max(1, shrink)))))];
  const t = (angle * Math.PI) / 180;
  const cos = Math.cos(t);
  const sin = Math.sin(t);
  const ex = (Math.abs(w * cos) + Math.abs(h * sin)) / 2 + 1;
  const ey = (Math.abs(w * sin) + Math.abs(h * cos)) / 2 + 1;
  const { width, height, rgb } = s;
  const x0 = Math.max(0, Math.floor(cx - ex));
  const y0 = Math.max(0, Math.floor(cy - ey));
  const x1 = Math.min(width, Math.ceil(cx + ex));
  const y1 = Math.min(height, Math.ceil(cy + ey));
  const { w: lw, h: lh, p } = level;
  const px = new Float32Array(4);
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const dx = x + 0.5 - cx;
      const dy = y + 0.5 - cy;
      // Back into the picture: turn the other way, then scale.
      const u = (cos * dx + sin * dy) / w + 0.5;
      const v = (-sin * dx + cos * dy) / h + 0.5;
      if (u <= 0 || u >= 1 || v <= 0 || v >= 1) continue;
      sample(p, lw, lh, u * lw - 0.5, v * lh - 0.5, px);
      const a = px[3] * opacity;
      if (a <= 0) continue;
      const i = (y * width + x) * 3;
      rgb[i] = rgb[i] * (1 - a) + px[0] * opacity;
      rgb[i + 1] = rgb[i + 1] * (1 - a) + px[1] * opacity;
      rgb[i + 2] = rgb[i + 2] * (1 - a) + px[2] * opacity;
    }
  }
}

// Bilinear, from premultiplied RGBA floats (colour 0-255, alpha 0-1).
function sample(p, w, h, sx, sy, out) {
  const xa = Math.floor(sx);
  const ya = Math.floor(sy);
  const fx = sx - xa;
  const fy = sy - ya;
  out.fill(0);
  for (let j = 0; j < 2; j++) {
    const yy = ya + j;
    if (yy < 0 || yy >= h) continue;
    const wy = j ? fy : 1 - fy;
    for (let k = 0; k < 2; k++) {
      const xx = xa + k;
      if (xx < 0 || xx >= w) continue;
      const wt = wy * (k ? fx : 1 - fx);
      const i = (yy * w + xx) * 4;
      out[0] += p[i] * wt;
      out[1] += p[i + 1] * wt;
      out[2] += p[i + 2] * wt;
      out[3] += p[i + 3] * wt;
    }
  }
}

// The picture premultiplied, then halved again and again (each level kept).
const MIPS = new WeakMap();
function mipmaps(img) {
  if (MIPS.has(img)) return MIPS.get(img);
  const first = new Float32Array(img.width * img.height * 4);
  for (let i = 0; i < first.length; i += 4) {
    const a = img.pixels[i + 3] / 255;
    first[i] = img.pixels[i] * a;
    first[i + 1] = img.pixels[i + 1] * a;
    first[i + 2] = img.pixels[i + 2] * a;
    first[i + 3] = a;
  }
  const levels = [{ w: img.width, h: img.height, p: first }];
  for (let last = levels[0]; last.w > 8 && last.h > 8; last = levels[levels.length - 1]) {
    const w = Math.floor(last.w / 2);
    const h = Math.floor(last.h / 2);
    const p = new Float32Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        for (let c = 0; c < 4; c++) {
          const at = (yy, xx) => last.p[(yy * last.w + xx) * 4 + c];
          p[(y * w + x) * 4 + c] = (at(2 * y, 2 * x) + at(2 * y, 2 * x + 1) + at(2 * y + 1, 2 * x) + at(2 * y + 1, 2 * x + 1)) / 4;
        }
      }
    }
    levels.push({ w, h, p });
  }
  MIPS.set(img, levels);
  return levels;
}

// The surface as an RGB PNG.
export function toPng(s) {
  const pixels = new Uint8Array(s.rgb.length);
  for (let i = 0; i < s.rgb.length; i++) pixels[i] = Math.max(0, Math.min(255, Math.round(s.rgb[i])));
  return encodePng({ width: s.width, height: s.height, channels: 3, pixels });
}
