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
    const opts={gate,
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
