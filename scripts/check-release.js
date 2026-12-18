const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {runChecked}=require('./run-checked');
const {safeErrorCode}=require('../src/main/sns/diagnostics');
const pkg=require('../package.json'),lock=require('../package-lock.json');
const {sha256}=require('../src/main/sns/galleryRoutes');
const {verifyPeX64}=require('./check-gallery-routes');
const {tools,licenses,wheel,wheelDigest,hashFile,validateToolsManifest,validateReleaseEligibility}=require('./tool-manifest');
const manifest=require('./windows-tools.json');
const plugin='tiktok-plugins/sns/yt_dlp_plugins/extractor/sns_tiktok.py';
const root=path.resolve(__dirname,'..');
const aclHelper='src/main/sns/windows-acl.ps1';
const packagedSourceFiles=Object.freeze([
  ...['archive.js','archiveMarkdown.js','authTemp.js','backupResult.js','concurrency.js','contentMerge.js',
    'coverage.js','credentials.js','diagnostics.js','exportArchive.js','galleryRoutes.js','instagramWeb.js',
    'library.js','login.js','main.js','mediaDownload.js','mediaProbe.js','mediaQuality.js','networkPolicy.js',
    'operations.js','postLink.js','preload.js','recordSchema.js','records.js','remoteWindow.js','retry.js',
    'safeFile.js','safeRequest.js','sources.js','tiktokWeb.js','toolPolicy.js','windows-acl.ps1','windowsAcl.js',
    'workBudget.js','xHistory.js'].map(name=>'src/main/sns/'+name),
  ...['app.js','index.html','styles.css','uiText.js'].map(name=>'src/renderer/sns/'+name),
  'package.json','README.md','LICENSE'
]);
const runtimeFiles=['node_modules/electron-store/package.json','node_modules/electron-store/index.js'];
function sourceFiles(windows=false){
  return windows?[...packagedSourceFiles,hashFile]:[...packagedSourceFiles];
}
function exists(file,since=0){
  const stat=fs.lstatSync(file);
  assert.ok(stat.isFile() && stat.size>0 && stat.mtimeMs>=since,'Missing, stale or empty '+path.basename(file));
}
// Inspect every path component without following directory links.
function exactTree(dir,expected,{ignoreBytecode=false}={}){
  assert.ok(fs.lstatSync(dir).isDirectory(),'Unexpected directory link');
  const children=new Map();
  for(const name of expected){
    const [head,...rest]=name.split('/');
    if(!children.has(head))children.set(head,[]);
    if(rest.length)children.get(head).push(rest.join('/'));
  }
  const actual=fs.readdirSync(dir);
  for(const name of actual){
    if(ignoreBytecode && name==='__pycache__' && fs.lstatSync(path.join(dir,name)).isDirectory())continue;
    assert.ok(children.has(name),'Unexpected file '+name);
  }
  for(const [name,nested] of children){
    const file=path.join(dir,name);
    if(nested.length)exactTree(file,nested,{ignoreBytecode});
    else exists(file);
    assert.ok(actual.includes(name),'Incorrect case '+name);
  }
}
function checkHashTable(bytes,reviewed){
  const expected=Object.fromEntries(tools.map(name=>[name,reviewed.hashes[name]]));
  assert.deepEqual(JSON.parse(bytes),expected,'Windows runtime digest mismatch');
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
  assert.deepEqual(pkg.build.files,packagedSourceFiles);
  assert.deepEqual(pkg.build.win.files,[hashFile]);
  assert.equal(pkg.build.mac.files,undefined);
  assert.deepEqual(pkg.build.asarUnpack,[aclHelper]);
  validateToolsManifest(manifest);
  const generated=fs.existsSync(path.join(root,hashFile));
  const files=sourceFiles(generated);
  for(const entry of files)exists(path.join(root,entry));
  for(const dir of ['src/main/sns','src/renderer/sns']){
    exactTree(path.join(root,dir),files.filter(f=>f.startsWith(dir+'/')).map(f=>path.basename(f)));
  }
  if(generated)checkHashTable(fs.readFileSync(path.join(root,hashFile)),validateReleaseEligibility(manifest));
  const resources=path.join(root,'resources');
  exactTree(path.join(resources,'tiktok-plugins'),[plugin.slice('tiktok-plugins/'.length)],{ignoreBytecode:true});
  exactTree(path.join(resources,'tools/macos'),[path.basename(wheel)]);
  assert.equal(await sha256(path.join(resources,wheel)),wheelDigest);
  assert.deepEqual(pkg.build.extraResources,[{from:'resources/tiktok-plugins',to:'tiktok-plugins',filter:[plugin.slice('tiktok-plugins/'.length)]}]);
  assert.deepEqual(pkg.build.mac.extraResources,[{from:'resources/tools/macos',to:'tools/macos',filter:[path.basename(wheel)]}]);
  assert.deepEqual(pkg.build.mac.target,['dmg','zip']);
  assert.deepEqual(pkg.build.win.target,[{target:'nsis',arch:['x64']},{target:'portable',arch:['x64']}]);
  assert.deepEqual(pkg.build.win.extraResources,[{from:'resources/tools/windows',to:'tools/windows',filter:[...tools,...licenses]}]);
}

