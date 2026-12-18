const fs=require('node:fs');
const path=require('node:path');
const {randomUUID}=require('node:crypto');
const {sites}=require('./sources');
const {createAuthTemp}=require('./authTemp');
const {sessionSnapshot,hasVerifiedAccess,accessStatus}=require('./login');

async function withCredentialFile(content,fn,{signal,writable=false,registry,validate=()=>{}}={}) {
  signal?.throwIfAborted();
  if(!content)return fn(null);
  if(!registry){
    // Standalone use. The app always supplies its shutdown registry.
    const root=path.join(require('node:os').tmpdir(),'sns-credentials-'+randomUUID());
    const local=createAuthTemp(root);
    try{return await withCredentialFile(content,fn,{signal,writable,registry:local,validate});}
    finally{
      await local.drain();
      await fs.promises.rmdir(root).catch(error=>{if(error.code!=='ENOENT')throw Error('storage');});
    }
  }
  // Never share a file, even for a reader. A writer may replace its inode.
  return registry.withJar(content,file=>{
    signal?.throwIfAborted();
    validate();
    return fn(file);
  },{writable,validate});
}

function createCredentialProvider(getContent,{signal,registry,platform,isCurrent=()=>true,
  validateSession=sessionSnapshot,now=()=>Date.now()/1000}={}) {
  let snapshot;
  function validate(){
    signal?.throwIfAborted();
    if(!isCurrent())throw Object.assign(Error('aborted'),{code:'aborted',name:'AbortError'});
    snapshot ??= getContent() || '';
    if(!snapshot || !platform)return snapshot;
    const session=validateSession(platform,snapshot,now());
    if(!session?.content){
      const code=session?.status==='expired'?'expired':'unverified';
      throw Object.assign(Error(code),{code});
    }
    return session.content;
  }
  async function use(fn,writable) {
    const content=validate();
    return withCredentialFile(content,fn,{signal,writable,registry,validate:()=>{
      if(validate()!==content)throw Object.assign(Error('expired'),{code:'expired'});
    }});
  }
  return {platform,validate,withReadOnlyFile:fn=>use(fn,false),withWritableFile:fn=>use(fn,true)};
}

// Electron Store here uses default UTF-8 JSON and reads the file on every get.
// Keep this compare/write/rename synchronous relative to all other main-process
// settings writes. Never fall back to a truncating write, even for EXDEV.
function commitCredential(store,platform,blob,expected,io=fs) {
  if(!Object.hasOwn(sites,platform))throw Error('invalid-account');
  commitSettings(store,latest=>{
    if(latest.credentials?.[platform]!==expected)throw Error('stale');
    latest.credentials={...latest.credentials};
    if(blob===undefined)delete latest.credentials[platform];
    else latest.credentials[platform]=blob;
  },'credential-save-failed',io);
}

function writeOperationState(store,fields){
  commitSettings(store,latest=>Object.assign(latest,fields),'storage',fs);
}

function commitSettings(store,update,errorCode,io){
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
    if(!latest || typeof latest!=='object' || Array.isArray(latest))throw Error('storage');
    update(latest);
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
  } catch {throw Error(errorCode);}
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

module.exports={withCredentialFile,createCredentialProvider,validateAndReplaceLogin,commitCredential,writeOperationState};
