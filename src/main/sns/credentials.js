const fs=require('node:fs');
const path=require('node:path');
const {randomUUID}=require('node:crypto');
const {sites}=require('./sources');
const {createAuthTemp}=require('./authTemp');
const {sessionSnapshot,hasVerifiedAccess,accessStatus}=require('./login');

async function withCredentialFile(content,fn,{signal,writable=false,registry}={}) {
  signal?.throwIfAborted();
  if(!content)return fn(null);
  if(!registry){
    // Standalone use. The app always supplies its shutdown registry.
    const root=await fs.promises.mkdtemp(path.join(require('node:os').tmpdir(),'sns-credentials-'));
    const local=createAuthTemp(root);
    try{return await withCredentialFile(content,fn,{signal,writable,registry:local});}
    finally{
      await local.drain();
      await fs.promises.rmdir(root).catch(()=>{throw Error('storage');});
    }
  }
  // Never share a file, even for a reader. A writer may replace its inode.
  return registry.withJar(content,file=>{
    signal?.throwIfAborted();
    return fn(file);
  },{writable});
}

function createCredentialProvider(getContent,{signal,registry}={}) {
  let snapshot;
  function use(fn,writable) {
    signal?.throwIfAborted();
    snapshot ??= getContent() || '';
    return withCredentialFile(snapshot,fn,{signal,writable,registry});
  }
  return {withReadOnlyFile:fn=>use(fn,false),withWritableFile:fn=>use(fn,true)};
}

// Electron Store here uses default UTF-8 JSON and reads the file on every get.
// Keep this compare/write/rename synchronous relative to all other main-process
// settings writes. Never fall back to a truncating write, even for EXDEV.
function commitCredential(store,platform,blob,expected,io=fs) {
  if(!Object.hasOwn(sites,platform))throw Error('invalid-account');
  const file=store.path;
  const temp=path.join(path.dirname(file),'.sns-settings-'+randomUUID()+'.tmp');
  const read=()=>{
    try{return io.readFileSync(file,'utf8');}
    catch(error){if(error.code!=='ENOENT')throw error;return null;}
  };
  let created=false,fd;
  try {
    const original=read();
    const latest=original===null?{}:JSON.parse(original);
    if(latest.credentials?.[platform]!==expected)throw Error('stale');
    latest.credentials={...latest.credentials};
    if(blob===undefined)delete latest.credentials[platform];
    else latest.credentials[platform]=blob;
    fd=io.openSync(temp,'wx',0o600);
    created=true;
    io.writeFileSync(fd,JSON.stringify(latest,null,'\t'));
    io.fsyncSync(fd);
    io.closeSync(fd);
    fd=undefined;
    if(read()!==original)throw Error('stale');
    io.renameSync(temp,file);
    created=false;
    if(process.platform!=='win32'){
      // Some filesystems cannot sync directory handles. The rename has
      // already committed at this point, so never attempt a rollback.
      try {
        const dir=io.openSync(path.dirname(file),'r');
        try{io.fsyncSync(dir);}finally{io.closeSync(dir);}
      } catch {}
    }
  } catch {throw Error('credential-save-failed');}
  finally {
    if(fd!==undefined)try{io.closeSync(fd);}catch{}
    if(created)try{io.unlinkSync(temp);}catch{}
  }
}

async function validateAndReplaceLogin(platform,candidate,{
  signal,verifyAccess,encrypt,readExisting,commit,generation
}) {
  const reject=status=>({accepted:false,status,previousPreserved:true});
  const current=()=>!signal?.aborted && (!generation || generation());
  if(!current())return reject('aborted');
  const session=sessionSnapshot(platform,candidate);
  if(!session.content)return reject(session.status==='expired'?'expired':'unverified');
  let previous;
  try{previous=readExisting();}catch{return reject('credential-save-failed');}
  let evidence;
  try{evidence=await verifyAccess(platform,session.content,signal);}
  catch(error){return reject(signal?.aborted?'aborted':accessStatus(null,error));}
  if(!current())return reject('aborted');
  if(!hasVerifiedAccess(evidence) || evidence.status!=='authenticated-access'){
    const status=evidence?.status;
    return reject(!status || ['connected','authenticated-access'].includes(status)?'unverified':status);
  }
  if(!sessionSnapshot(platform,session.content).content)return reject('expired');
  try{
    if(readExisting()!==previous)return reject('aborted');
    const blob=encrypt(session.content);
    if(!current() || readExisting()!==previous)return reject('aborted');
    if(!sessionSnapshot(platform,session.content).content)return reject('expired');
    if(typeof blob!=='string' || !blob)throw Error('credential-save-failed');
    // Commit is a synchronous compare-and-swap, with no yield after the check.
    commit(blob,previous);
    return {accepted:true,status:'authenticated-access',previousPreserved:false};
  }catch(error){
    return reject(error.message==='no-encryption'?'no-encryption':'credential-save-failed');
  }
}

module.exports={withCredentialFile,createCredentialProvider,validateAndReplaceLogin,commitCredential};
