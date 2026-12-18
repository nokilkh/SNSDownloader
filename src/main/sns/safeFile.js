const fs=require('node:fs/promises');
const {constants}=require('node:fs');
const path=require('node:path');
const {createHash}=require('node:crypto');
const {assertPlainWindowsFile}=require('./windowsAcl');

const chunkSize=128*1024;
const changed=()=>Error('archive-changed');
const fields=['dev','ino','size','mtimeMs','ctimeMs','birthtimeMs','nlink'];
const sameFile=(a,b)=>fields.every(key=>a[key]===b[key]);
function checkFile(stat,expected,maxBytes){
  if(!stat.isFile() || stat.isSymbolicLink() || stat.nlink!==1 || !Number.isSafeInteger(stat.size) ||
    stat.size<0 || stat.size>maxBytes || (expected && !sameFile(stat,expected)))throw changed();
}

async function assertPathUnchanged(snapshot){
  const {io,file,canonical}=snapshot;
  checkFile(await io.lstat(file),snapshot,snapshot.size);
  if(canonical && await io.realpath(file)!==file)throw changed();
}

async function assertUnchanged(handle,snapshot){
  await assertPathUnchanged(snapshot);
  checkFile(await handle.stat(),snapshot,snapshot.size);
}

async function openVerifiedFile(file,{io=fs,maxBytes=Number.MAX_SAFE_INTEGER,expected,canonical=false,checkReparse=true}={}){
  const initial=await io.lstat(file);
  checkFile(initial,expected,maxBytes);
  if(checkReparse && process.platform==='win32')await assertPlainWindowsFile(file);
  const flags=constants.O_RDONLY | (process.platform==='win32'?0:constants.O_NOFOLLOW|constants.O_NONBLOCK);
  const handle=await io.open(file,flags);
  try{
    const snapshot={file,io,canonical};
    for(const key of fields)snapshot[key]=initial[key];
    await assertUnchanged(handle,snapshot);
    return {handle,snapshot};
  }catch(error){
    await handle.close();
    throw error;
  }
}

async function readBoundedFile(handle,{snapshot,maxBytes}){
  if(!Number.isSafeInteger(maxBytes) || snapshot.size>maxBytes)throw changed();
  const data=Buffer.alloc(snapshot.size);
  for(let offset=0;offset<data.length;){
    const {bytesRead}=await handle.read(data,offset,Math.min(chunkSize,data.length-offset),offset);
    if(!bytesRead)throw changed();
    offset+=bytesRead;
  }
  await assertUnchanged(handle,snapshot);
  return data;
}

// Hash and optionally copy the exact same bytes. Never follow the input path
// again for a second read, even if the destination is on another volume.
async function hashHandle({handle,snapshot},{output,signal}={}){
  const buffer=Buffer.alloc(Math.min(chunkSize,snapshot.size));
  const hash=createHash('sha256');
  for(let offset=0;offset<snapshot.size;){
    signal?.throwIfAborted();
    const {bytesRead}=await handle.read(buffer,0,Math.min(buffer.length,snapshot.size-offset),offset);
    if(!bytesRead)throw changed();
    const chunk=buffer.subarray(0,bytesRead);
    hash.update(chunk);
    if(output)await output.writeFile(chunk);
    offset+=bytesRead;
  }
  await assertUnchanged(handle,snapshot);
  return hash.digest('hex');
}

function byteRange(range,size){
  if(range==null)return {start:0,end:size-1};
  const match=/^bytes=(\d*)-(\d*)$/i.exec(range);
  if(!match || !size || (!match[1] && !match[2]))return null;
  const first=Number(match[1]),last=Number(match[2]);
  if(!Number.isSafeInteger(first) || !Number.isSafeInteger(last))return null;
  if(!match[1])return last?{start:Math.max(0,size-last),end:size-1}:null;
  const end=match[2]?Math.min(last,size-1):size-1;
  return first<=end?{start:first,end}:null;
}

const types={jpg:'image/jpeg',jpeg:'image/jpeg',png:'image/png',webp:'image/webp',gif:'image/gif',
  avif:'image/avif',heic:'image/heic',bmp:'image/bmp',mp4:'video/mp4',m4v:'video/mp4',
  webm:'video/webm',mov:'video/quicktime',mkv:'video/x-matroska'};

async function mediaResponse({handle,snapshot},{range,signal,head=false}={}){
  const {size,file}=snapshot;
  const span=byteRange(range,size);
  const headers={'Accept-Ranges':'bytes','Cache-Control':'no-store','X-Content-Type-Options':'nosniff',
    'Content-Type':types[path.extname(file).slice(1)]||'application/octet-stream'};
  if(!span || head || !size || signal?.aborted){
    await handle.close();
    signal?.throwIfAborted();
    if(!span)return new Response(null,{status:416,headers:{...headers,'Content-Range':'bytes */'+size}});
  }
  const {start,end}=span;
  if(range!=null)headers['Content-Range']='bytes '+start+'-'+end+'/'+size;
  headers['Content-Length']=String(end-start+1);
  const init={status:range!=null?206:200,headers};
  if(head || !size)return new Response(null,init);

  let position=start,closing,abort;
  function close(){
    signal?.removeEventListener('abort',abort);
    return closing??=handle.close();
  }
  const stream=new ReadableStream({
    start(controller){
      abort=()=>{controller.error(signal.reason);void close().catch(()=>{});};
      signal?.addEventListener('abort',abort,{once:true});
    },
    async pull(controller){
      try{
        const chunk=Buffer.alloc(Math.min(chunkSize,end-position+1));
        const {bytesRead}=await handle.read(chunk,0,chunk.length,position);
        if(closing)return;
        if(!bytesRead)throw changed();
        position+=bytesRead;
        controller.enqueue(chunk.subarray(0,bytesRead));
        if(position>end){
          controller.close();
          await close();
        }
      }catch(error){
        if(!closing)controller.error(error);
        await close();
      }
    },
    cancel:close
  },{highWaterMark:0});
  try{return new Response(stream,init);}
  catch(error){await close();throw error;}
}

module.exports={openVerifiedFile,assertUnchanged,assertPathUnchanged,readBoundedFile,hashHandle,mediaResponse};
