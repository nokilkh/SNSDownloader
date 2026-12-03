const fs = require('node:fs/promises');

const SOF_MARKERS = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
const MP4_CODECS = {
  avc1: 'h264',
  avc3: 'h264',
  hvc1: 'hevc',
  hev1: 'hevc',
  av01: 'av1',
  vp09: 'vp9',
  mp4v: 'mpeg4'
};
const MAX_MOOV_BYTES = 8 * 1024 * 1024;

async function readChunk(handle, offset, length) {
  const buf = Buffer.allocUnsafe(length);
  const { bytesRead } = await handle.read(buf, 0, length, offset);
  return bytesRead === length ? buf : buf.subarray(0, bytesRead);
}

function parsePng(buf) {
  if (buf.length < 24) return null;
  if (buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47 ||
      buf[4] !== 0x0d || buf[5] !== 0x0a || buf[6] !== 0x1a || buf[7] !== 0x0a) return null;
  if (buf.toString('ascii', 12, 16) !== 'IHDR') return null;
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  return width > 0 && height > 0 ? { width, height, hasAudio: false, codec: 'png' } : null;
}

function parseGif(buf) {
  if (buf.length < 10) return null;
  const head = buf.toString('ascii', 0, 6);
  if (head !== 'GIF87a' && head !== 'GIF89a') return null;
  const width = buf.readUInt16LE(6);
  const height = buf.readUInt16LE(8);
  return width > 0 && height > 0 ? { width, height, hasAudio: false, codec: 'gif' } : null;
}

function parseBmp(buf) {
  if (buf.length < 26 || buf[0] !== 0x42 || buf[1] !== 0x4d) return null;
  const headerSize = buf.readUInt32LE(14);
  let width = 0;
  let height = 0;
  if (headerSize === 12) {
    width = buf.readUInt16LE(18);
    height = buf.readUInt16LE(20);
  } else if (headerSize >= 40) {
    width = buf.readInt32LE(18);
    height = Math.abs(buf.readInt32LE(22));
  }
  return width > 0 && height > 0 ? { width, height, hasAudio: false, codec: 'bmp' } : null;
}

