const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {execFileSync}=require('node:child_process');
const pkg=require('../package.json'),lock=require('../package-lock.json');
const {sha256}=require('../src/main/sns/galleryRoutes');
const {validateManifest,checkRoutes,verifyPeX64}=require('./check-gallery-routes');
const manifest=require('./windows-tools.json');
const plugin='tiktok-plugins/sns/yt_dlp_plugins/extractor/sns_tiktok.py';
const wheel='tools/macos/gallery_dl-1.32.21-py3-none-any.whl';
const wheelDigest='f3f3e62bf3863cae6e1635045748c50fc51d52c111ca64b068d618e9334e8811';
const licenses=['LICENSE-DENO.txt','LICENSE-YT-DLP.txt','LICENSE-FFMPEG.txt','LICENSE-GALLERY-DL.txt'];
const tools=['yt-dlp.exe','ffmpeg.exe','ffprobe.exe','deno.exe','gallery-dl.exe'];
const root=path.resolve(__dirname,'..');
const required=[pkg.main,'src/main/sns/preload.js','src/renderer/sns/index.html','src/renderer/sns/app.js',
  'src/renderer/sns/uiText.js','src/renderer/sns/styles.css'];
function exists(file,since=0){
  const stat=fs.lstatSync(file);
  assert.ok(stat.isFile() && stat.size>0 && stat.mtimeMs>=since,'Missing, stale or empty '+path.basename(file));
}
function sourceFiles(){
  return ['src/main/sns','src/renderer/sns'].flatMap(dir=>
    fs.readdirSync(path.join(root,dir),{recursive:true,withFileTypes:true})
      .filter(e=>e.isFile() && !e.name.endsWith('.test.js') && !e.name.startsWith('.'))
      .map(e=>path.relative(root,path.join(e.parentPath,e.name)).split(path.sep).join('/')));
}
async function sourceCheck(){
  assert.match(pkg.version,/^2\.\d+\.\d+$/);
  assert.equal(lock.version,pkg.version);
  assert.equal(lock.packages[''].version,pkg.version);
  assert.equal(pkg.name,'sns-downloader');
  assert.equal(pkg.build.appId,'com.nokilkh.snsdownloader');
  assert.equal(pkg.productName,'SNS Downloader');
  assert.equal(pkg.build.productName,pkg.productName);
  assert.equal(pkg.main,'src/main/sns/main.js');
  assert.deepEqual(pkg.build.files,['src/main/sns/**/*','src/renderer/sns/**/*','package.json','README.md','LICENSE','!**/*.test.js']);
  for(const entry of required)exists(path.join(root,entry));
  validateManifest(manifest);
  exists(path.resolve('resources',plugin));
  assert.equal(await sha256(path.resolve('resources',wheel)),wheelDigest);
  assert.deepEqual(pkg.build.extraResources,[{from:'resources/tiktok-plugins',to:'tiktok-plugins',filter:['**/*.py']}]);
  assert.deepEqual(pkg.build.mac.extraResources,[{from:'resources/tools/macos',to:'tools/macos',filter:[path.basename(wheel)]}]);
  assert.deepEqual(pkg.build.mac.target,['dmg','zip']);
  assert.deepEqual(pkg.build.win.target,[{target:'nsis',arch:['x64']},{target:'portable',arch:['x64']}]);
  assert.equal(pkg.build.win.extraResources.length,1);
  const [windows]=pkg.build.win.extraResources;
  assert.equal(windows.from,'resources/tools/windows');
  assert.equal(windows.to,'tools/windows');
  for(const name of [...tools,'LICENSE*'])assert.ok(windows.filter.includes(name),name);
}

function verifyAsar(file,{asar=require('@electron/asar'),since=0}={}){
  exists(file,since);
  const expected=new Set(sourceFiles());
  const list=asar.listPackage(file).map(name=>name.replace(/\\/g,'/'));
  for(const name of list){
    assert.ok(!/\/(?:\.private-v2|deployment|exported|\.backup-state|tests|docs)\/|deployment-access|session\.json|admin-password|\.test\.js$|\/(?:AGENTS|PROGRESS|REQUIREMENTS)\.md$/.test(name),name);
    assert.ok(/^\/(?:src|node_modules)(?:\/|$)|^\/(?:package.json|README.md|LICENSE)$/.test(name),name);
    assert.ok(!/^\/node_modules\/cheerio(?:\/|$)/.test(name),name);
    if(!name.startsWith('/src/'))continue;
    const key=name.slice(1);
    const node=asar.statFile(file,path.normalize(key),false);
    if(node.files){
      assert.ok([...expected].some(f=>f.startsWith(key+'/')),key);
      continue;
    }
    assert.ok(expected.has(key) && !node.link && !node.unpacked,key);
  }
  for(const entry of expected){
    assert.ok(list.includes('/'+entry),'Missing '+entry);
    assert.ok(asar.extractFile(file,path.normalize(entry)).equals(fs.readFileSync(path.join(root,entry))),'Source mismatch '+entry);
  }
  const packed=JSON.parse(asar.extractFile(file,'package.json'));
  for(const key of ['version','name','main'])assert.equal(packed[key],pkg[key]);
}

