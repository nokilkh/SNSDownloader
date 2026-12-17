const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { mapLimit, createSemaphore } = require('../src/main/sns/concurrency');
const { probeImage, probeMp4 } = require('../src/main/sns/mediaProbe');
const { downloadMedia } = require('../src/main/sns/mediaDownload');
const {png,sample}=require('./sns-fixtures');
const { archive, scan, transfer } = require('../src/main/sns/archive');
const { normalize, target } = require('../src/main/sns/sources');

function box(type, body) {
  const buf = Buffer.alloc(8 + body.length);
  buf.writeUInt32BE(buf.length, 0);
  buf.write(type, 4, 4, 'ascii');
  body.copy(buf, 8);
  return buf;
}

function makeMinimalMp4({ width = 1080, height = 1920, codec = 'avc1', withAudio = true, fragmented = false } = {}) {
  const ftyp = box('ftyp', Buffer.from('isom\x00\x00\x02\x00isommp41', 'binary'));
  const hdlrVide = box('hdlr', Buffer.concat([Buffer.alloc(8), Buffer.from('vide', 'ascii'), Buffer.alloc(12)]));
  const sampleEntry = Buffer.alloc(8 + 28);
  sampleEntry.writeUInt32BE(sampleEntry.length, 0);
  sampleEntry.write(codec, 4, 4, 'ascii');
  sampleEntry.writeUInt16BE(width, 8 + 24);
  sampleEntry.writeUInt16BE(height, 8 + 26);
  const stsdBody = Buffer.alloc(8);
  stsdBody.writeUInt32BE(1, 4);
  const stsd = box('stsd', Buffer.concat([stsdBody, sampleEntry]));
  const videTrak = box('trak', box('mdia', Buffer.concat([hdlrVide, box('minf', box('stbl', stsd))])));
  const parts = [videTrak];
  if (withAudio) {
    const hdlrSoun = box('hdlr', Buffer.concat([Buffer.alloc(8), Buffer.from('soun', 'ascii'), Buffer.alloc(12)]));
    parts.push(box('trak', box('mdia', hdlrSoun)));
  }
  if (fragmented) parts.push(box('mvex', Buffer.alloc(8)));
  const moov = box('moov', Buffer.concat(parts));
  const mdat = box('mdat', Buffer.alloc(16));
  return Buffer.concat([ftyp, mdat, moov]);
}

function makePng(width, height) {
  const buf = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 4, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

function makeGif(width, height) {
  const buf = Buffer.alloc(10);
  buf.write('GIF89a', 0, 6, 'ascii');
  buf.writeUInt16LE(width, 6);
  buf.writeUInt16LE(height, 8);
  return buf;
}

function makeWebpVp8x(width, height) {
  const buf = Buffer.alloc(30);
  buf.write('RIFF', 0, 4, 'ascii');
  buf.writeUInt32LE(22, 4);
  buf.write('WEBP', 8, 4, 'ascii');
  buf.write('VP8X', 12, 4, 'ascii');
  buf.writeUInt32LE(10, 16);
  const w = width - 1;
  const h = height - 1;
  buf[24] = w & 0xff; buf[25] = (w >> 8) & 0xff; buf[26] = (w >> 16) & 0xff;
  buf[27] = h & 0xff; buf[28] = (h >> 8) & 0xff; buf[29] = (h >> 16) & 0xff;
  return buf;
}

function makeJpeg(width, height, largeApp1 = false) {
  const appLen = largeApp1 ? 65000 : 12;
  const app1 = Buffer.alloc(2 + appLen);
  app1[0] = 0xff; app1[1] = 0xe1;
  app1.writeUInt16BE(appLen, 2);
  const sof = Buffer.alloc(11);
  sof[0] = 0xff; sof[1] = 0xc0;
  sof.writeUInt16BE(9, 2);
  sof[4] = 8;
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app1, sof, Buffer.from([0xff, 0xd9])]);
}