function parseWebp(buf) {
  if (buf.length < 30 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP') return null;
  const chunk = buf.toString('ascii', 12, 16);
  let width = 0;
  let height = 0;
  if (chunk === 'VP8X') {
    width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
    height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
  } else if (chunk === 'VP8 ') {
    if (buf[23] !== 0x9d || buf[24] !== 0x01 || buf[25] !== 0x2a) return null;
    width = buf.readUInt16LE(26) & 0x3fff;
    height = buf.readUInt16LE(28) & 0x3fff;
  } else if (chunk === 'VP8L') {
    if (buf[20] !== 0x2f) return null;
    const bits = buf.readUInt32LE(21);
    width = (bits & 0x3fff) + 1;
    height = ((bits >> 14) & 0x3fff) + 1;
  }
  return width > 0 && height > 0 ? { width, height, hasAudio: false, codec: 'webp' } : null;
}

async function parseJpeg(handle, initialBuf, fileSize) {
  if (initialBuf.length < 4 || initialBuf[0] !== 0xff || initialBuf[1] !== 0xd8) return null;
  let offset = 2;
  let segments = 0;

  async function ensureBytes(pos, needed) {
    if (pos + needed <= initialBuf.length) return initialBuf.subarray(pos, pos + needed);
    if (pos >= fileSize) return Buffer.alloc(0);
    return readChunk(handle, pos, Math.min(needed, fileSize - pos));
  }

  while (offset < fileSize && segments < 256) {
    segments++;
    const head = await ensureBytes(offset, 16);
    if (head.length < 2) return null;
    let skip = 0;
    while (skip < head.length && head[skip] !== 0xff) skip++;
    if (skip === head.length) {
      offset += skip;
      continue;
    }
    while (skip < head.length && head[skip] === 0xff) skip++;
    if (skip === head.length) {
      offset += skip - 1;
      continue;
    }
    const marker = head[skip];
    offset += skip + 1;
    if (marker === 0xd9 || marker === 0xda) return null; // EOI / SOS reached before SOF
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    const body = await ensureBytes(offset, 9);
    if (body.length < 2) return null;
    const length = body.readUInt16BE(0);
    if (length < 2) return null;
    if (SOF_MARKERS.has(marker)) {
      if (length < 7 || body.length < 7) return null;
      const height = body.readUInt16BE(3);
      const width = body.readUInt16BE(5);
      return width > 0 && height > 0 ? { width, height, hasAudio: false, codec: 'mjpeg' } : null;
    }
    offset += length;
  }
  return null;
}

async function probeImage(file) {
  let handle;
  try {
    handle = await fs.open(file, 'r');
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size < 10) return null;
    const initial = await readChunk(handle, 0, Math.min(stat.size, 65536));
    return (
      parsePng(initial) ||
      parseGif(initial) ||
      parseWebp(initial) ||
      parseBmp(initial) ||
      await parseJpeg(handle, initial, stat.size)
    );
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

function readBoxHeader(buf, offset, end) {
  if (offset + 8 > end) return null;
  let size = buf.readUInt32BE(offset);
  const type = buf.toString('ascii', offset + 4, offset + 8);
  let headerSize = 8;
  if (size === 1) {
    if (offset + 16 > end) return null;
    const big = Number(buf.readBigUInt64BE(offset + 8));
    if (!Number.isSafeInteger(big) || big < 16) return null;
    size = big;
    headerSize = 16;
  } else if (size === 0) {
    size = end - offset;
  }
  if (size < headerSize || offset + size > end) return null;
  return { type, start: offset + headerSize, end: offset + size, next: offset + size };
}

function parseMoov(buf) {
  let offset = 0;
  const end = buf.length;
  let video = null;
  let hasAudio = false;

  while (offset < end) {
    const box = readBoxHeader(buf, offset, end);
    if (!box) return null;
    if (box.type === 'mvex') return null; // Fragmented MP4: defer to ffprobe
    if (box.type === 'trak') {
      const track = parseTrak(buf, box.start, box.end);
      if (track?.kind === 'soun') hasAudio = true;
      else if (track?.kind === 'vide' && track.width > 0 && track.height > 0 && track.codec) {
        if (!video || track.width * track.height > video.width * video.height) video = track;
      }
    }
    offset = box.next;
  }
  if (!video) return null;
  return { width: video.width, height: video.height, hasAudio, codec: video.codec };
}

function parseTrak(buf, start, end) {
  let offset = start;
  let kind = null;
  let stsdInfo = null;
  while (offset < end) {
    const box = readBoxHeader(buf, offset, end);
    if (!box) break;
    if (box.type === 'mdia') {
      let mOff = box.start;
      while (mOff < box.end) {
        const mBox = readBoxHeader(buf, mOff, box.end);
        if (!mBox) break;
        if (mBox.type === 'hdlr' && mBox.start + 12 <= mBox.end) {
          kind = buf.toString('ascii', mBox.start + 8, mBox.start + 12);
        } else if (mBox.type === 'minf') {
          let iOff = mBox.start;
          while (iOff < mBox.end) {
            const iBox = readBoxHeader(buf, iOff, mBox.end);
            if (!iBox) break;
            if (iBox.type === 'stbl') {
              let sOff = iBox.start;
              while (sOff < iBox.end) {
                const sBox = readBoxHeader(buf, sOff, iBox.end);
                if (!sBox) break;
                if (sBox.type === 'stsd' && sBox.start + 16 <= sBox.end) {
                  stsdInfo = parseStsd(buf, sBox.start, sBox.end);
                }
                sOff = sBox.next;
              }
            }
            iOff = iBox.next;
          }
        }
        mOff = mBox.next;
      }
    }
    offset = box.next;
  }
  if (!kind) return null;
  return { kind, ...(stsdInfo || {}) };
}

function parseStsd(buf, start, end) {
  // FullBox: 4 bytes version/flags + 4 bytes entry_count
  const count = buf.readUInt32BE(start + 4);
  if (count < 1 || start + 16 > end) return null;
  const entry = readBoxHeader(buf, start + 8, end);
  if (!entry) return null;
  const codec = MP4_CODECS[entry.type];
  if (!codec) return null;
  // VisualSampleEntry: 6 reserved + 2 data_ref_index + 16 pre_defined/reserved = 24 bytes, then 2B width, 2B height
  if (entry.start + 28 > entry.end) return null;
  const width = buf.readUInt16BE(entry.start + 24);
  const height = buf.readUInt16BE(entry.start + 26);
  return width > 0 && height > 0 ? { width, height, codec } : null;
}

async function probeMp4(file) {
  let handle;
  try {
    handle = await fs.open(file, 'r');
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size < 24) return null;
    const size = stat.size;
    let offset = 0;
    let hasFtyp = false;
    let boxes = 0;
    while (offset + 8 <= size && boxes < 64) {
      boxes++;
      const hdr = await readChunk(handle, offset, 16);
      if (hdr.length < 8) return null;
      let boxSize = hdr.readUInt32BE(0);
      const type = hdr.toString('ascii', 4, 8);
      let headerSize = 8;
      if (boxSize === 1) {
        if (hdr.length < 16) return null;
        const big = Number(hdr.readBigUInt64BE(8));
        if (!Number.isSafeInteger(big) || big < 16) return null;
        boxSize = big;
        headerSize = 16;
      } else if (boxSize === 0) {
        boxSize = size - offset;
      }
      if (boxSize < headerSize || offset + boxSize > size) return null;
      if (offset === 0) {
        if (type !== 'ftyp') return null;
        hasFtyp = true;
      }
      if (type === 'moov') {
        const bodySize = boxSize - headerSize;
        if (bodySize <= 0 || bodySize > MAX_MOOV_BYTES) return null;
        const moovBuf = await readChunk(handle, offset + headerSize, bodySize);
        if (moovBuf.length !== bodySize) return null;
        return parseMoov(moovBuf);
      }
      offset += boxSize;
    }
    return hasFtyp ? null : null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

module.exports = { probeImage, probeMp4 };
