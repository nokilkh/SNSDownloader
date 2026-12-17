const fs=require('node:fs/promises');
const path=require('node:path');
const {randomUUID}=require('node:crypto');
const execFile=require('node:util').promisify(require('node:child_process').execFile);

// Windows ignores POSIX mode bits. Restrict a fresh, empty work directory
// before creating either file and have its children inherit only this SID.
async function restrictWindowsDirectory(dir){
  const system=path.join(process.env.SystemRoot,'System32');
  const options={windowsHide:true,timeout:5000};
  try{
    const {stdout}=await execFile(path.join(system,'whoami.exe'),['/user','/fo','csv','/nh'],options);
    const sid=stdout.match(/"(S-1-\d+(?:-\d+)+)"\s*$/)?.[1];
    if(!sid)throw Error();
    await execFile(path.join(system,'icacls.exe'),[dir,'/inheritance:r','/grant:r','*'+sid+':(OI)(CI)F','/Q'],options);
  }catch{throw Error('storage');}
}

const lifetime=24*3600000;
const markerName='owner.json',fileName='session.txt';
const owned=stat=>process.platform==='win32' || (stat.uid===process.getuid() && !(stat.mode & 0o077));
const absent=error=>{if(error.code!=='ENOENT')throw error;return null;};
const identity=stat=>[stat.dev,stat.ino,stat.birthtimeMs].join(':');
function alive(pid){
  try{process.kill(pid,0);return true;}catch(error){return error.code!=='ESRCH';}
}

function createAuthTemp(namespace){
  const active=new Map(),tasks=new Set();
  async function base(create){
    if(create)await fs.mkdir(namespace,{mode:0o700}).catch(error=>{if(error.code!=='EEXIST')throw error;});
    const stat=await fs.lstat(namespace);
    if(!owned(stat) || !stat.isDirectory())throw Error('storage');
    return fs.realpath(namespace);
  }
  async function remove(dir,expected,expired=false){
    const stat=await fs.lstat(dir);
    if(!owned(stat) || !stat.isDirectory() || await fs.realpath(dir)!==dir || identity(stat)!==expected)return false;
    const names=await fs.readdir(dir);
    for(const name of names){
      if(name!==fileName && name!==markerName)return false;
      const entry=await fs.lstat(path.join(dir,name));
      if(!entry.isFile() || entry.nlink!==1 || !owned(entry) || (name===markerName && entry.size>1024))return false;
    }
    if(expired){
      if(active.has(dir) || !names.includes(markerName))return false;
      const owner=JSON.parse(await fs.readFile(path.join(dir,markerName),'utf8'));
      if(owner.app!=='sns-downloader-v1' || owner.id!==path.basename(dir) || owner.directory!==expected ||
        !Number.isSafeInteger(owner.createdAt) || owner.createdAt<=0 || Date.now()-owner.createdAt<lifetime ||
        !Number.isSafeInteger(owner.pid) || owner.pid<=0 || alive(owner.pid))return false;
    }
    for(const name of [fileName,markerName]){
      if(!names.includes(name))continue;
      if(identity(await fs.lstat(dir))!==expected || await fs.realpath(dir)!==dir)return false;
      await fs.unlink(path.join(dir,name)).catch(absent);
    }
    if(identity(await fs.lstat(dir))!==expected)return false;
    await fs.rmdir(dir);
    active.delete(dir);
    return true;
  }
  async function cleanupExpired(){
    const root=await base(false).catch(absent);
    if(!root)return;
    for(const name of await fs.readdir(root)){
      if(!/^work-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(name))continue;
      const dir=path.join(root,name);
      try{await remove(dir,identity(await fs.lstat(dir)),true);}catch{/* Unknown or inaccessible. */}
    }
  }
  async function withLazyJar(getContent,fn){
    let dir,init;
    const getFile=()=>init ||= (async()=>{
      const content=getContent();
      if(!content)return null;
      const id='work-'+randomUUID();
      const work=path.join(await base(true),id);
      await fs.mkdir(work,{mode:0o700});
      const stat=await fs.lstat(work);
      if(!stat.isDirectory() || !owned(stat) || await fs.realpath(work)!==work)throw Error('storage');
      dir=work;
      const directory=identity(stat);
      active.set(dir,directory);
      if(process.platform==='win32')await restrictWindowsDirectory(dir);
      const owner={app:'sns-downloader-v1',id,directory,pid:process.pid,createdAt:Date.now()};
      const opts={mode:0o600,flag:'wx'};
      await fs.writeFile(path.join(dir,markerName),JSON.stringify(owner),opts);
      const file=path.join(dir,fileName);
      await fs.writeFile(file,content,opts);
      return file;
    })();
    const task=Promise.resolve().then(()=>fn(getFile)).finally(async()=>{
      if(init)await init.catch(()=>{});
      if(dir && !await remove(dir,active.get(dir)).catch(()=>false))throw Object.assign(Error('storage'),{code:'storage'});
    });
    tasks.add(task);
    try{return await task;}finally{tasks.delete(task);}
  }
  const withJar=(content,fn)=>withLazyJar(()=>content,async get=>fn(await get()));
  async function drain(){
    while(tasks.size)await Promise.allSettled([...tasks]);
    for(const [dir,expected] of active)await remove(dir,expected).catch(()=>{});
  }
  return {withJar,withLazyJar,cleanupExpired,drain};
}

module.exports={createAuthTemp};