function verifyAsar(file,{asar=require('@electron/asar'),since=0,windows=false}={}){
  exists(file,since);
  const expected=new Set(sourceFiles(windows));
  const seen=new Set(),files=new Set();
  for(const name of asar.listPackage(file)){
    const key=name.replace(/\\/g,'/').replace(/^\//,'');
    const normalized=key.normalize('NFKC').toLowerCase();
    assert.ok(!seen.has(normalized),'Duplicate ASAR entry');
    seen.add(normalized);
    assert.ok(key.split('/').every(part=>part && part!=='.' && part!=='..' && !part.includes(':')),'Invalid ASAR path');
    const node=asar.statFile(file,path.normalize(key),false);
    assert.ok(!node.link,'ASAR link');
    const dependency=key==='node_modules' || key.startsWith('node_modules/');
    if(node.files){
      assert.ok(dependency || [...expected].some(f=>f.startsWith(key+'/')),'Unexpected ASAR directory '+key);
      continue;
    }
    assert.equal(Boolean(node.unpacked),key===aclHelper,'Unexpected unpack state '+key);
    if(dependency){
      const parts=key.split('/');
      const packageRoot=parts.slice(0,parts.lastIndexOf('node_modules')+2).join('/');
      const locked=lock.packages[packageRoot];
      assert.ok(locked && !locked.dev && !/\/(?:\.env[^/]*|.*\.(?:exe|log|test\.js))$/i.test(key),'Unapproved dependency '+key);
      assert.ok(fs.lstatSync(path.join(root,key)).isFile(),'Unexpected dependency file');
    }else{
      assert.ok(expected.has(key),'Unexpected ASAR file '+key);
    }
    files.add(key);
  }
  exactTree(file+'.unpacked',[aclHelper]);
  for(const entry of [...expected,...runtimeFiles]){
    assert.ok(files.has(entry),'Missing '+entry);
    if(entry==='package.json')continue;
    const bytes=asar.extractFile(file,path.normalize(entry));
    if(entry===hashFile)checkHashTable(bytes,validateReleaseEligibility(manifest));
    if(entry===runtimeFiles[0]){
      assert.equal(JSON.parse(bytes).version,lock.packages['node_modules/electron-store'].version);
    }else{
      assert.ok(bytes.equals(fs.readFileSync(path.join(root,entry))),'Source mismatch '+entry);
    }
  }
  const packed=JSON.parse(asar.extractFile(file,'package.json'));
  for(const key of ['version','name','main'])assert.equal(packed[key],pkg[key]);
  assert.deepEqual(packed.dependencies,pkg.dependencies);
}

async function verifyResources(dir,windows,{data=manifest,toolRoot=path.resolve('resources/tools/windows')}={}){
  assert.ok(fs.lstatSync(dir).isDirectory(),'Unexpected resource link');
  exactTree(path.join(dir,'tiktok-plugins'),[plugin.slice('tiktok-plugins/'.length)]);
  assert.equal(await sha256(path.join(dir,plugin)),await sha256(path.join(root,'resources',plugin)),'Plugin mismatch');
  // Electron supplies the icon and empty locale folders on macOS. NSIS can bundle its elevation helper.
  for(const name of fs.readdirSync(dir)){
    if(name==='tools' || name==='tiktok-plugins')continue;
    const file=path.join(dir,name);
    if(name==='app.asar.unpacked')exactTree(file,[aclHelper]);
    else if(!windows && /^[a-z]{2,3}(?:_[A-Z0-9]{2,3})?\.lproj$/.test(name))exactTree(file,[]);
    else if(name==='app.asar' || name===(windows?'elevate.exe':'electron.icns'))exists(file);
    else assert.fail('Unexpected resource '+name);
  }
  if(!windows){
    exactTree(path.join(dir,'tools'),[wheel.slice('tools/'.length)]);
    assert.equal(await sha256(path.join(dir,wheel)),wheelDigest,'Wheel mismatch');
    return;
  }
  const bin=path.join(dir,'tools/windows');
  exactTree(path.join(dir,'tools'),[...tools,...licenses].map(name=>'windows/'+name));
  const reviewed=validateReleaseEligibility(data);
  exactTree(toolRoot,[...tools,...licenses]);
  for(const name of [...tools,...licenses]){
    assert.equal(await sha256(path.join(toolRoot,name)),reviewed.hashes[name],name);
    assert.equal(await sha256(path.join(bin,name)),reviewed.hashes[name],name);
  }
  assert.equal(process.platform,'win32','Windows package checks require a Windows runner');
  await require('./prepare-windows-tools').verifyToolSet(bin,data,reviewed.hashes);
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
  if(windows)validateReleaseEligibility(manifest);
  const platform=windows?'windows':'mac';
  const stamp=path.join(dist,'.started-'+platform);
  exists(stamp);
  const since=fs.lstatSync(stamp).mtimeMs;
  const marker=JSON.parse(fs.readFileSync(stamp));
  assert.equal(marker.run,runId());
  assert.equal(marker.version,pkg.version);
  const dirs=windows?['win-unpacked/resources']:['mac/SNS Downloader.app/Contents/Resources','mac-arm64/SNS Downloader.app/Contents/Resources'];
  for(const folder of dirs){
    const resources=path.join(dist,folder);
    const file=path.join(resources,'app.asar');
    verifyAsar(file,{since,windows});
    console.log(folder,'ASAR SHA-256',await sha256(file));
    await verifyResources(resources,windows);
    const executable=windows?path.resolve(resources,'../SNS Downloader.exe'):path.resolve(resources,'../MacOS/SNS Downloader');
    exists(executable);
    if(windows)await verifyPeX64(executable);
    else{
      const arch=folder.startsWith('mac-arm64')?'arm64':'x86_64';
      runChecked('lipo',['-verify_arch',arch,executable],{timeout:15000});
    }
  }
  const hashes=await artifactDigests(dist,windows,since);
  fs.writeFileSync(path.join(dist,platform+'-sha256.json'),JSON.stringify(hashes));
}
async function collectArtifacts(base){
  const checked=new Map();
  for(const windows of [false,true]){
    const dir=path.join(base,windows?'build-Windows':'build-macOS');
    const digestFile=(windows?'windows':'mac')+'-sha256.json';
    exactTree(dir,[...artifacts(windows),digestFile]);
    const index=path.join(dir,digestFile);
    assert.ok(fs.statSync(index).size<8192,'Invalid digest list');
    const expected=JSON.parse(fs.readFileSync(index));
    assert.deepEqual(await artifactDigests(dir,windows),expected,'Artifact digest mismatch');
    for(const [name,digest] of Object.entries(expected)){
      assert.ok(!checked.has(name),'Duplicate artifact');
      checked.set(name,{dir,digest});
    }
  }
  const output=path.join(base,'release-files');
  fs.mkdirSync(output,{mode:0o700});
  for(const [name,{dir,digest}] of checked){
    const target=path.join(output,name);
    fs.copyFileSync(path.join(dir,name),target,fs.constants.COPYFILE_EXCL);
    assert.equal(await sha256(target),digest,'Artifact changed while copying');
  }
  exactTree(output,[...artifacts(false),...artifacts(true)]);
}

async function main(){
  await sourceCheck();
  const windows=process.argv.includes('--windows')||process.platform==='win32' && !process.argv.includes('--mac');
  if(process.argv.includes('--begin')){
    if(windows)validateReleaseEligibility(manifest);
    fs.mkdirSync('dist',{recursive:true});
    fs.writeFileSync('dist/.started-'+(windows?'windows':'mac'),JSON.stringify({run:runId(),version:pkg.version}));
  }
  if(process.argv.includes('--packages'))await verifyPackages(windows);
  if(process.argv.includes('--artifacts')){
    validateReleaseEligibility(manifest);
    assert.equal(process.env.GITHUB_REF_NAME,'v'+pkg.version);
    await collectArtifacts(root);
  }
  console.log('Source checks passed. Windows gallery-dl status:',manifest.galleryDl.verification);
}
module.exports={sourceCheck,verifyAsar,verifyResources,verifyPackages,artifactDigests,sourceFiles,tools,licenses,plugin,wheel,
  packagedSourceFiles,artifacts,collectArtifacts,runId};
if(require.main===module)main().catch(error=>{console.error('Release check',safeErrorCode(error));process.exitCode=1;});