function makeBmp(width, height) {
  const buf = Buffer.alloc(26);
  buf.write('BM', 0, 2, 'ascii');
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(width, 18);
  buf.writeInt32LE(-height, 22);
  return buf;
}

test('probeImage parses PNG, GIF, WebP, JPEG (including large APP1), BMP and returns null for unknown files', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sns-probe-img-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const cases = [
    ['a.png', makePng(4096, 2731), { width: 4096, height: 2731, hasAudio: false, codec: 'png' }],
    ['b.gif', makeGif(640, 480), { width: 640, height: 480, hasAudio: false, codec: 'gif' }],
    ['c.webp', makeWebpVp8x(1920, 1080), { width: 1920, height: 1080, hasAudio: false, codec: 'webp' }],
    ['d.jpg', makeJpeg(3000, 4000, false), { width: 3000, height: 4000, hasAudio: false, codec: 'mjpeg' }],
    ['e.jpg', makeJpeg(2048, 1536, true), { width: 2048, height: 1536, hasAudio: false, codec: 'mjpeg' }],
    ['f.bmp', makeBmp(800, 600), { width: 800, height: 600, hasAudio: false, codec: 'bmp' }],
    ['g.bin', Buffer.from('not an image file at all'), null]
  ];
  for (const [name, data, expected] of cases) {
    const file = path.join(dir, name);
    await fs.writeFile(file, data);
    assert.deepEqual(await probeImage(file), expected, name);
  }
});

test('probeMp4 parses non-fragmented MP4 dimensions/audio/codec and returns null for fragmented or non-MP4', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sns-probe-mp4-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const f1 = path.join(dir, 'ok.mp4');
  await fs.writeFile(f1, makeMinimalMp4({ width: 1080, height: 1920, codec: 'avc1', withAudio: true }));
  assert.deepEqual(await probeMp4(f1), { width: 1080, height: 1920, hasAudio: true, codec: 'h264' });

  const f2 = path.join(dir, 'mute.mp4');
  await fs.writeFile(f2, makeMinimalMp4({ width: 720, height: 1280, codec: 'hvc1', withAudio: false }));
  assert.deepEqual(await probeMp4(f2), { width: 720, height: 1280, hasAudio: false, codec: 'hevc' });

  const f3 = path.join(dir, 'frag.mp4');
  await fs.writeFile(f3, makeMinimalMp4({ fragmented: true }));
  assert.equal(await probeMp4(f3), null);

  const f4 = path.join(dir, 'other.webm');
  await fs.writeFile(f4, Buffer.from('\x1a\x45\xdf\xa3webm-data', 'binary'));
  assert.equal(await probeMp4(f4), null);
});

test('downloadMedia returns accurate inline SHA-256 and bytes even after stream retry', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sns-dl-hash-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'out.bin');
  const payload = 'hello-inline-sha256-payload';
  let attempts = 0;
  const result = await downloadMedia('https://pbs.twimg.com/media/fixture?name=orig', file, new AbortController().signal, {
    wait: async () => {},
    request: async () => {
      attempts++;
      return new Response(attempts === 1 ? 'short' : payload, {
        headers: { 'Content-Type': 'image/jpeg', 'Content-Length': String(payload.length) }
      });
    }
  });
  assert.equal(attempts, 2);
  assert.equal(result.bytes, payload.length);
  assert.equal(result.sha256, createHash('sha256').update(payload).digest('hex'));
});

test('createSemaphore enforces concurrency cap and rejects aborted waiters cleanly', async () => {
  const sem = createSemaphore(2);
  let active = 0;
  let peak = 0;
  await mapLimit([1, 2, 3, 4, 5, 6], 6, async () => {
    await sem.run(async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 15));
      active--;
    });
  });
  assert.equal(peak, 2);

  const r1 = await sem.acquire();
  const r2 = await sem.acquire();
  const controller = new AbortController();
  const queued = sem.acquire(controller.signal);
  controller.abort();
  await assert.rejects(queued, err => err.name === 'AbortError' || err.code === 'ABORT_ERR');
  r1();
  r2();
  const r3 = await sem.acquire();
  r3();
});

