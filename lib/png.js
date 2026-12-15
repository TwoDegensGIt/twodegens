// PNG in and out, with only Node's own zlib. Enough for the coin images:
// decodes 8-bit RGB and RGBA (what browsers and image tools write), encodes
// RGB or RGBA with a filter chosen per row.

import { deflateSync, inflateSync, crc32 } from 'node:zlib';

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function chunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(data, crc32(head.subarray(4))) >>> 0, 0);
  return Buffer.concat([head, data, crc]);
}

// The predictor of PNG filter 4.
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

// pixels: Uint8Array of width * height * channels (3: RGB, 4: RGBA).
export function encodePng({ width, height, channels = 4, pixels }) {
  if (channels !== 3 && channels !== 4) throw new Error('PNG: 3 or 4 channels');
  if (pixels.length !== width * height * channels) throw new Error('PNG: pixel count does not match the size');
  const stride = width * channels;
  const raw = Buffer.alloc((stride + 1) * height);
  const zero = new Uint8Array(stride);
  const tries = [0, 1, 2, 3, 4].map(() => new Uint8Array(stride));
  for (let y = 0; y < height; y++) {
    const row = pixels.subarray(y * stride, (y + 1) * stride);
    const up = y ? pixels.subarray((y - 1) * stride, y * stride) : zero;
    // Each filter, then the one whose bytes add up smallest (as signed values),
    // the rule of thumb libpng uses.
    let best = 0;
    let bestScore = Infinity;
    for (let f = 0; f < 5; f++) {
      const out = tries[f];
      let score = 0;
      for (let i = 0; i < stride; i++) {
        const a = i >= channels ? row[i - channels] : 0;
        const b = up[i];
        const c = i >= channels ? up[i - channels] : 0;
        const pred = f === 0 ? 0 : f === 1 ? a : f === 2 ? b : f === 3 ? (a + b) >> 1 : paeth(a, b, c);
        const v = (row[i] - pred) & 0xff;
        out[i] = v;
        score += v < 128 ? v : 256 - v;
      }
      if (score < bestScore) {
        bestScore = score;
        best = f;
      }
    }
    raw[y * (stride + 1)] = best;
    raw.set(tries[best], y * (stride + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bits per channel
  ihdr[9] = channels === 4 ? 6 : 2; // RGBA or RGB
  return Buffer.concat([
    SIGNATURE,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// Returns { width, height, pixels } with pixels as RGBA, 4 bytes each.
export function decodePng(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 33 || !buf.subarray(0, 8).equals(SIGNATURE)) throw new Error('Not a PNG');
  let o = 8;
  let header = null;
  const data = [];
  let palette, alpha;
  while (o + 8 <= buf.length) {
    const len = buf.readUInt32BE(o);
    const type = buf.toString('latin1', o + 4, o + 8);
    const body = buf.subarray(o + 8, o + 8 + len);
    o += 12 + len;
    if (type === 'IHDR') {
      header = { width: body.readUInt32BE(0), height: body.readUInt32BE(4), depth: body[8], color: body[9], interlace: body[12] };
    } else if (type === 'PLTE') palette = body;
    else if (type === 'tRNS') alpha = body;
    else if (type === 'IDAT') data.push(body);
    else if (type === 'IEND') break;
  }
  if (!header) throw new Error('PNG: no header');
  const { width, height, depth, color, interlace } = header;
  if (depth !== 8 || ![2,3,6].includes(color) || interlace !== 0) throw new Error('PNG: expected 8-bit non-interlaced colors');
  const channels = color === 6 ? 4 : color === 3 ? 1 : 3;
  const stride = width * channels;
  const raw = inflateSync(Buffer.concat(data), {maxOutputLength:(stride+1)*height});
  if (raw.length < (stride + 1) * height) throw new Error('PNG: image data is short');
  const flat = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const row = flat.subarray(y * stride, (y + 1) * stride);
    const up = y ? flat.subarray((y - 1) * stride, y * stride) : null;
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? row[i - channels] : 0;
      const b = up ? up[i] : 0;
      const c = up && i >= channels ? up[i - channels] : 0;
      const pred = f === 0 ? 0 : f === 1 ? a : f === 2 ? b : f === 3 ? (a + b) >> 1 : f === 4 ? paeth(a, b, c) : NaN;
      if (Number.isNaN(pred)) throw new Error(`PNG: unknown filter ${f}`);
      row[i] = (src[i] + pred) & 0xff;
    }
  }
  if (channels === 4) return { width, height, pixels: flat };
  const pixels = new Uint8Array(width * height * 4);
  if (color === 3) {
    for (let i=0;i<flat.length;i++) {
      const index=flat[i]*3;
      if (!palette || index+2>=palette.length) throw Error('Invalid palette entry');
      pixels.set(palette.subarray(index,index+3),4*i);
      pixels[4*i+3]=alpha?.[flat[i]] ?? 255;
    }
    return { width,height,pixels };
  }
  for (let i = 0, j = 0; i < flat.length; i += 3, j += 4) {
    pixels[j] = flat[i];
    pixels[j + 1] = flat[i + 1];
    pixels[j + 2] = flat[i + 2];
    pixels[j + 3] = 255;
  }
  return { width, height, pixels };
}

// Median-cut palette for small full-bleed icons. Keep both the chat and the
// token metadata on exactly the same PNG, without a second model call.
export function iconPng({width,height,rgb}) {
  const bins=new Map(), keys=new Uint16Array(width*height);
  for(let i=0;i<keys.length;i++){
    const r=Math.round(rgb[3*i]),g=Math.round(rgb[3*i+1]),b=Math.round(rgb[3*i+2]);
    const key=keys[i]=(r>>3)*1024+(g>>3)*32+(b>>3);
    if(!bins.has(key))bins.set(key,{key,n:0,c:[0,0,0]});
    const bin=bins.get(key);
    bin.n++;bin.c[0]+=r;bin.c[1]+=g;bin.c[2]+=b;
  }
  const palette=[],index=new Uint8Array(32768);
  function split(list,depth){
    const count=list.reduce((s,v)=>s+v.n,0);
    if(!depth||list.length===1){
      for(const v of list)index[v.key]=palette.length/3;
      for(let j=0;j<3;j++)palette.push(Math.round(list.reduce((s,v)=>s+v.c[j],0)/count));
      return;
    }
    const ranges=[0,1,2].map(j=>{
      const a=list.map(v=>v.c[j]/v.n);
      return Math.max(...a)-Math.min(...a);
    });
    const j=ranges.indexOf(Math.max(...ranges));
    list.sort((a,b)=>a.c[j]/a.n-b.c[j]/b.n);
    const half=list.reduce((s,v)=>s+Math.sqrt(v.n),0)/2;
    let cut=0,sum=0;
    while(sum<half&&cut<list.length-1)sum+=Math.sqrt(list[cut++].n);
    split(list.slice(0,cut),depth-1);
    split(list.slice(cut),depth-1);
  }
  split([...bins.values()],8);
  const raw=Buffer.alloc((width+1)*height);
  for(let i=0;i<keys.length;i++)raw[i+1+Math.floor(i/width)]=index[keys[i]];
  const header=Buffer.alloc(13);
  header.writeUInt32BE(width);header.writeUInt32BE(height,4);
  header[8]=8;header[9]=3;
  return Buffer.concat([SIGNATURE,chunk('IHDR',header),chunk('PLTE',Buffer.from(palette)),chunk('IDAT',deflateSync(raw)),chunk('IEND',Buffer.alloc(0))]);
}

// Width and height from the header alone.
export function pngSize(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24 || !buf.subarray(0, 8).equals(SIGNATURE)) return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}
