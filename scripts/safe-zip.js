const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { createHash } = require('node:crypto');
const { Readable, Transform, Writable } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const MiB = 1024 * 1024;
const defaults = {archive:256*MiB, entries:4096, directory:8*MiB, entry:512*MiB,
  total:1024*MiB, ratio:200, depth:16, name:255, timeout:120000};
const MAX32 = 0xffffffff;
const utf8 = new TextDecoder('utf-8', {fatal:true, ignoreBOM:true});

function check(ok, reason = 'Invalid ZIP structure') {
  if (!ok) throw Error(reason);
}
function u64(buffer, offset) {
  const n = buffer.readBigUInt64LE(offset);
  check(n <= BigInt(Number.MAX_SAFE_INTEGER), 'ZIP64 overflow');
  return Number(n);
}
async function read(handle, position, length, end) {
  check(position >= 0 && length >= 0 && position <= end - length, 'ZIP range out of bounds');
  const buffer = Buffer.alloc(length);
  for (let offset = 0; offset < length;) {
    const {bytesRead} = await handle.read(buffer, offset, length - offset, position + offset);
    check(bytesRead > 0, 'Truncated ZIP');
    offset += bytesRead;
  }
  return buffer;
}

async function directoryLocation(handle, size) {
  const start = Math.max(0, size - 65535 - 22);
  const tail = await read(handle, start, size - start, size);
  let index = tail.length - 22;
  while (index >= 0 && (tail.readUInt32LE(index) !== 0x06054b50 ||
      index + 22 + tail.readUInt16LE(index + 20) !== tail.length)) index--;
  check(index >= 0, 'Missing ZIP end record');
  const end = tail.subarray(index);
  let boundary = start + index;
  check(end.readUInt32LE(4) === 0, 'Multi-disk ZIP');
  const fields = [end.readUInt16LE(8), end.readUInt16LE(10), end.readUInt32LE(12), end.readUInt32LE(16)];
  const marker = [65535,65535,MAX32,MAX32];
  if (fields.some((v,i) => v === marker[i])) {
    const locator = await read(handle, boundary - 20, 20, boundary);
    check(locator.readUInt32LE() === 0x07064b50 && locator.readUInt32LE(4) === 0 && locator.readUInt32LE(16) === 1);
    const offset = u64(locator, 8);
    const record = await read(handle, offset, 56, boundary - 20);
    check(offset === boundary - 76 && record.readUInt32LE() === 0x06064b50 && u64(record,4) === 44);
    check(record.readBigUInt64LE(16) === 0n, 'Multi-disk ZIP64');
    for (let i=0; i<4; i++) {
      const value = u64(record,24 + 8*i);
      check(fields[i] === marker[i] || fields[i] === value);
      fields[i] = value;
    }
    boundary = offset;
  }
  const [onDisk,count,bytes,offset] = fields;
  check(count === onDisk && offset === boundary - bytes, 'Invalid central directory');
  return {count,bytes,offset};
}

// ZIP64 fields appear in specification order, only for sentinel values.
// Other accepted fields are timestamps and UID/GID, never paths or link targets.
function sizes(extra, fields) {
  const seen = new Set();
  const missing = Object.keys(fields).filter(key => fields[key] === (key === 'disk' ? 65535 : MAX32));
  for (let i=0; i<extra.length;) {
    check(i + 4 <= extra.length);
    const id = extra.readUInt16LE(i), length = extra.readUInt16LE(i+2);
    i += 4;
    check(i + length <= extra.length && !seen.has(id) && [1,10,0x5455,0x7875,0x7855].includes(id), 'Unsafe ZIP extra field');
    seen.add(id);
    if (id === 1) {
      let cursor = i;
      for (const key of missing) {
        const width = key === 'disk' ? 4 : 8;
        check(cursor + width <= i + length);
        fields[key] = width === 4 ? extra.readUInt32LE(cursor) : u64(extra,cursor);
        cursor += width;
      }
      check(cursor === i + length);
    }
    i += length;
  }
  check(!missing.length || seen.has(1), 'Missing ZIP64 field');
  return fields;
}

