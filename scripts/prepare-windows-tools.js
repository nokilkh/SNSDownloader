const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const {pipeline} = require('node:stream/promises');
const {Readable,Transform} = require('node:stream');
const {verifyBinary,checkRoutes} = require('./check-gallery-routes');
const {sha256} = require('../src/main/sns/galleryRoutes');
const {validateToolsManifest,validateReleaseEligibility,tools,licenses,hashFile,wheel,wheelDigest} = require('./tool-manifest');
const {extractVerifiedZip} = require('./safe-zip');
const manifest = require('./windows-tools.json');
const {runChecked} = require('./run-checked');
const {safeErrorCode} = require('../src/main/sns/diagnostics');
const {createPrivateWindowsDirectory,assertPlainWindowsFile} = require('../src/main/sns/windowsAcl');
const root = path.resolve(__dirname,'..');
const MiB = 1024*1024;

function checkLocation(location,origin){
  try{return require('../src/main/sns/networkPolicy').checkURL(location,'tool-download',{origin});}
  catch{throw Error('Disallowed asset origin');}
}

async function download(url,destination,{fetcher=require('../src/main/sns/safeRequest').safeRequest,
  limit=256*MiB,expected,expectedBytes,policy,signal,timeout=120000}={}){
  if(policy){
    assert.equal(url,policy.url);
    expected=policy.sha256;
    expectedBytes=policy.bytes;
  }
  const host=new URL(url).hostname;
  const deadline=AbortSignal.timeout(timeout);
  signal=signal?AbortSignal.any([signal,deadline]):deadline;
  if(!['github.com','raw.githubusercontent.com','codeberg.org'].includes(host))throw Error('Disallowed asset origin');
  if(expectedBytes)limit=Math.min(limit,expectedBytes);
  for(let i=0;i<=5;i++){
    signal.throwIfAborted();
    const checked=checkLocation(url,host);
    const response=await fetcher(checked,{purpose:'tool-download',origin:host,maxBytes:limit,redirect:'manual',
      signal,headers:{'Accept-Encoding':'identity'}});
    if([301,302,303,307,308].includes(response.status)){
      await response.body?.cancel();
      const target=response.headers.get('location');
      if(!target)throw Error('Invalid redirect');
      url=new URL(target,checked).href;
      continue;
    }
    const length=response.headers.get('content-length');
    if((response.headers.get('content-encoding')||'identity')!=='identity' || response.status!==200 || !response.body ||
       (length!==null && (!/^\d+$/.test(length) || Number(length)>limit))){
      await response.body?.cancel();
      throw Error('Asset unavailable or too large');
    }
    const hash=crypto.createHash('sha256');
    let bytes=0,created=false;
    const bounded=new Transform({transform(chunk,_,done){
      bytes+=chunk.length;
      if(bytes>limit)return done(Error('Asset too large'));
      hash.update(chunk);
      done(null,chunk);
    }});
    const output=fs.createWriteStream(destination,{flags:'wx',mode:0o600}).once('open',()=>{created=true;});
    try{
      await pipeline(Readable.fromWeb(response.body),bounded,output,{signal});
      if(!bytes || (length!==null && bytes!==Number(length)) || (expectedBytes && bytes!==expectedBytes))
        throw Error('Truncated asset');
      const digest=hash.digest('hex');
      if(expected && digest!==expected)throw Error('Asset checksum mismatch');
      return digest;
    }catch(error){
      if(created)await fsp.unlink(destination);
      throw error;
    }
  }
  throw Error('Too many redirects');
}

async function galleryLicense(){
  const file=path.join(root,'resources',wheel);
  assert.ok((await fsp.lstat(file)).isFile());
  assert.equal(await sha256(file),wheelDigest);
  return runChecked(require('7zip-bin').path7za,['e','-so',file,
    'gallery_dl-1.32.21.dist-info/licenses/LICENSE'],{timeout:10000});
}

