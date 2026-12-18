const path=require('node:path');
const {spawn}=require('node:child_process');

const failure=()=>Object.assign(Error('storage'),{code:'storage'});
const sidPattern=/^S-1-\d+(?:-\d+)+$/;
const helper=path.join(__dirname,'windows-acl.ps1').replace(/([\\/])app\.asar([\\/])/,'$1app.asar.unpacked$2');
function system32(root=process.env.SystemRoot){
  if(typeof root!=='string' || !/^[a-z]:\\[^\\/:*?"<>|]+(?:\\[^\\/:*?"<>|]+)*\\?$/i.test(root) ||
      root.split('\\').some(part=>part==='.' || part==='..'))throw failure();
  return path.win32.join(root,'System32');
}

function checkRules(result,directory,sid=result?.currentUserSid){
  if(!result || typeof sid!=='string' || !sidPattern.test(sid) || result.currentUserSid!==sid ||
    result.isDirectory!==directory || result.isReparsePoint!==false || result.hasDacl!==true ||
    !Array.isArray(result.aces) || result.aces.length===0 || result.aceCount!==result.aces.length ||
    !result.aces.every(rule=>rule?.sid===sid && rule.accessControlType==='Allow' &&
      typeof rule.isInherited==='boolean'))throw failure();
}

function assertPrivateWindowsDirectory(result){
  checkRules(result,true);
  const rule=result.aces[0];
  if(result.protected!==true || result.owner!==result.currentUserSid || result.aceCount!==1 ||
     rule.isInherited || rule.rights!=='FullControl' || rule.propagationFlags!=='None' ||
     !['ContainerInherit, ObjectInherit','ObjectInherit, ContainerInherit'].includes(rule.inheritanceFlags))
    throw failure();
}

function assertPrivateWindowsFile(result,sid){
  checkRules(result,false,sid);
}

// Do not expose account SIDs, paths, arbitrary strings or helper errors in CI.
function safeAclDiagnostic(result){
  const allowed=(value,values)=>values.includes(value)?value:'other';
  const wellKnown=/^S-1-(?:1-0|3-0|5-(?:18|19|20|32-54[45]))$/;
  return {protected:result?.protected===true,ownerMatchesCurrentUser:result?.ownerMatchesCurrentUser===true || Boolean(result?.currentUserSid &&
    result.owner===result.currentUserSid),aceCount:Number.isSafeInteger(result?.aceCount)?result.aceCount:null,
    aces:(Array.isArray(result?.aces)?result.aces:[]).slice(0,12).map(rule=>({
      sid:rule?.sid==='<CURRENT_USER_SID>' || rule?.sid===result.currentUserSid?'<CURRENT_USER_SID>':
        typeof rule?.sid==='string' && wellKnown.test(rule.sid)?rule.sid:'<OTHER_SID>',
      accessControlType:allowed(rule?.accessControlType,['Allow','Deny']),
      isInherited:rule?.isInherited===true,
      rights:allowed(rule?.rights,['FullControl','Modify','Read','Write','ReadAndExecute']),
      inheritanceFlags:allowed(rule?.inheritanceFlags,['None','ContainerInherit','ObjectInherit',
        'ContainerInherit, ObjectInherit','ObjectInherit, ContainerInherit']),
      propagationFlags:allowed(rule?.propagationFlags,['None','InheritOnly','NoPropagateInherit'])
    }))};
}

async function invoke(dir,mode,{systemRoot=process.env.SystemRoot,baseEnv=process.env,launch=spawn,timeout=10000}={}){
  try{
    const system=system32(systemRoot);
    const psDir=path.win32.join(system,'WindowsPowerShell','v1.0');
    const exe=path.win32.join(psDir,'powershell.exe');
    const args=['-NoProfile','-NonInteractive','-InputFormat','None','-OutputFormat','Text','-ExecutionPolicy','Bypass','-File',helper,mode];
    const env={
      SystemRoot:systemRoot,
      windir:systemRoot,
      SystemDrive:systemRoot.slice(0,2),
      PATH:system+';'+psDir,
      ComSpec:path.win32.join(system,'cmd.exe'),
      PATHEXT:'.COM;.EXE;.BAT;.CMD',
      SNS_ACL_DIR:dir
    };
    for(const key of ['TEMP','TMP','USERPROFILE','LOCALAPPDATA','APPDATA','ProgramData','ProgramFiles','CommonProgramFiles']){
      if(typeof baseEnv?.[key]==='string' && baseEnv[key])env[key]=baseEnv[key];
    }
    return await new Promise((resolve,reject)=>{
      const child=launch(exe,args,{shell:false,windowsHide:true,stdio:['ignore','pipe','ignore'],env});
      let bytes=0,failed=false;
      const chunks=[];
      const stop=()=>{failed=true;child.kill('SIGKILL');};
      const timer=setTimeout(stop,timeout);
      child.on('error',()=>{failed=true;});
      child.stdout.on('error',stop);
      child.stdout.on('data',chunk=>{
        if(failed)return;
        if((bytes+=chunk.length)>65536)return stop();
        chunks.push(chunk);
      });
      child.once('close',(code,signal)=>{
        clearTimeout(timer);
        if(failed || code!==0 || signal)return reject(failure());
        try{resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));}
        catch{reject(failure());}
      });
    });
  }catch{throw failure();}
}

async function inspectWindowsDirectory(dir,options={}){
  const mode=options.cleanup?'cleanup':options.files?'files':'inspect';
  const result=await invoke(dir,mode,options);
  if(result?.isDirectory!==true || result.isReparsePoint!==false)throw failure();
  return result;
}

async function createPrivateWindowsDirectory(dir,options={}){
  const result=await invoke(dir,'create',options);
  try{assertPrivateWindowsDirectory(result);}
  catch(error){options.diagnose?.(safeAclDiagnostic(result));throw error;}
  return result;
}

async function assertPlainWindowsFile(file,options={}){
  if((await invoke(file,'plain-file',options))?.plain!==true)throw failure();
}

module.exports={assertPlainWindowsFile,createPrivateWindowsDirectory,inspectWindowsDirectory,assertPrivateWindowsDirectory,
  assertPrivateWindowsFile,safeAclDiagnostic,system32};
