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

// Header probes above are for dimensions only. Before decoding, reject
// incomplete envelopes even if a permissive decoder could recover a frame.
// Read small marker fields out of a sliding window. Large pixel payloads
// never need to be buffered in full, even with several concurrent downloads.
async function checkImage(file,size,codec,signal) {
  const handle=await fs.open(file,'r');
  let start=0,window=Buffer.alloc(0);
  async function read(pos,length){
    signal?.throwIfAborted();
    if(pos+length>size)return Buffer.alloc(0);
    if(pos<start || pos+length>start+window.length){
      start=pos;
      window=await readChunk(handle,pos,Math.min(size-pos,65536));
    }
    return window.subarray(pos-start,pos-start+length);
  }
  try{
    if(codec==='png')return await pngComplete(read,size,signal);
    if(codec==='mjpeg')return await jpegComplete(read,size);
    if(codec==='gif')return await gifComplete(read,size);
    if(codec==='webp')return await webpComplete(read,size);
    const header=await read(0,18);
    return codec==='bmp' && header.length===18 && header.readUInt32LE(2)===size &&
      header.readUInt32LE(10)>=14+header.readUInt32LE(14) && header.readUInt32LE(10)<size;
  }finally{await handle.close();}
}

async function pngComplete(read,size,signal) {
  const {limits,exceeded}=require('./workBudget');
  const deadline=AbortSignal.timeout(limits.pngMs);
  const stop=signal?AbortSignal.any([signal,deadline]):deadline;
  const until=performance.now()+limits.pngMs;
  const check=()=>{
    signal?.throwIfAborted();
    if(deadline.aborted || performance.now()>=until)throw exceeded();
  };
  const {crc32,createInflate}=require('node:zlib');
  const {pipeline}=require('node:stream/promises');
  const header=await read(16,13);
  if(header.length!==13 || header[10] || header[11] || header[12]>1)return false;
  const width=header.readUInt32BE(0),height=header.readUInt32BE(4);
  if(BigInt(width)*BigInt(height)>limits.pixels)throw exceeded();
  const channels={0:1,2:3,3:1,4:2,6:4}[header[9]];
  if(!channels || ![1,2,4,8,16].includes(header[8]))return false;
  const bits=channels*header[8];
  let complete=false;
  async function* compressed(){
    let payload=false;
    for(let pos=8;pos+12<=size;){
      check();
      const head=await read(pos,8);
      if(head.length!==8)return;
      const length=head.readUInt32BE(0);
      const end=pos+8+length;
      if(end+4>size)return;
      const type=head.toString('ascii',4,8);
      if(type==='IHDR' && (pos!==8 || length!==13))return;
      let crc=crc32(head.subarray(4));
      for(let offset=pos+8;offset<end;offset+=65536){
        check();
        const bytes=await read(offset,Math.min(65536,end-offset));
        crc=crc32(bytes,crc);
        if(type==='IDAT'){payload=true;yield bytes;}
      }
      const trailer=await read(end,4);
      if(trailer.length!==4 || crc!==trailer.readUInt32BE(0))return;
      if(type==='IEND'){
        complete=payload && !length && end+4===size;
        return;
      }
      pos=end+4;
    }
  }
  // FFmpeg can silently accept unknown PNG filters. Check every row in
  // the original scan order, including the seven Adam7 passes.
  const passes=header[12]?[[0,0,8,8],[4,0,8,8],[0,4,4,8],[2,0,4,4],
    [0,2,2,4],[1,0,2,2],[0,1,1,2]]:[[0,0,1,1]];
  let expected=0n;
  for(const [x,y,dx,dy] of passes){
    if(x>=width || y>=height)continue;
    const columns=BigInt(Math.ceil((width-x)/dx));
    expected+=BigInt(Math.ceil((height-y)/dy))*(1n+(columns*BigInt(bits)+7n)/8n);
  }
  if(expected>BigInt(limits.inflate))throw exceeded();
  let decoded=0;
  function* rows(){
    for(const [x,y,dx,dy] of passes){
      if(x>=width)continue;
      const bytes=Math.ceil(Math.ceil((width-x)/dx)*bits/8);
      for(let i=y;i<height;i+=dy)yield bytes;
    }
  }
  const lengths=rows();
  let remaining=0;
  const invalid=Error('invalid scanline');
  try{
    await pipeline(compressed(),createInflate(),async stream=>{
      for await(const data of stream){
        check();
        if((decoded+=data.length)>Number(expected))throw invalid;
        let pos=0;
        while(pos<data.length){
          if(!remaining){
            const row=lengths.next();
            if(row.done || data[pos++]>4)throw invalid;
            remaining=row.value;
          }
          const consumed=Math.min(remaining,data.length-pos);
          remaining-=consumed;
          pos+=consumed;
        }
      }
    },{signal:stop});
    check();
  }catch(error){
    check();
    if(error===invalid || ['Z_BUF_ERROR','Z_DATA_ERROR','Z_NEED_DICT'].includes(error.code))return false;
    throw error;
  }
  return complete && decoded===Number(expected) && !remaining && lengths.next().done;
}