async function verifyResources(dir,windows,{data=manifest,toolRoot=path.resolve('resources/tools/windows')}={}){
  const bundled=path.join(dir,plugin);
  exists(bundled);
  assert.equal(await sha256(bundled),await sha256(path.resolve('resources',plugin)),'Plugin mismatch');
  if(!windows){
    exists(path.join(dir,wheel));
    assert.equal(await sha256(path.join(dir,wheel)),wheelDigest,'Wheel mismatch');
    return;
  }
  const bin=path.join(dir,'tools/windows');
  for(const name of [...tools,...licenses])exists(path.join(bin,name));
  const entry=validateManifest(data,{release:true});
  for(const name of [...tools,...licenses])
    assert.equal(await sha256(path.join(bin,name)),await sha256(path.join(toolRoot,name)),name);
  assert.equal(await sha256(path.join(bin,'LICENSE-GALLERY-DL.txt')),entry.licenseSha256);
  assert.equal(process.platform,'win32','Windows package checks require a Windows runner');
  const result=await checkRoutes(path.join(bin,entry.file),entry);
  console.log('Verified gallery-dl',result);
  for(const name of tools.filter(n=>n!==entry.file)){
    const args=name==='yt-dlp.exe'?['--ignore-config','--version']:[name.startsWith('ff')?'-version':'--version'];
    execFileSync(path.join(bin,name),args,{timeout:20000,windowsHide:true,stdio:'ignore'});
  }
}

const artifacts=windows=>(windows?['Windows-x64-Setup.exe','Windows-x64-Portable.exe']:
  ['macOS-x64.dmg','macOS-x64.zip','macOS-arm64.dmg','macOS-arm64.zip']).map(suffix=>'SNS-Downloader-'+pkg.version+'-'+suffix);
async function artifactDigests(dir,windows,since=0){
  const hashes={};
  for(const name of artifacts(windows)){
    const file=path.join(dir,name);
    exists(file,since);
    hashes[name]=await sha256(file);
  }
  return hashes;
}
const runId=()=>[process.env.GITHUB_RUN_ID||'local',process.env.GITHUB_RUN_ATTEMPT,process.env.GITHUB_SHA].join('/');
async function verifyPackages(windows,dist=path.resolve('dist')){
  if(windows)validateManifest(manifest,{release:true});
  const platform=windows?'windows':'mac';
  const stamp=path.join(dist,'.started-'+platform);
  const since=fs.statSync(stamp).mtimeMs;
  const marker=JSON.parse(fs.readFileSync(stamp));
  assert.equal(marker.run,runId());
  assert.equal(marker.version,pkg.version);
  const dirs=windows?['win-unpacked/resources']:['mac/SNS Downloader.app/Contents/Resources','mac-arm64/SNS Downloader.app/Contents/Resources'];
  for(const folder of dirs){
    const resources=path.join(dist,folder);
    const file=path.join(resources,'app.asar');
    verifyAsar(file,{since});
    console.log(folder,'ASAR SHA-256',await sha256(file));
    await verifyResources(resources,windows);
    const executable=windows?path.resolve(resources,'../SNS Downloader.exe'):path.resolve(resources,'../MacOS/SNS Downloader');
    exists(executable);
    if(windows)await verifyPeX64(executable);
    else{
      const arch=folder.startsWith('mac-arm64')?'arm64':'x86_64';
      execFileSync('lipo',['-verify_arch',arch,executable]);
    }
  }
  const hashes=await artifactDigests(dist,windows,since);
  fs.writeFileSync(path.join(dist,platform+'-sha256.json'),JSON.stringify(hashes));
}
async function main(){
  await sourceCheck();
  const windows=process.argv.includes('--windows')||process.platform==='win32' && !process.argv.includes('--mac');
  if(process.argv.includes('--begin')){
    if(windows)validateManifest(manifest,{release:true});
    fs.mkdirSync('dist',{recursive:true});
    fs.writeFileSync('dist/.started-'+(windows?'windows':'mac'),JSON.stringify({run:runId(),version:pkg.version}));
  }
  if(process.argv.includes('--packages'))await verifyPackages(windows);
  if(process.argv.includes('--artifacts')){
    validateManifest(manifest,{release:true});
    assert.equal(process.env.GITHUB_REF_NAME,'v'+pkg.version);
    for(const win of [true,false]){
      const expected=JSON.parse(fs.readFileSync('release-files/'+(win?'windows':'mac')+'-sha256.json'));
      assert.deepEqual(await artifactDigests('release-files',win),expected);
    }
    const allowed=new Set([...artifacts(false),...artifacts(true),'windows-sha256.json','mac-sha256.json']);
    for(const file of fs.readdirSync('release-files'))assert.ok(allowed.has(file));
  }
  console.log('Source checks passed. Windows gallery-dl status:',manifest.galleryDl.verification);
}
module.exports={sourceCheck,verifyAsar,verifyResources,verifyPackages,artifactDigests,sourceFiles,tools,licenses,plugin,wheel};
if(require.main===module)main().catch(error=>{console.error(error.message);process.exitCode=1;});
