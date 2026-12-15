// Pure JS implementation of the four unsigned codecs used by buffer-layout-utils.
// Keep fixed-width checks here rather than loading a native addon.
function decode(data, little) {
  if (!(data instanceof Uint8Array)) throw new TypeError('Expected bytes');
  let n = 0n;
  for (let i = 0; i < data.length; i++)
    n = (n << 8n) | BigInt(data[little ? data.length - 1 - i : i]);
  return n;
}

function encode(n, width, little) {
  if (typeof n !== 'bigint' || n < 0n || !Number.isSafeInteger(width) || width < 0 || width > 32)
    throw new RangeError('Expected an unsigned integer and a width from 0 to 32');
  const buf = Buffer.alloc(width);
  for (let i = 0; i < width; i++) {
    buf[little ? i : width - 1 - i] = Number(n & 255n);
    n >>= 8n;
  }
  if (n) throw new RangeError('Integer exceeds field width');
  return buf;
}
exports.toBigIntLE = data => decode(data, true);
exports.toBigIntBE = data => decode(data, false);
exports.toBufferLE = (value, width) => encode(value, width, true);
exports.toBufferBE = (value, width) => encode(value, width, false);