async function jpegComplete(read,size) {
  let frame=false;
  for(let pos=2;pos+4<=size;){
    if((await read(pos++,1))[0]!==0xff)return false;
    while((await read(pos,1))[0]===0xff)pos++;
    const marker=(await read(pos++,1))[0];
    const head=await read(pos,Math.min(8,size-pos));
    if(head.length<2)return false;
    const length=head.readUInt16BE(0);
    if(length<2 || pos+length>size)return false;
    if(SOF_MARKERS.has(marker)){
      if(length<11 || length!==8+3*head[7])return false;
      frame=true;
    }
    if(marker===0xda){
      if(!frame || length<8 || length!==6+2*head[2])return false;
      const eoi=Buffer.from([255,217]);
      for(let offset=pos+length+1;offset+2<=size;offset+=65535){
        if((await read(offset,Math.min(65536,size-offset))).includes(eoi))return true;
      }
      return false;
    }
    pos+=length;
  }
  return false;
}

async function gifComplete(read,size) {
  const table=flags=>(flags&128)?6<<(flags&7):0;
  const byte=async pos=>(await read(pos,1))[0];
  let pos=13+table(await byte(10)),image=false;
  while(pos<size){
    const tag=await byte(pos++);
    if(tag===0x3b)return image && pos===size;
    if(tag===0x21)pos++;
    else if(tag===0x2c){
      const descriptor=await read(pos,9);
      if(descriptor.length!==9 || !descriptor.readUInt16LE(4) || !descriptor.readUInt16LE(6))return false;
      pos+=9+table(descriptor[8]);
      const bits=await byte(pos++);
      if(!(bits>=2 && bits<=8) || !await byte(pos))return false;
      image=true;
    }else return false;
    let length;
    while((length=await byte(pos++)))pos+=length;
  }
  return false;
}

async function webpComplete(read,size) {
  const length=await read(4,4);
  if(length.length!==4 || length.readUInt32LE(0)!==size-8)return false;
  let image=false,pos=12;
  while(pos+8<=size){
    const head=await read(pos,8);
    if(head.length!==8)return false;
    const type=head.toString('ascii',0,4),bytes=head.readUInt32LE(4);
    if((type==='VP8 ' && bytes>10) || (type==='VP8L' && bytes>5) || (type==='ANMF' && bytes>24))image=true;
    pos+=8+bytes+(bytes%2);
  }
  return image && pos===size;
}

async function containerComplete(file,size,image,signal) {
  const handle=await fs.open(file,'r');
  try {
    let pos=0,metadata=false,payload=false;
    while(pos<size){
      signal?.throwIfAborted();
      const head=await readChunk(handle,pos,16);
      if(head.length<8 || (head.readUInt32BE(0)===1 && head.length<16))return false;
      const box=readBoxHeader(head,0,size-pos);
      if(!box)return false;
      if(box.type===(image?'meta':'moov') && box.end>box.start)metadata=true;
      if(box.type==='mdat' && box.end>box.start)payload=true;
      pos+=box.next;
    }
    return metadata && payload;
  }finally{await handle.close();}
}

async function inspectEnvelope(file,size,type,signal) {
  const handle=await fs.open(file,'r');
  let header;
  try{header=await readChunk(handle,0,32);}finally{await handle.close();}
  if(header.length<10)return null;
  if(header.toString('ascii',4,8)==='ftyp' || ['moov','wide','mdat','free'].includes(header.toString('ascii',4,8))){
    const image=type==='image';
    if(image!==/^(avif|avis|heic|heix|mif1|msf1|hevc|hevx)$/.test(header.toString('ascii',8,12)))return null;
    if(!await containerComplete(file,size,image,signal))return null;
    return {container:'mov',dimensions:image?null:await probeMp4(file)};
  }
  if(type==='video')return header.readUInt32BE(0)===0x1a45dfa3?{container:'matroska'}:null;
  const dimensions=await probeImage(file);
  if(!dimensions)return null;
  return await checkImage(file,size,dimensions.codec,signal)?{dimensions}:null;
}

function frameRate(value){
  const [a,b=1]=String(value).split('/').map(Number);
  return a>0 && b>0 && Number.isFinite(a/b)?a/b:0;
}
function streamProperties(stream,streams){
  const audio=streams.find(s=>s.codec_type==='audio');
  return {fps:frameRate(stream.avg_frame_rate)||frameRate(stream.r_frame_rate),
    bitrate:Number(stream.bit_rate)||0,hasAudio:Boolean(audio),audioCodec:audio?.codec_name};
}
module.exports = { frameRate,streamProperties,probeImage, probeMp4, inspectEnvelope };