async function plainFile(file,limit,bytes) {
  const stat=await fsp.lstat(file);
  assert.ok(stat.isFile() && stat.nlink===1 && stat.size>0 && stat.size<=limit &&
    (!bytes || stat.size===bytes),'Invalid asset size or type');
  if(process.platform==='win32')await assertPlainWindowsFile(file);
}
async function asset(entry,directory,{cache,fetcher,signal},limit=256*MiB){
  const target=path.join(directory,entry.file);
  const cached=cache && path.join(cache,entry.file);
  if(cached && await optionalStat(cached)){
    await plainFile(cached,limit,entry.bytes);
    assert.equal(await sha256(cached),entry.sha256,'Cached asset checksum mismatch');
    await fsp.copyFile(cached,target,fs.constants.COPYFILE_EXCL);
    assert.equal(await sha256(target),entry.sha256,'Asset changed');
  }else{
    await download(entry.url,target,{fetcher,signal,limit,policy:entry});
  }
  return target;
}
async function optionalStat(file) {
  try{return await fsp.lstat(file);}
  catch(error){if(error.code!=='ENOENT')throw error;}
}

const versionArgs={
  'yt-dlp.exe':[...require('../src/main/sns/toolPolicy').ytFlags,'--version'],
  'deno.exe':['--version'],'ffmpeg.exe':['-version'],'ffprobe.exe':['-version']
};
function checkVersion(name,stdout,data){
  const line=String(stdout).trim().split(/\r?\n/)[0];
  if(name==='yt-dlp.exe')return assert.equal(line,data.ytDlp.version,'Unexpected yt-dlp version');
  if(name==='deno.exe')return assert.equal(/^deno (\S+)(?: |$)/.exec(line)?.[1],data.deno.version.slice(1),'Unexpected Deno version');
  const match=/^(ffmpeg|ffprobe) version (\S+)/.exec(line);
  const revision=data.ffmpeg.file.slice('ffmpeg-'.length).split('-win64-')[0];
  assert.ok(match && match[1]+'.exe'===name && (match[2]===revision || match[2].startsWith(revision+'-')),
    'Unexpected FFmpeg revision');
}

function nativeRunner(file,args){
  return {stdout:runChecked(file,args,{timeout:20000}).toString('utf8')};
}
async function verifyToolSet(dir,data,hashes,runner=nativeRunner) {
  assert.deepEqual((await fsp.readdir(dir)).sort(),[...tools,...licenses].sort(),'Unexpected Windows files');
  const evidence={};
  for(const name of tools){
    const entry=name===data.galleryDl.file?data.galleryDl:name===data.ytDlp.file?data.ytDlp:{sha256:hashes[name]};
    await verifyBinary(path.join(dir,name),entry,{limit:name===data.galleryDl.file?64*MiB:512*MiB});
    assert.equal(hashes[name],entry.sha256);
  }
  const markers={'LICENSE-DENO.txt':/Permission is hereby granted/i,
    'LICENSE-YT-DLP.txt':/public domain|unlicense/i,'LICENSE-FFMPEG.txt':/GNU GENERAL PUBLIC LICENSE/};
  for(const name of licenses){
    const file=path.join(dir,name);
    await plainFile(file,2*MiB);
    assert.equal(await sha256(file),hashes[name],'License checksum mismatch');
    if(markers[name])assert.match(await fsp.readFile(file,'utf8'),markers[name],'Invalid license');
    else assert.equal(hashes[name],data.galleryDl.licenseSha256,'License checksum mismatch');
  }
  // The whole set must pass static checks before even the first candidate runs.
  const checkedRun=async(file,args)=>{
    const digest=hashes[path.basename(file)];
    assert.equal(await sha256(file),digest,'Executable changed before probe');
    const result=await runner(file,args);
    assert.equal(await sha256(file),digest,'Executable changed during probe');
    return result;
  };
  evidence.galleryDl=await checkRoutes(path.join(dir,data.galleryDl.file),data.galleryDl,checkedRun);
  for(const [name,args] of Object.entries(versionArgs)){
    const {stdout}=await checkedRun(path.join(dir,name),args);
    checkVersion(name,stdout,data);
  }
  assert.deepEqual((await fsp.readdir(dir)).sort(),[...tools,...licenses].sort());
  for(const name of [...tools,...licenses]){
    const file=path.join(dir,name);
    await plainFile(file,tools.includes(name)?512*MiB:2*MiB);
    assert.equal(await sha256(file),hashes[name],'File changed during probe');
  }
  return {...evidence,hashes};
}

