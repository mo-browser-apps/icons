import { Image } from '@mobrowser/api';
import { PNG } from 'pngjs';

// MōBrowser's application-icon representations, ordered largest first for ICO.
const windowsSizes = [256, 128, 96, 64, 48, 40, 32, 24, 20, 16];
const macSizes = [
  [16, 1, 'is32'], [16, 2, 'ic11'], [32, 1, 'il32'], [32, 2, 'ic12'],
  [128, 1, 'ic07'], [128, 2, 'ic13'], [256, 1, 'ic08'], [256, 2, 'ic14'],
  [512, 1, 'ic09'], [512, 2, 'ic10'],
] as const;

type PngAtSize = (size: number) => Buffer;

function dib(size: number, rgba: Buffer): Buffer {
  // A bottom-up 32-bit BGRA bitmap followed by a 1-bit, DWORD-aligned AND mask.
  const stride = Math.ceil(size / 32) * 4;
  const maskOffset = 40 + size * size * 4;
  const frame = Buffer.alloc(maskOffset + stride * size);
  frame.writeUInt32LE(40, 0); // BITMAPINFOHEADER
  frame.writeInt32LE(size, 4);
  frame.writeInt32LE(2 * size, 8); // Includes the mask.
  frame.writeUInt16LE(1, 12);
  frame.writeUInt16LE(32, 14);
  frame.writeUInt32LE(frame.length - 40, 20);
  for (let y = 0; y < size; y++) {
    const row = size - 1 - y;
    for (let x = 0; x < size; x++) {
      const src = 4 * (y * size + x);
      const dst = 40 + 4 * (row * size + x);
      frame[dst] = rgba[src + 2];
      frame[dst + 1] = rgba[src + 1];
      frame[dst + 2] = rgba[src];
      frame[dst + 3] = rgba[src + 3];
      if (rgba[src + 3] === 0) frame[maskOffset + row * stride + (x >> 3)] |= 0x80 >> (x % 8);
    }
  }
  return frame;
}

function encodeIco(pngAt: PngAtSize): Buffer {
  const directory = Buffer.alloc(6 + 16 * windowsSizes.length);
  directory.writeUInt16LE(1, 2); // ICONDIR type for an icon.
  directory.writeUInt16LE(windowsSizes.length, 4);
  const frames: Buffer[] = [];
  let offset = directory.length;
  for (const [i, size] of windowsSizes.entries()) {
    const png = pngAt(size);
    const pixels = PNG.sync.read(png);
    // The 256px PNG must carry a 32-bit RGBA layout even for opaque artwork.
    const frame = size === 256 ? PNG.sync.write(pixels, { colorType: 6 }) : dib(size, pixels.data);
    const entry = 6 + 16 * i;
    directory[entry] = directory[entry + 1] = size === 256 ? 0 : size;
    directory.writeUInt16LE(1, entry + 4);
    directory.writeUInt16LE(32, entry + 6);
    directory.writeUInt32LE(frame.length, entry + 8);
    directory.writeUInt32LE(offset, entry + 12);
    frames.push(frame);
    offset += frame.length;
  }
  return Buffer.concat([directory, ...frames]);
}

function chunk(type: string, payload: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.write(type);
  header.writeUInt32BE(payload.length + 8, 4);
  return Buffer.concat([header, payload]);
}

function smallMacIcon(size: 16 | 32, type: string, png: Buffer): Buffer[] {
  // Apple decodes these 1x slots as planar RGB with a separate 8-bit alpha mask.
  const { data } = PNG.sync.read(png);
  const rgb: number[] = [];
  const count = size * size;
  for (let channel = 0; channel < 3; channel++) {
    for (let start = 0; start < count; start += 128) {
      const length = Math.min(128, count - start);
      rgb.push(length - 1); // ICNS RLE literal packet.
      for (let i = start; i < start + length; i++) rgb.push(data[4 * i + channel]);
    }
  }
  rgb.push(0); // Terminal padding for Apple's decoder.
  const alpha = Buffer.alloc(count);
  for (let i = 0; i < count; i++) alpha[i] = data[4 * i + 3];
  return [chunk(type, Buffer.from(rgb)), chunk(size === 16 ? 's8mk' : 'l8mk', alpha)];
}

export function encodeIcon(source: Buffer, format: 'ico' | 'icns') {
  if (!source.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
    throw new Error('The prepared icon must be a PNG.');
  }
  const master = Image.fromDataURL(`data:image/png;base64,${source.toString('base64')}`);
  if (master.isEmpty || master.size.width !== master.size.height) throw new Error('Could not read the prepared icon.');
  const cache = new Map<number, Buffer>([[master.size.width, source]]);
  const pngAt = (size: number): Buffer => {
    const cached = cache.get(size);
    if (cached) return cached;
    const resized = master.resize({ width: size, height: size, quality: 'high' });
    const png = Buffer.from(resized.asDataURL(1).split(',')[1], 'base64');
    cache.set(size, png);
    return png;
  };

  const iconset = new Map<string, Buffer>();
  if (format === 'ico') return { icon: encodeIco(pngAt), iconset };
  const chunks: Buffer[] = [];
  for (const [points, scale, type] of macSizes) {
    const png = pngAt(points * scale);
    iconset.set(`icon_${points}x${points}${scale === 2 ? '@2x' : ''}.png`, png);
    if (type === 'is32' || type === 'il32') chunks.push(...smallMacIcon(points, type, png));
    else chunks.push(chunk(type, png));
  }
  return { icon: chunk('icns', Buffer.concat(chunks)), iconset };
}