test('archive skips rewriting unchanged files, respects verifiedSet on retry, and downloads media concurrently in order', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sns-perf-archive-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const signal = new AbortController().signal;
  let inFlight = 0;
  let peak = 0;
  const post = {
    platform: 'IG', account: 'sample', accountId: '123', id: '9001',
    date: '2026-10-01T00:00:00Z', kind: 'post', text: 'unchanged text',
    media: [1, 2, 3, 4].map(order => ({ id: 'm' + order, type: 'image', ext: 'png', order, altState: 'na' })),
    expected: 4
  };
  const transferFn = async (media, file) => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise(resolve => setTimeout(resolve, 20));
    const data = png(100 * media.order, 100);
    await fs.writeFile(file, data);
    inFlight--;
    return { width: 100 * media.order, height: 100, quality: 'best', ext: 'png', bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') };
  };
  const first = await archive(post, { root, transfer: transferFn, signal, mediaConcurrency: 4 });
  assert.ok(peak >= 2, `expected concurrent media downloads, got peak=${peak}`);
  assert.deepEqual(first.record.media.map(m => m.id), ['m1', 'm2', 'm3', 'm4']);

  const metaPath = path.join(first.record.folder, 'metadata.json');
  const mdPath = path.join(first.record.folder, 'index.md');
  const beforeMetaMtime = (await fs.stat(metaPath)).mtimeMs;
  const beforeMdMtime = (await fs.stat(mdPath)).mtimeMs;
  await new Promise(resolve => setTimeout(resolve, 25));

  // Second unchanged run should not rewrite metadata.json or index.md.
  const second = await archive(post, { root, transfer: transferFn, signal, previous: first.record });
  assert.equal(second.counts.skipped, 4);
  assert.equal((await fs.stat(metaPath)).mtimeMs, beforeMetaMtime);
  assert.equal((await fs.stat(mdPath)).mtimeMs, beforeMdMtime);

  // Retry with verifiedSet avoids re-hashing pre-verified files even if content differs (proving verifiedSet short-circuit).
  const verifiedSet = new Set(first.record.media.map(m => path.join(first.record.folder, m.file)));
  let retryTransferCalls = 0;
  const third = await archive(post, {
    root, signal, previous: first.record, retry: true, verifiedSet,
    transfer: async () => { retryTransferCalls++; throw new Error('should not re-download'); }
  });
  assert.equal(retryTransferCalls, 0);
  assert.equal(third.counts.skipped, 4);
});

test('scan supports platform filtering without traversing other platform folders', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sns-perf-scan-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const signal = new AbortController().signal;
  const writeOne = async (platform, id) => archive({
    platform, account: 'user1', accountId: '10', id, date: '2026-10-01T00:00:00Z',
    kind: 'post', text: 'hi', media: []
  }, { root, signal, transfer: async () => { throw new Error('unused'); } });
  await writeOne('X', '101');
  await writeOne('IG', '202');
  await writeOne('TikTok', '303');

  const igOnly = await scan(root, { platforms: ['IG'] });
  assert.deepEqual(igOnly.map(r => r.platform), ['IG']);
  const all = await scan(root);
  assert.equal(all.length, 3);
});

