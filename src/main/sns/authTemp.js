const fs=require('node:fs/promises');
const path=require('node:path');
const {randomUUID}=require('node:crypto');
const {setTimeout:delay}=require('node:timers/promises');
const windowsAcl=require('./windowsAcl');

const lifetime=24*3600000;
const markerName='owner.json',fileName='session.txt';
const workName=/^work-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const storage=()=>Object.assign(Error('storage'),{code:'storage'});
const absent=error=>{if(error.code!=='ENOENT')throw error;return null;};
const identity=stat=>[stat.dev,stat.ino,stat.birthtimeMs].join(':');
const counts=()=>({removed:0,remaining:0,refused:0,failed:0});
function alive(pid){
  try{process.kill(pid,0);return true;}catch(error){return error.code!=='ESRCH';}
}

function createAuthTemp(namespace,{windows=process.platform==='win32',acl=windowsAcl,io=fs,legacyNamespace,diagnose}={}){
  const active=new Map(),tasks=new Set();
  let creating;
  function owned(stat,access,legacy=false,sid){
    if(!windows)return stat.uid===process.getuid() && (stat.mode&0o777)===(stat.isDirectory()?0o700:0o600);
    if(!access || access.isReparsePoint!==false || access.isDirectory!==stat.isDirectory())return false;
    // Older elevated installs can leave Administrators-owned entries. The
    // exception is for expired cleanup only, never for use or ACL repair.
    if(legacy)return typeof access.currentUserSid==='string' && (!sid || sid===access.currentUserSid) &&
      [access.currentUserSid,'S-1-5-32-544'].includes(access.owner);
    try{
      if(stat.isDirectory())acl.assertPrivateWindowsDirectory(access);
      else acl.assertPrivateWindowsFile(access,sid);
    }catch(error){
      diagnose?.(windowsAcl.safeAclDiagnostic(access));
      throw error;
    }
    return true;
  }

  async function same(dir,expected){
    const stat=await io.lstat(dir);
    return stat.isDirectory() && identity(stat)===expected && await io.realpath(dir)===dir;
  }
  async function createDirectory(dir){
    if(!windows)return io.mkdir(dir,{mode:0o700});
    return acl.createPrivateWindowsDirectory(dir,{diagnose});
  }
  async function base(root,create=false,legacy=false){
    let stat=await io.lstat(root).catch(absent),access;
    if(!stat){
      if(!create)return null;
      access=await createDirectory(root);
      stat=await io.lstat(root);
    }
    if(!stat.isDirectory())throw storage();
    const dir=await io.realpath(root);
    if(windows)access ||= await acl.inspectWindowsDirectory(root);
    if(!owned(stat,access,legacy) || !await same(dir,identity(stat)))throw storage();
    return {dir,id:identity(stat)};
  }
  function privateRoot(){
    return creating ||= base(namespace,true).finally(()=>{creating=undefined;});
  }
  async function expiredOwner(dir,expected,entry){
    const marker=path.join(dir,markerName);
    const fd=await io.open(marker,'r');
    try{
      const stat=await fd.stat();
      if(identity(stat)!==entry || stat.nlink!==1 || !stat.isFile() || stat.size>1024)return false;
      const buf=Buffer.alloc(1025);
      const {bytesRead}=await fd.read(buf);
      if(bytesRead!==stat.size)return false;
      let owner;
      try{owner=JSON.parse(buf.toString('utf8',0,bytesRead));}catch{return false;}
      return owner?.app==='sns-downloader-v1' && owner.id===path.basename(dir) && owner.directory===expected &&
        Number.isSafeInteger(owner.createdAt) && owner.createdAt>0 && Date.now()-owner.createdAt>lifetime &&
        Number.isSafeInteger(owner.pid) && owner.pid>0 && owner.pid<=2147483647 && !alive(owner.pid);
    }finally{await fd.close();}
  }
  async function remove(dir,expected,{expired=false,legacy=false}={}){
    const stat=await io.lstat(dir).catch(absent);
    if(!stat)return true;
    if(!await same(dir,expected) || (expired && active.has(dir)))return false;
    const names=await io.readdir(dir);
    if(names.some(name=>name!==fileName && name!==markerName) ||
       (expired && !names.includes(markerName)) || (legacy && !names.includes(fileName)))return false;
    const access=windows && await acl.inspectWindowsDirectory(dir,{cleanup:true});
    if(!owned(stat,access,legacy))return false;
    const entries=new Map();
    for(const name of names){
      const entry=await io.lstat(path.join(dir,name));
      if(!entry.isFile() || entry.nlink!==1 || !owned(entry,access?.files?.[name],legacy,access?.currentUserSid) ||
        (name===markerName && entry.size>1024))return false;
      entries.set(name,identity(entry));
    }
    if(expired && !await expiredOwner(dir,expected,entries.get(markerName)))return false;
    for(const name of [fileName,markerName]){
      if(!entries.has(name))continue;
      if(!await same(dir,expected))return false;
      const file=path.join(dir,name);
      const stat=await io.lstat(file);
      if(!stat.isFile() || stat.nlink!==1 || identity(stat)!==entries.get(name))return false;
      await io.unlink(file);
    }
    if(!await same(dir,expected))return false;
    await io.rmdir(dir);
    return true;
  }
  async function cleanup(dir,expected,options){
    for(let i=0;i<3;i++){
      try{
        if(!await remove(dir,expected,options))return 'refused';
        active.delete(dir);
        return 'removed';
      }catch(error){
        if(i===2 || !['EBUSY','EPERM','EACCES','ENOTEMPTY','EMFILE','EIO'].includes(error.code))return 'failed';
        await delay(25*(i+1));
      }
    }
  }
  function count(result,status){
    result[status]++;
    if(status!=='removed')result.remaining++;
  }
  async function cleanupExpired(){
    const result=counts();
    for(const root of new Set([namespace,...(windows && legacyNamespace?[legacyNamespace]:[])])){
      const legacy=root!==namespace;
      try{
        const baseDir=await base(root,false,legacy);
        if(!baseDir)continue;
        for(const name of await io.readdir(baseDir.dir)){
          if(!workName.test(name))continue;
          const dir=path.join(baseDir.dir,name);
          if(active.has(dir))continue;
          try{
            if(!await same(baseDir.dir,baseDir.id))throw storage();
            count(result,await cleanup(dir,identity(await io.lstat(dir)),{expired:true,legacy}));
          }catch{count(result,'failed');}
        }
      }catch{count(result,'failed');}
    }
    return result;
  }
  async function prepare(getContent,validate,register){
    const content=getContent();
    if(!content)return null;
    validate();
    const root=await privateRoot();
    const id='work-'+randomUUID();
    const dir=path.join(root.dir,id);
    const permissions=await createDirectory(dir);
    const stat=await io.lstat(dir);
    const directory=identity(stat);
    if(!await same(root.dir,root.id) || !await same(dir,directory) || !owned(stat,permissions) ||
       (await io.readdir(dir)).length)throw storage();
    register(dir,directory);
    const file=path.join(dir,fileName);
    const handles=new Map();
    try{
      for(const name of [markerName,fileName])handles.set(name,await io.open(path.join(dir,name),'wx',0o600));
      const access=windows && await acl.inspectWindowsDirectory(dir,{files:true});
      if(!owned(stat,access))throw storage();
      for(const [name,handle] of handles){
        const child=await handle.stat();
        const entry=await io.lstat(path.join(dir,name));
        if(!child.isFile() || !entry.isFile() || child.size!==0 || child.nlink!==1 ||
           identity(child)!==identity(entry) || !owned(child,access?.files?.[name],false,access?.currentUserSid))
          throw storage();
      }
      if(!await same(dir,directory) || !await same(root.dir,root.id))throw storage();
      const owner={app:'sns-downloader-v1',id,directory,pid:process.pid,createdAt:Date.now()};
      await handles.get(markerName).writeFile(JSON.stringify(owner));
      validate();
      await handles.get(fileName).writeFile(content);
    }finally{
      await Promise.all([...handles.values()].map(handle=>handle.close()));
    }
    return file;
  }
  async function withLazyJar(getContent,fn,{validate=()=>{}}={}){
    let dir,init;
    const getFile=()=>init ||= prepare(getContent,validate,(work,id)=>{
      dir=work;
      active.set(dir,id);
    }).catch(error=>{
      if(error.name==='AbortError' || ['expired','unverified','aborted'].includes(error.code))throw error;
      throw storage();
    });
    const task=Promise.resolve().then(()=>fn(getFile)).finally(async()=>{
      if(init)await init.catch(()=>{});
      if(dir && await cleanup(dir,active.get(dir))!=='removed')throw storage();
    });
    tasks.add(task);
    try{return await task;}finally{tasks.delete(task);}
  }
  const withJar=(content,fn,options)=>withLazyJar(()=>content,async get=>fn(await get()),options);
  async function drain(){
    while(tasks.size)await Promise.allSettled([...tasks]);
    const result=counts();
    for(const [dir,expected] of active)count(result,await cleanup(dir,expected));
    return result;
  }
  return {withJar,withLazyJar,cleanupExpired,drain};
}

module.exports={createAuthTemp};
