const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { downloadMedia } = require('../src/main/sns/mediaDownload');

async function destination(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'sns-transfer-'));
  t.after(() => fs.rm(dir,{recursive:true,force:true}));
  return path.join(dir,'image.part');
}

const url = 'https://pbs.twimg.com/media/fixture?name=orig';
const signal = () => new AbortController().signal;

test('retries a truncated object and publishes only its verified length', async t => {
  const file = await destination(t);
  let attempts = 0;
  const request = async () => {
    attempts++;
    return new Response(attempts===1?'a':'abc',{headers:{'Content-Type':'image/jpeg','Content-Length':'3'}});
  };
  await downloadMedia(url,file,signal(),{request,wait:async()=>{}});
  assert.equal(attempts,2);
  assert.equal(await fs.readFile(file,'utf8'),'abc');
});

test('rejects HTML and does not retry access denial or rate limits', async t => {
  const file = await destination(t);
  for (const [response,code] of [
    [new Response('<html>sign in</html>',{headers:{'Content-Type':'text/html'}}),'invalid-media'],
    [new Response(null,{status:403}),'access'],
    [new Response(null,{status:429}),'rate-limit']
  ]) {
    let attempts=0;
    await assert.rejects(downloadMedia(url,file,signal(),{request:async()=>{attempts++;return response;}}),{code});
    assert.equal(attempts,1);
    await assert.rejects(fs.stat(file),{code:'ENOENT'});
  }
});

test('a partial Content-Range cannot be mistaken for a complete HTTP 200 body',async t=>{
  const file=await destination(t);
  await assert.rejects(downloadMedia(url,file,signal(),{request:async()=>new Response('part',{
    headers:{'content-type':'image/png','content-range':'bytes 0-3/100'}})}),{code:'invalid-media'});
  await assert.rejects(fs.stat(file),{code:'ENOENT'});
});

test('allows steady streams longer than the stall timeout and aborts truly stalled or oversized streams', async t => {
  const file = await destination(t);
  const steadyRequest = async () => new Response(new ReadableStream({
    async start(controller) {
      for (const part of ['aa', 'bb', 'cc']) {
        await new Promise(resolve => setTimeout(resolve, 30));
        controller.enqueue(Buffer.from(part));
      }
      controller.close();
    }
  }), { headers: { 'Content-Type': 'video/mp4', 'Content-Length': '6' } });
  await downloadMedia(url, file, signal(), {
    request: steadyRequest,
    headerTimeoutMs: 100,
    stallTimeoutMs: 60,
    totalTimeoutMs: 500,
    wait: async () => {}
  });
  assert.equal(await fs.readFile(file, 'utf8'), 'aabbcc');

  const file2 = await destination(t);
  let stallAttempts = 0;
  const stalledRequest = async (_u, { signal: reqSignal }) => {
    stallAttempts++;
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.from('a'));
        reqSignal.addEventListener('abort', () => controller.error(new Error('aborted')), { once: true });
      }
    }), { headers: { 'Content-Type': 'video/mp4', 'Content-Length': '10' } });
  };
  await assert.rejects(downloadMedia(url, file2, signal(), {
    request: stalledRequest,
    headerTimeoutMs: 100,
    stallTimeoutMs: 40,
    totalTimeoutMs: 500,
    wait: async () => {}
  }), { code: 'network' });
  assert.equal(stallAttempts, 3);

  const file3 = await destination(t);
  let bigAttempts = 0;
  await assert.rejects(downloadMedia(url, file3, signal(), {
    request: async () => {
      bigAttempts++;
      return new Response('0123456789', { headers: { 'Content-Type': 'video/mp4', 'Content-Length': '10' } });
    },
    maxBytes: 5,
    wait: async () => {}
  }), { code: 'invalid-media' });
  assert.equal(bigAttempts, 1);
  await assert.rejects(fs.stat(file3), { code: 'ENOENT' });
});

const {transfer,archive,mustStopTransfer}=require('../src/main/sns/archive');
for(const directBest of [true,false]){
  test((directBest?'Direct':'yt-dlp')+' 429 blocks alternate CDN, other backend and queued work',async t=>{
    const file=await destination(t);
    const calls=[],gate={};
    const media={type:'video',videoUseTool:true,postUrl:'https://x.com/example/status/1',urls:[url,url],directBest};
    const opts={gate,post:{platform:'X',account:'example',id:'1'},
      download:async()=>{calls.push('direct');throw Object.assign(Error('HTTP 429'),{code:'rate-limit'});},
      runTool:async()=>{calls.push('tool');throw Error('HTTP Error 429');}};
    await assert.rejects(transfer(media,file,signal(),null,opts),/429/);
    await assert.rejects(transfer(media,file,signal(),null,opts),{code:'rate-limit'});
    assert.deepEqual(calls,[directBest?'direct':'tool']);
  });
}
test('unsafe paths and storage errors are terminal, archive retains rate-limit in errors',async t=>{
  for(const code of ['storage','ENOSPC','EPERM','EACCES','ENODEV','EEXIST','ELOOP','ESTALE']){
    assert.equal(mustStopTransfer({code},signal()),true);
  }
  const root=path.dirname(await destination(t));
  let calls=0;
  const result=await archive({platform:'X',account:'fixture',accountId:'111',id:'22',text:'ok',date:'2026-01-01',
    media:[1,2].map(id=>({id:String(id),type:'image'}))},{root,signal:signal(),mediaConcurrency:1,
    transfer:async()=>{calls++;throw Object.assign(Error('HTTP 429'),{code:'rate-limit'});}});
  assert.equal(calls,1);
  assert.equal(result.counts.failed,2);
  assert.deepEqual(result.errors,['rate-limit']);
  assert.deepEqual(result.pending.mediaIds,['1','2']);
});