test('X progressive mp4 video gets directBest and transfer tries direct first before yt-dlp', async t => {
  const [post] = normalize(target('X', 'Boss'), 'posts', [
    [2, { tweet_id: '555', author: { id: '99', name: 'Boss' }, user: { id: '99' }, content: 'clip' }],
    [3, 'https://video.twimg.com/ext_tw_video/555/pu/vid/1280x720/clip.mp4', {
      tweet_id: '555', author: { id: '99', name: 'Boss' }, user: { id: '99' },
      num: 1, extension: 'mp4', type: 'video', width: 1280, height: 720, hasAudio:true,
      variants:[{width:1280,height:720,urls:['https://video.twimg.com/ext_tw_video/555/pu/vid/1280x720/clip.mp4']}]
    }]
  ]);
  assert.equal(post.media[0].directBest, true);
  assert.equal(post.media[0].videoUseTool, true);

  // A validated direct file skips yt-dlp. FFprobe and FFmpeg still check the stream.
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sns-direct-first-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const mp4Bytes = sample('mp4',1280,720);
  const oldFetch = global.fetch;
  let calls=0;
  global.fetch = async () => new Response(mp4Bytes, { headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(mp4Bytes.length) } });
  try {
    const outFile = path.join(dir, 'clip.part');
    const res = await transfer(post.media[0], outFile, new AbortController().signal, null,{runTool:async()=>{calls++;throw Error('unexpected');}});
    assert.equal(res.source, 'direct');
    assert.equal(res.quality, 'best');
    assert.equal(res.width, 1280);
    assert.equal(res.height, 720);
    assert.equal(res.hasAudio, true);
    assert.equal(res.sha256, createHash('sha256').update(mp4Bytes).digest('hex'));
    assert.equal(calls,0);
  } finally {
    global.fetch = oldFetch;
  }
});

test('transfer falls back to yt-dlp when directBest video returns 403 or low resolution', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sns-direct-fallback-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const media = {
    id: 'v1', type: 'video', ext: 'mp4', order: 0, altState: 'na',
    urls: ['https://v19-webapp-prime.tiktok.com/v.mp4'],
    postUrl: 'https://www.tiktok.com/@sample/video/7709134472410631445',
    videoUseTool: true, directBest: true, width: 1080, height: 1920
  };
  const hiResMp4 = sample('mp4',1080,1920);
  const loResMp4 = sample('mp4',540,960);
  const video=path.join(dir,'sample.mp4');
  await fs.writeFile(video,hiResMp4);
  let calls=0;
  const runTool=async(_tool,args,signal)=>{
    calls++;
    return require('../src/main/sns/sources').runFile(process.execPath,
      [path.join(__dirname,'fixtures','fake-ytdlp.js'),...args],{signal,env:{...process.env,SNS_TEST_VIDEO:video}});
  };
  const oldFetch=global.fetch;
  try {
    // Case 1: direct 403 -> cleans up and falls back to yt-dlp
    global.fetch = async () => new Response(null, { status: 403 });
    const f1 = path.join(dir, 'case1.part');
    const r1 = await transfer(media, f1, new AbortController().signal, null,{runTool});
    assert.equal(r1.source, 'yt-dlp');
    assert.equal(r1.quality, 'best');

    // Case 2: direct returns low-resolution mp4 -> upgrades via yt-dlp
    global.fetch = async () => new Response(loResMp4, { headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(loResMp4.length) } });
    const f2 = path.join(dir, 'case2.part');
    const r2 = await transfer(media, f2, new AbortController().signal, null,{runTool});
    assert.equal(r2.source, 'yt-dlp');
    assert.equal(r2.quality, 'best');
    assert.equal(r2.width, 1080);

    assert.equal(calls,2);
  } finally {
    global.fetch = oldFetch;
  }
});

