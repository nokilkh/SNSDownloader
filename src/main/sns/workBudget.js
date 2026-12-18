const fs = require('node:fs/promises');
const path = require('node:path');

const MiB = 1024*1024;
const limits = Object.freeze({
  viewer:8*MiB, body:16*MiB, pending:32, concurrent:2, decoded:256*MiB,
  output:512*MiB, records:250000, pages:10000, items:250000,
  pixels:100000000n, inflate:512*MiB, pngMs:30000,
  media:4096*MiB, staging:8192*MiB
});
const exceeded = () => Object.assign(Error('work-limit'), {code:'unverified'});

function createWorkBudget(overrides={}) {
  const left={...limits,...overrides};
  let limited=false;
  return {
    consume(key,amount=1) {
      if(limited || !Number.isSafeInteger(amount) || amount<0 || !(left[key]>=amount)){
        limited=true;
        throw exceeded();
      }
      left[key]-=amount;
    },
    get limited(){return limited;},
    stop(){limited=true;throw exceeded();},
    remaining:key=>left[key]
  };
}

async function boundedText(response,max,signal) {
  if(!response.body || Number(response.headers?.get('content-length'))>max){
    await response.body?.cancel().catch(()=>{});
    throw exceeded();
  }
  const chunks=[];
  let bytes=0;
  for await(const chunk of response.body){
    signal?.throwIfAborted();
    if((bytes+=chunk.byteLength)>max)throw exceeded();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks,bytes).toString('utf8');
}

// Account for .part, fragments, separate tracks and the muxed file together.
// This is a sampled limit plus a final check, not a filesystem quota.
async function monitorStaging(base,signal,run,{max=limits.staging,maxFile=limits.media,interval=250}={}) {
  const dir=path.dirname(base),prefix=path.basename(base)+'.tool.';
  const controller=new AbortController();
  const stop=AbortSignal.any([signal,controller.signal]);
  async function check(){
    const info=await fs.statfs(dir);
    if(info.bavail*info.bsize<64*MiB)throw Object.assign(Error('storage'),{code:'ENOSPC'});
    let bytes=0;
    for(const name of await fs.readdir(dir)){
      if(!name.startsWith(prefix))continue;
      const stat=await fs.lstat(path.join(dir,name)).catch(e=>{if(e.code!=='ENOENT')throw e;});
      if(stat && (!stat.isFile() || stat.size>maxFile || (bytes+=stat.size)>max))throw exceeded();
    }
  }
  await check();
  stop.throwIfAborted();
  let checking;
  const timer=setInterval(()=>{
    if(!checking && !stop.aborted)checking=check().catch(e=>controller.abort(e)).finally(()=>{checking=null;});
  },interval);
  try {
    const result=await run(stop);
    clearInterval(timer);
    await checking;
    stop.throwIfAborted();
    await check();
    return result;
  } catch(error){
    if(controller.signal.aborted)throw controller.signal.reason;
    throw error;
  } finally {
    clearInterval(timer);
    await checking;
  }
}

module.exports={limits,exceeded,createWorkBudget,boundedText,monitorStaging};