const reserved = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9]|lpt[0-9]) *(?:\.|$)/i;
function safePart(part) {
  return part && !/[<>:"/\\|?*\x00-\x1f\x7f]|[. ]$/u.test(part) && !reserved.test(part);
}
function validateZipEntry(entry, limits = {}) {
  const {name,flags,method,attributes,compressedSize,uncompressedSize,crc32} = entry;
  const cap = {...defaults,...limits};
  check([0,8].includes(method) && !(flags & ~(method === 8 ? 0x80e : 0x808)), 'Unsupported or encrypted ZIP');
  const directory = name.endsWith('/');
  const parts = (directory ? name.slice(0,-1) : name).split('/');
  check(parts.length <= cap.depth && Buffer.byteLength(name) <= cap.name &&
    parts.every(part => safePart(part) && safePart(part.normalize('NFKC'))), 'Unsafe ZIP path');
  const type = (attributes >>> 16) & 0xf000;
  check(!(attributes & 0x408) && (!type || type === (directory ? 0x4000 : 0x8000)) &&
    (!(attributes & 16) || directory), 'ZIP link or special file');
  check(!directory || (!uncompressedSize && !crc32), 'Nonempty ZIP directory');
  check(uncompressedSize <= cap.entry && (uncompressedSize <= MiB || uncompressedSize <= compressedSize * cap.ratio),
    'ZIP expansion limit');
  check(method !== 0 || compressedSize === uncompressedSize, 'Invalid stored entry');
  return parts;
}
function recordPath(paths, parts, directory) {
  let key = '', spelling = '';
  for (const [i, part] of parts.entries()) {
    key += '/' + part.normalize('NFKC').toUpperCase().toLowerCase().normalize('NFC');
    spelling += '/' + part;
    const explicit = i === parts.length - 1;
    const folder = !explicit || directory;
    const prior = paths.get(key);
    check(!prior || (prior.spelling === spelling && prior.folder && folder && !(explicit && prior.explicit)),
      'Duplicate or conflicting ZIP path');
    paths.set(key,{spelling,folder,explicit:explicit || prior?.explicit});
  }
}

async function localRange(handle, entry, boundary) {
  const {offset,flags,method,raw,compressedSize,uncompressedSize,crc32} = entry;
  const head = await read(handle,offset,30,boundary);
  check(head.readUInt32LE() === 0x04034b50 && head.readUInt16LE(6) === flags &&
    head.readUInt16LE(8) === method && head.readUInt16LE(26) === raw.length, 'ZIP header mismatch');
  const rest = await read(handle,offset+30,raw.length+head.readUInt16LE(28),boundary);
  check(raw.equals(rest.subarray(0,raw.length)), 'ZIP name mismatch');
  const local = sizes(rest.subarray(raw.length),{
    uncompressedSize:head.readUInt32LE(22),compressedSize:head.readUInt32LE(18)
  });
  local.crc32 = head.readUInt32LE(14);
  const descriptor = (flags & 8) !== 0;
  for (const [key,value] of Object.entries(local))
    check(value === entry[key] || (descriptor && !value), 'ZIP size or CRC mismatch');
  entry.start = offset + 30 + rest.length;
  let end = entry.start + compressedSize;
  check(end <= boundary, 'ZIP range out of bounds');
  if (descriptor) {
    // Never scan compressed data for a signature. The central size locates the descriptor.
    const wide = entry.wide || head.readUInt32LE(22) === MAX32 || head.readUInt32LE(18) === MAX32;
    const bytes = wide ? 20 : 12;
    const data = await read(handle,end,Math.min(bytes+4,boundary-end),boundary);
    // An unsigned descriptor's CRC can itself be 0x08074b50.
    const matches = skip => data.length >= skip + bytes && data.readUInt32LE(skip) === crc32 &&
      (wide ? data.readBigUInt64LE(skip+4) === BigInt(compressedSize) &&
          data.readBigUInt64LE(skip+12) === BigInt(uncompressedSize) :
        data.readUInt32LE(skip+4) === compressedSize && data.readUInt32LE(skip+8) === uncompressedSize);
    const skip = data.length >= 4 && data.readUInt32LE() === 0x08074b50 && matches(4) ? 4 : 0;
    check(skip || matches(0), 'Invalid ZIP descriptor');
    end += skip + bytes;
  }
  return end;
}

async function readZipDirectory(handle, limits = {}) {
  const cap = {...defaults,...limits};
  const stat = await handle.stat();
  check(stat.isFile() && stat.size <= cap.archive, 'ZIP size limit');
  const {count,bytes,offset} = await directoryLocation(handle,stat.size);
  check(count > 0 && count <= cap.entries && bytes <= cap.directory, 'ZIP directory limit');
  const buffer = await read(handle,offset,bytes,stat.size);
  const entries = [], paths = new Map();
  let cursor=0, total=0;
  for (let i=0; i<count; i++) {
    const head = buffer.subarray(cursor,cursor+46);
    check(head.length === 46 && head.readUInt32LE() === 0x02014b50, 'Invalid central header');
    const nameLength = head.readUInt16LE(28), extraLength = head.readUInt16LE(30);
    cursor += 46;
    const raw = buffer.subarray(cursor,cursor+nameLength);
    cursor += nameLength;
    const extra = buffer.subarray(cursor,cursor+extraLength);
    cursor += extraLength + head.readUInt16LE(32);
    check(cursor <= bytes && raw.length <= cap.name);
    const flags = head.readUInt16LE(8);
    check((flags & 0x800) || raw.every(byte => byte < 128), 'Ambiguous ZIP encoding');
    const name = utf8.decode(raw);
    const entry = {name,raw,flags,method:head.readUInt16LE(10),crc32:head.readUInt32LE(16),
      attributes:head.readUInt32LE(38),wide:head.readUInt32LE(24) === MAX32 || head.readUInt32LE(20) === MAX32,
      ...sizes(extra,{uncompressedSize:head.readUInt32LE(24),compressedSize:head.readUInt32LE(20),
        offset:head.readUInt32LE(42),disk:head.readUInt16LE(34)})};
    check(entry.disk === 0, 'Multi-disk ZIP');
    recordPath(paths,validateZipEntry(entry,cap),name.endsWith('/'));
    total += entry.uncompressedSize;
    check(total <= cap.total, 'ZIP total limit');
    entries.push(entry);
  }
  check(cursor === bytes, 'Trailing central data');
  entries.sort((a,b) => a.offset - b.offset);
  let end = 0;
  for (const entry of entries) {
    limits.signal?.throwIfAborted();
    check(entry.offset >= end, 'Overlapping ZIP entries');
    end = await localRange(handle,entry,offset);
  }
  return entries;
}

function selectZipOutputs(entries, {outputs}) {
  const selected = new Map();
  for (const [fixed, rule] of Object.entries(outputs)) {
    check(safePart(fixed) && /^[\w.-]+$/.test(fixed), 'Unsafe ZIP destination');
    const matches = entries.filter(e => !e.name.endsWith('/') &&
      rule.names.some(name => name.toLowerCase() === path.posix.basename(e.name).toLowerCase()));
    check(matches.length === 1 && !selected.has(matches[0]) && (!rule.path || matches[0].name === rule.path),
      'Missing or ambiguous ZIP member');
    check(matches[0].uncompressedSize <= (rule.limit ?? defaults.entry), 'ZIP member limit');
    selected.set(matches[0], {fixed,sha256:rule.sha256});
  }
  return selected;
}

async function* chunks(handle, entry, signal) {
  const end = entry.start + entry.compressedSize;
  for (let pos=entry.start; pos<end; pos+=65536) {
    signal?.throwIfAborted();
    yield await read(handle,pos,Math.min(65536,end-pos),end);
  }
}
async function extractVerifiedEntry(handle, entry, destination, {signal,expected} = {}) {
  const hash = createHash('sha256');
  let bytes=0, crc=0, created=false;
  const inflate = entry.method === 8 ? zlib.createInflateRaw() : null;
  const verify = new Transform({transform(chunk,_,done) {
    bytes += chunk.length;
    if (bytes > entry.uncompressedSize) return done(Error('ZIP output limit'));
    crc = zlib.crc32(chunk,crc);
    hash.update(chunk);
    done(null,chunk);
  }});
  const sink = destination ? fs.createWriteStream(destination,{flags:'wx',mode:0o600})
    .once('open',()=>{created=true;}) : new Writable({write(chunk,_,done){done();}});
  try {
    await pipeline(Readable.from(chunks(handle,entry,signal)), ...(inflate ? [inflate] : []), verify,sink,{signal});
    check(!inflate || inflate.bytesWritten === entry.compressedSize, 'Trailing compressed data');
    check(bytes === entry.uncompressedSize && crc === entry.crc32, 'ZIP size or CRC mismatch');
    const digest = hash.digest('hex');
    check(!expected || expected === digest, 'ZIP checksum mismatch');
    return digest;
  } catch (error) {
    if (created) await fs.promises.unlink(destination);
    throw error;
  }
}

async function extractVerifiedZip(file, destination, policy) {
  const limits = {...defaults,...policy.limits};
  const timeout = AbortSignal.timeout(limits.timeout);
  const signal = policy.signal ? AbortSignal.any([timeout,policy.signal]) : timeout;
  signal.throwIfAborted();
  check((await fs.promises.lstat(file)).isFile() && (await fs.promises.lstat(destination)).isDirectory());
  const handle = await fs.promises.open(file,'r');
  const written = [], hashes = {};
  try {
    const entries = await readZipDirectory(handle,{...limits,signal});
    const selected = selectZipOutputs(entries,policy);
    for (const entry of entries) {
      signal.throwIfAborted();
      const output = selected.get(entry);
      const target = output && path.join(destination,output.fixed);
      // Unselected entries still need bounded inflation and CRC validation.
      const digest = await extractVerifiedEntry(handle,entry,target,{signal,expected:output?.sha256});
      if (target) {
        written.push(target);
        hashes[output.fixed] = digest;
      }
    }
    return hashes;
  } catch (error) {
    for (const target of written) await fs.promises.unlink(target);
    throw error;
  } finally {
    await handle.close();
  }
}
module.exports = {readZipDirectory,validateZipEntry,selectZipOutputs,extractVerifiedEntry,extractVerifiedZip};