const {replacePostStats,archivePages}=require('../src/main/sns/concurrency');
const {createCounts}=require('../src/main/sns/backupResult');
const {runFileStream}=require('../src/main/sns/sources');
test('10,000 synthetic IG posts are drained in bounded windows and workers settle on error',async()=>{
  const items=Array.from({length:10000},(_,i)=>({platform:'IG',id:String(i)}));
  let max=0,active=0,done=0;
  await archivePages(items,async item=>{
    active++;await Promise.resolve();
    assert.equal(item.platform,'IG');done++;active--;
  },{onSize:n=>max=Math.max(max,n)});
  assert.equal(max,4);
  assert.equal(active,0);
  assert.equal(done,10000);
  await assert.rejects(archivePages(items,async item=>{
    if(item.id==='0')throw Error('storage');
    active++;await new Promise(resolve=>setImmediate(resolve));active--;
  }),/storage/);
  assert.equal(active,0);
});
test('100,000 incremental replacements, including repaired failures, agree with one full recount',()=>{
  const stats=new Map(),totals=createCounts();
  stats.values=()=>assert.fail('full scan during update');
  for(let i=0;i<100000;i++){
    const key=i%10001;
    replacePostStats(key,{added:1,skipped:i%3,versions:i%2,upgraded:i%4,failed:i<50000?1:0,limited:i%7},stats,totals);
  }
  const expected=createCounts();
  for(const entry of Map.prototype.values.call(stats))for(const field in expected)expected[field]+=entry[field];
  assert.deepEqual(totals,expected);
  assert.equal(totals.added,10001);
  assert.equal(totals.failed,0);
});
for(const format of ['array','jsonl'])test(format+' streams complete rows and rejects partial output, malformed data, oversized records and nonzero exit',async()=>{
  const rows=[[2,{text:'文字 [\\"x],'}],[-1,{error:'RateLimitError'}]];
  const first=JSON.stringify(rows[0]);
  const str=format==='array'?JSON.stringify(rows):rows.map(r=>JSON.stringify(r)).join('\n');
  const partial=format==='array'?'['+first+',[-1,{':first+'\n{"bad":';
  for(const [output,exit,limit,expected] of [[str,0,8192,2],[partial,0,8192,1],[str,1,8192,2],
    ['bad',0,8192,0],[str,0,5,0]]){
    const seen=[];
    const run=runFileStream(process.execPath,['-e',
      'for(const b of Buffer.from(process.argv[1]))process.stdout.write(Buffer.from([b]));process.exitCode=Number(process.argv[2])',
      output,String(exit)],{format,maxRecordBytes:limit,onRecord:async row=>{await Promise.resolve();seen.push(row);}});
    if(output===str && !exit && limit>5)await run;
    else await assert.rejects(run);
    assert.deepEqual(seen,rows.slice(0,expected));
  }
});
test('large streamed output applies backpressure, rolls stderr and preserves early rate-limit evidence',async()=>{
  let count=0,pending=0;
  const result=await runFileStream(process.execPath,['-e',String.raw`
    process.stderr.write('HTTP 429\n'+'x'.repeat(600000)+'tail');
    process.stdout.write(('{"text":"'+ 'x'.repeat(160)+'"}\n').repeat(10000));
  `],{format:'jsonl',stderrLimit:4096,onRecord:async()=>{
    assert.equal(++pending,1);await Promise.resolve();count++;pending--;
  }});
  assert.equal(result.stdout,'');
  assert.equal(count,10000);
  assert.equal(result.rateLimited,true);
  assert.equal(result.stderrTruncated,true);
  assert.equal(result.stderr.length,4096);
  assert.ok(result.stderr.endsWith('tail'));
});

test('a partial gallery listing retains valid posts without claiming a clean exit',async()=>{
  const {enumerate}=require('../src/main/sns/sources');
  const first=JSON.stringify([2,{author:{name:'example',id:'17'},tweet_id:'1',content:'partial'}]);
  for(const [output,diagnostic,code,issue] of [
    ['['+first+',','',0,'extractor'],
    ['['+first+',[-1,{"error":"RateLimitError"}]]','',1,'rate-limit'],
    ['['+first+']','error '+'x'.repeat(5000),0,'extractor'],
    ['['+first+']','',1,'extractor']
  ]){
    const runner=(_,args,signal,timeout,env,stream)=>args.includes('--version')?{stdout:'1.32.22'}:
      runFileStream(process.execPath,['-e',
        'process.stdout.write(process.argv[1]);process.stderr.write(process.argv[2]);process.exitCode=Number(process.argv[3]);',
        output,diagnostic,String(code)],{...stream,signal,timeout,stderrLimit:2048});
    const result=await enumerate(target('X','example'),'posts','https://x.com/example/tweets',null,
      new AbortController().signal,false,runner);
    assert.equal(result.posts[0].text,'partial');
    assert.ok(result.errors.includes(issue));
    assert.equal(result.coverage.reachedEnd,false);
  }
});