async function stageTools(stage,data,options={}) {
  const {fetcher,signal,license=galleryLicense,runner,reviewed}=options;
  const dir=path.join(stage,'tools');
  await fsp.mkdir(dir,{mode:0o700});
  const hashes={};
  for(const entry of [data.galleryDl,data.ytDlp]){
    await asset(entry,dir,options,64*MiB);
    hashes[entry.file]=entry.sha256;
  }
  function member(name,names=[name]){
    return {names,path:reviewed?.members[name],sha256:reviewed?.hashes[name],
      limit:name.endsWith('.txt')?2*MiB:512*MiB};
  }
  for(const [entry,outputs] of [
    [data.deno,{'deno.exe':member('deno.exe')}],
    [data.ffmpeg,{'ffmpeg.exe':member('ffmpeg.exe'),'ffprobe.exe':member('ffprobe.exe'),
      'LICENSE-FFMPEG.txt':member('LICENSE-FFMPEG.txt',['LICENSE.txt','COPYING.GPLv3','LICENSE'])}]
  ]){
    const file=await asset(entry,stage,{fetcher,signal});
    Object.assign(hashes,await extractVerifiedZip(file,dir,{outputs,signal}));
  }
  const gallery='LICENSE-GALLERY-DL.txt';
  await fsp.writeFile(path.join(dir,gallery),await license(),{flag:'wx',mode:0o600});
  hashes[gallery]=data.galleryDl.licenseSha256;
  for(const [name,source] of [
    ['LICENSE-DENO.txt','denoland/deno/'+data.deno.version+'/LICENSE.md'],
    ['LICENSE-YT-DLP.txt','yt-dlp/yt-dlp/'+data.ytDlp.version+'/LICENSE']
  ]){
    hashes[name]=await download('https://raw.githubusercontent.com/'+source,path.join(dir,name),
      {fetcher,signal,limit:2*MiB,expected:reviewed?.hashes[name]});
  }
  if(reviewed)assert.deepEqual(hashes,reviewed.hashes);
  return verifyToolSet(dir,data,hashes,runner);
}

// Move complete sets only. On a rollback failure keep the recovery files in staging.
async function installSet(stage,directory,index,hashes){
  const table=path.join(stage,'hashes.json');
  await fsp.writeFile(table,JSON.stringify(Object.fromEntries(tools.map(name=>[name,hashes[name]])))+'\n',
    {flag:'wx',mode:0o600});
  const undo=[];
  const move=async(from,to)=>{
    await fsp.rename(from,to);
    undo.push(()=>fsp.rename(to,from));
  };
  try{
    const old=await optionalStat(directory);
    if(old){
      assert.ok(old.isDirectory());
      assert.deepEqual((await fsp.readdir(directory)).sort(),[...tools,...licenses].sort());
      await move(directory,path.join(stage,'previous'));
    }
    const previous=await optionalStat(index);
    if(previous){
      assert.ok(previous.isFile());
      await move(index,path.join(stage,'previous.json'));
    }
    await move(path.join(stage,'tools'),directory);
    await move(table,index);
  }catch(error){
    try{for(const restore of undo.reverse())await restore();}
    catch{throw Object.assign(Error('Windows tool rollback failed'),{preserveStage:true});}
    throw error;
  }
}

async function prepareWindowsTools({verifyOnly=false,platform=process.platform,temporaryRoot=os.tmpdir(),
  project=root,data=manifest,stageCandidate=stageTools,...options}={}){
  validateToolsManifest(data);
  const reviewed=verifyOnly?undefined:validateReleaseEligibility(data);
  assert.equal(platform,'win32','Windows media tools require Windows');
  const directory=path.join(project,'resources/tools/windows');
  const parent=verifyOnly?temporaryRoot:path.dirname(directory);
  const stage=path.join(parent,'sns-tools-'+crypto.randomUUID());
  if(process.platform==='win32')await createPrivateWindowsDirectory(stage);
  else await fsp.mkdir(stage,{mode:0o700});
  let cleanup=true;
  try{
    const result=await stageCandidate(stage,data,{...options,reviewed,cache:verifyOnly?undefined:directory});
    if(!verifyOnly)await installSet(stage,directory,path.join(project,hashFile),result.hashes);
    return result;
  }catch(error){
    if(!verifyOnly && error.preserveStage)cleanup=false;
    throw error;
  }finally{
    if(cleanup)await fsp.rm(stage,{recursive:true,force:true,maxRetries:3});
  }
}

module.exports={download,stageTools,prepareWindowsTools,verifyToolSet,checkVersion,galleryLicense};
if(require.main===module)prepareWindowsTools({verifyOnly:process.argv.includes('--verify-only')}).then(result=>{
  console.log('Windows tool probes passed',result.galleryDl.profile,'Redistribution review is separate.');
}).catch(error=>{
  console.error('Windows tools',safeErrorCode(error));
  process.exitCode=1;
});