const {sample}=require('./sns-fixtures');
const {createSemaphore}=require('../src/main/sns/concurrency');
const post={platform:'X',id:'1',account:'example',accountId:'23',date:'2026-01-01',text:'fixture',
  url:'https://x.com/example/status/1'};
const clip={id:'movie',type:'video',videoUseTool:true,postUrl:post.url+'?source=discard',urls:[url],width:32,height:24};

test('exit 0 with 429 closes the gate before cleanup and release, retaining the verified file',async t=>{
  const file=await destination(t),bytes=sample(),gate={},toolLimiter=createSemaphore(1);
  let tools=0,direct=0,cleaned=false;
  const credentials={platform:'X',async withWritableFile(run){
    const result=await run(null);
    assert.equal(gate.limited,true);
    cleaned=true;
    return result;
  }};
  const options={post,gate,toolLimiter,download:async()=>{direct++;throw Error('unexpected');},runTool:async(_,args)=>{
    tools++;
    for(const flag of ['--ignore-config','--no-plugin-dirs','--no-remote-components','--no-cache-dir'])assert.ok(args.includes(flag));
    assert.equal(args[args.indexOf('--max-filesize')+1],'4G');
    assert.equal(args.at(-1),post.url);
    const filepath=args[args.indexOf('-o')+1].replace('%(ext)s','mp4');
    await fs.writeFile(filepath,bytes);
    return {stdout:JSON.stringify({filepath,width:32,height:24}),rateLimited:true,stderrTruncated:false};
  }};
  const results=await Promise.allSettled(['','2','3'].map(suffix=>transfer(clip,file+suffix,signal(),credentials,options)));
  assert.equal(results[0].value?.rateLimited,true);
  assert.ok(results.slice(1).every(r=>r.reason.code==='rate-limit'));
  assert.equal(cleaned,true);
  assert.deepEqual([tools,direct],[1,0]);
  assert.deepEqual(await fs.readFile(file),bytes);
  assert.deepEqual(await fs.readdir(path.dirname(file)),[path.basename(file)]);
});

test('archive commits a valid tool result while preserving 429 or truncated diagnostics',async t=>{
  const bytes=sample();
  for(const rateLimited of [true,false]){
    const root=path.dirname(await destination(t)),gate={};
    const runTool=async(_,args)=>{
      const filepath=args[args.indexOf('-o')+1].replace('%(ext)s','mp4');
      await fs.writeFile(filepath,bytes);
      return {stdout:JSON.stringify({filepath,width:32,height:24}),rateLimited,stderrTruncated:!rateLimited};
    };
    const result=await archive({...post,media:[clip]},{root,signal:signal(),
      transfer:(m,file,stop)=>transfer(m,file,stop,null,{post,gate,runTool,download:assert.fail})});
    assert.deepEqual(result.errors,[rateLimited?'rate-limit':'extractor']);
    assert.equal(Boolean(gate.limited),rateLimited);
    assert.equal(result.record.media[0].integrity,'verified');
    assert.deepEqual(await fs.readFile(path.join(result.record.folder,result.record.media[0].file)),bytes);
  }
});

test('exit 0 plus 429 without a usable file never falls back',async t=>{
  const file=await destination(t),gate={};
  let direct=0;
  for(const stdout of ['', '{}']){
    gate.limited=false;
    await assert.rejects(transfer(clip,file,signal(),null,{post,gate,download:()=>{direct++;},
      runTool:async()=>({stdout,rateLimited:true})}),{code:'rate-limit'});
    assert.equal(gate.limited,true);
  }
  assert.equal(direct,0);
  assert.deepEqual(await fs.readdir(path.dirname(file)),[]);
});

test('a staging limit preserves an earlier verified candidate with an explicit warning',async t=>{
  const file=await destination(t),bytes=sample();
  const result=await transfer({...clip,directBest:true,ext:'mp4'},file,signal(),null,{
    post,staging:{maxFile:10},download:async(_url,target)=>fs.writeFile(target,bytes),
    runTool:async(_,args)=>{
      const filepath=args[args.indexOf('-o')+1].replace('%(ext)s','mp4');
      await fs.writeFile(filepath,Buffer.alloc(11));
      return {stdout:JSON.stringify({filepath})};
    }
  });
  assert.equal(result.workLimited,true);
  assert.equal(result.source,'direct');
  assert.deepEqual(await fs.readFile(file),bytes);
  assert.deepEqual(await fs.readdir(path.dirname(file)),[path.basename(file)]);
});
