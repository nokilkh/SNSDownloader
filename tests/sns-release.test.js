const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const asar=require('@electron/asar');
const {sourceCheck,verifyAsar,verifyResources,sourceFiles,plugin,wheel,tools,licenses,artifactDigests}=require('../scripts/check-release');
const {validateManifest}=require('../scripts/check-gallery-routes');
const manifest=require('../scripts/windows-tools.json');
const {runSmoke}=require('../scripts/run-smoke');
const {artifacts,collectArtifacts,verifyPackages,runId}=require('../scripts/check-release');
const asarFiles=()=>[...sourceFiles(),'node_modules/electron-store/package.json','node_modules/electron-store/index.js'];
async function setup(t){
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'sns-release-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  return dir;
}
async function copy(dir,file,from='resources'){
  await fs.mkdir(path.dirname(path.join(dir,file)),{recursive:true});
  await fs.copyFile(path.join(from,file),path.join(dir,file));
}

test('source validation is separate from Windows release eligibility',async()=>{
  await sourceCheck();
  const candidate={...manifest,galleryDl:{...manifest.galleryDl,verification:'candidate'}};
  assert.throws(()=>validateManifest(candidate,{release:true}),/candidate/);
});
test('candidate blocks Windows build stamps, package checks and the release handoff at the CLI',async t=>{
  const cwd=await setup(t);
  const {spawnSync}=require('node:child_process');
  for(const mode of ['--begin','--packages','--artifacts']){
    const result=spawnSync(process.execPath,['--require',require.resolve('./fixtures/offline'),
      require.resolve('../scripts/check-release'),'--windows',mode],{cwd,encoding:'utf8',timeout:10000});
    assert.equal(result.status,1);
    assert.equal(result.stderr.trim(),'Release check candidate');
    assert.deepEqual(await fs.readdir(cwd),[]);
  }
});
test('missing and modified plugin or wheel fail integrity checks',async t=>{
  const dir=await setup(t);
  for(const file of [plugin,wheel]){
    await assert.rejects(verifyResources(dir,false),{code:'ENOENT'});
    await copy(dir,file);
    await fs.appendFile(path.join(dir,file),'x');
    await assert.rejects(verifyResources(dir,false),/mismatch/);
    await copy(dir,file);
  }
  await verifyResources(dir,false);
});
test('all Windows binaries and licenses must be present before any tool can launch',async t=>{
  const dir=await setup(t);
  await copy(dir,plugin);
  const toolsDir=path.join(dir,'tools/windows');
  await fs.mkdir(toolsDir,{recursive:true});
  for(const name of [...tools,...licenses]){
    await assert.rejects(verifyResources(dir,true),err=>err.code==='ENOENT' && path.basename(err.path)===name);
    await fs.writeFile(path.join(toolsDir,name),'fixture');
  }
  const data={...manifest,galleryDl:{...manifest.galleryDl,verification:'candidate'}};
  await assert.rejects(verifyResources(dir,true,{data}),/candidate/);
});
test('a synthetic ASAR must exist, be fresh and match all current source files',async t=>{
  const dir=await setup(t),input=path.join(dir,'input'),file=path.join(dir,'sample.asar');
  assert.throws(()=>verifyAsar(file),{code:'ENOENT'});
  for(const key of asarFiles())await copy(input,key,'.');
  await asar.createPackageWithOptions(input,file,{unpack:'**/windows-acl.ps1'});
  verifyAsar(file);
  assert.throws(()=>verifyAsar(file,{since:Date.now()+5000}),/stale/);
  await fs.appendFile(path.join(input,'src/renderer/sns/uiText.js'),'\\n');
  const changed=path.join(dir,'changed.asar');
  await asar.createPackageWithOptions(input,changed,{unpack:'**/windows-acl.ps1'});
  assert.throws(()=>verifyAsar(changed),/Source mismatch/);
  await fs.unlink(path.join(input,'src/main/sns/preload.js'));
  const missing=path.join(dir,'missing.asar');
  await asar.createPackageWithOptions(input,missing,{unpack:'**/windows-acl.ps1'});
  assert.throws(()=>verifyAsar(missing),/Missing/);
  await assert.rejects(artifactDigests(dir,true),{code:'ENOENT'});
});
for(const timeout of [false,true])test('desktop parent cleans fixture after '+(timeout?'timeout':'normal close'),async()=>{
  let dir;
  const task=runSmoke({exe:process.execPath,args:['-e',timeout?'setInterval(()=>{},500)':'process.exitCode=0'],
    timeout:timeout?100:10000,onFixture:root=>{dir=root;}});
  if(timeout)await assert.rejects(task,/timeout/);
  else await task;
  await assert.rejects(fs.stat(dir),{code:'ENOENT'});
});
const pins={
  'actions/checkout':'3d3c42e5aac5ba805825da76410c181273ba90b1',
  'actions/setup-node':'8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce',
  'actions/setup-python':'6d4fd22b20465ccc0f7354476588e8df7c9ca0e0',
  'actions/upload-artifact':'cf430e030ddbb5b0abf93d22962f4752f3646cd9',
  'actions/download-artifact':'9000827ccba6bdab643e8b6fd33ac0654aef8333',
  'softprops/action-gh-release':'76df9a0d4636bcedaa4271df5a97749b18adabf5'
};
const workflow=require('js-yaml').load(require('node:fs').readFileSync('.github/workflows/build.yml','utf8'));
const tag="startsWith(github.ref, 'refs/tags/v')";
const actions={
  source:['actions/checkout','actions/setup-node'],
  validate:['actions/checkout','actions/setup-node','actions/setup-python','actions/upload-artifact'],
  verify:['actions/checkout','actions/setup-node','actions/download-artifact','actions/download-artifact','actions/upload-artifact'],
  release:['actions/download-artifact','softprops/action-gh-release']
};
const step=(job,repo)=>job.steps.find(s=>s.uses?.startsWith(repo+'@'));
const command=(job,run)=>job.steps.find(s=>s.run===run);
function checkWorkflow({permissions,on,jobs}){
  assert.deepEqual(permissions,{contents:'read'});
  assert.deepEqual(on,{pull_request:null,push:{branches:['main'],tags:['v*']}});
  assert.deepEqual(Object.keys(jobs).sort(),Object.keys(actions).sort());
  const {source,validate,verify,release}=jobs;
  for(const [name,job] of Object.entries(jobs)){
    assert.equal(job.uses,undefined);
    assert.deepEqual(job.permissions ?? permissions,{contents:name==='release'?'write':'read'});
    assert.deepEqual(job.steps.filter(s=>s.uses).map(s=>s.uses),actions[name].map(repo=>repo+'@'+pins[repo]));
    for(const s of job.steps){
      assert.ok(!s['continue-on-error']);
      if(!s.uses)continue;
      assert.match(s.uses,/@[a-f0-9]{40}$/);
      const repo=s.uses.split('@')[0];
      if(repo==='actions/checkout')assert.deepEqual(s.with,{'persist-credentials':false});
      if(repo==='actions/setup-node')assert.deepEqual(s.with,{'node-version':'22',
        ...(name==='validate'?{cache:'npm'}:{'package-manager-cache':false})});
    }
  }
  assert.equal(source.needs,undefined);
  assert.equal(validate.needs,'source');
  assert.equal(verify.needs,'validate');
  assert.equal(release.needs,'verify');
  assert.equal(verify.if,tag);
  assert.equal(release.if,"github.event_name == 'push' && "+tag);
  assert.ok(command(source,'node scripts/check-release.js'));
  assert.ok(command(verify,'node scripts/check-release.js --artifacts'));
  const downloads=verify.steps.filter(s=>s.uses?.startsWith('actions/download-artifact@'));
  const checked=command(verify,'node scripts/check-release.js --artifacts');
  for(const [i,name] of ['build-macOS','build-Windows'].entries()){
    assert.deepEqual(downloads[i].with,{name,path:name,'skip-decompress':false,'digest-mismatch':'error'});
    assert.ok(verify.steps.indexOf(downloads[i])<verify.steps.indexOf(checked));
  }
  const verified=step(verify,'actions/upload-artifact');
  assert.ok(verify.steps.indexOf(checked)<verify.steps.indexOf(verified));
  assert.equal(verified.id,'verified');
  assert.deepEqual(verified.with,{name:'verified-installers',path:'release-files/*',archive:true,
    'include-hidden-files':false,overwrite:false,'if-no-files-found':'error','retention-days':1});
  assert.deepEqual(verify.outputs,{'artifact-id':'${{ steps.verified.outputs.artifact-id }}'});
  const id='${{ needs.verify.outputs.artifact-id }}';
  assert.equal(release.steps.length,3);
  const [guard,download]=release.steps;
  assert.equal(guard.shell,'bash');
  assert.equal(guard.if,undefined);
  assert.deepEqual(guard.env,{VERIFIED_ID:id});
  assert.equal(guard.run,'[[ "$VERIFIED_ID" =~ ^[1-9][0-9]*$ ]]');
  assert.deepEqual(download.with,{'artifact-ids':id,path:'release-files','merge-multiple':true,
    'skip-decompress':false,'digest-mismatch':'error'});
  assert.deepEqual(validate.strategy.matrix.os,['macos-latest','windows-latest']);
  assert.equal(validate['runs-on'],'${{ matrix.os }}');
  const python=step(validate,'actions/setup-python');
  assert.equal(python.id,'python');
  assert.equal(python.with['python-version'],'3.12');
  assert.equal(command(validate,'npm run test:plugin').env.SNS_TEST_PYTHON,'${{ steps.python.outputs.python-path }}');
  for(const run of ['npm ci','npm test','npm run test:plugin','npm run test:desktop','npm run check:release','npm run check:routes -- --system'])
    assert.ok(command(validate,run) && !command(validate,run).if);
  for(const [os,build] of [['Windows','win'],['macOS','mac']])
    assert.equal(command(validate,'npm run build:'+build).if,"runner.os == '"+os+"' && "+tag);
  assert.equal(command(validate,'npm run check:packages').if,tag);
  assert.equal(command(validate,'choco install ffmpeg -y --no-progress').if,"runner.os == 'Windows'");
  const brew=validate.steps.find(s=>s.run?.includes('brew install ffmpeg'));
  assert.equal(brew.if,"runner.os == 'macOS'");
  assert.equal(brew.env.HOMEBREW_NO_AUTO_UPDATE,'1');
  for(const tool of ['ffmpeg','ffprobe'])assert.ok(brew.run.includes(tool+' -version'));
  const upload=step(validate,'actions/upload-artifact');
  assert.equal(upload.if,tag);
  assert.equal(upload.with.name,'build-${{ runner.os }}');
  assert.equal(upload.with.archive,true);
  assert.equal(upload.with['if-no-files-found'],'error');
  assert.equal(upload.with['include-hidden-files'],false);
  assert.equal(upload.with.overwrite,false);
  assert.deepEqual(upload.with.path.trim().split('\n'),['dist/SNS-Downloader-*.dmg','dist/SNS-Downloader-*.zip',
    'dist/SNS-Downloader-*.exe','dist/*-sha256.json']);
  const publish=step(release,'softprops/action-gh-release');
  assert.equal(publish.with.fail_on_unmatched_files,true);
  assert.deepEqual(publish.with.files.trim().split('\n'),['release-files/*.dmg','release-files/*.zip','release-files/*.exe']);
}

test('six exact Action pins, read-only build, both platforms and verified tag-only release',()=>{
  checkWorkflow(workflow);
  const mutate=change=>{
    const bad=structuredClone(workflow);
    change(bad.jobs,bad);
    assert.throws(()=>checkWorkflow(bad));
  };
  for(const [job,repos] of Object.entries(actions)){
    for(const repo of repos){
      for(const ref of ['main','v7',pins[repo].slice(0,7),'0'.repeat(40)])
        mutate(jobs=>{step(jobs[job],repo).uses=repo+'@'+ref;});
    }
    if(job!=='release'){
      mutate(jobs=>{delete step(jobs[job],'actions/checkout').with['persist-credentials'];});
      mutate(jobs=>{jobs[job].permissions={contents:'write'};});
    }
    if(job==='source' || job==='verify')
      mutate(jobs=>{step(jobs[job],'actions/setup-node').with['package-manager-cache']=true;});
    if(job==='verify' || job==='release')
      mutate(jobs=>{step(jobs[job],'actions/download-artifact').with['digest-mismatch']='warn';});
  }
  mutate((_,w)=>{w.on.pull_request_target=null;});
  mutate(({release})=>{release.needs='validate';});
  mutate(({release})=>{release.if=tag;});
  mutate(({release})=>{release.permissions.actions='write';});
  mutate(({verify})=>{verify.steps.pop();});
  mutate(({verify})=>{delete verify.outputs['artifact-id'];});
  mutate(({verify})=>{verify.steps[3].with.path='build-macOS';});
  mutate(({verify})=>{step(verify,'actions/upload-artifact').with.path='**';});
  mutate(({release})=>{release.steps.shift();});
  mutate(({release})=>{delete release.steps[1].with['artifact-ids'];});
  mutate(({release})=>{release.steps[1].with.pattern='build-*';});
  mutate(({release})=>{release.steps[0].run='true';});
  mutate(({validate})=>{step(validate,'actions/upload-artifact').with.archive=false;});
  mutate(({validate})=>{step(validate,'actions/upload-artifact').with.path='';});
  mutate(({validate})=>{delete command(validate,'npm run test:plugin').env.SNS_TEST_PYTHON;});
  for(const [i,platform] of ['mac','win'].entries()){
    mutate(({validate})=>{validate.strategy.matrix.os.splice(i,1);});
    mutate(({validate})=>{command(validate,'npm run build:'+platform).run='';});
  }
});

test('source and artifact verification can load check-release without installed packages',()=>{
  const {runChecked}=require('../scripts/run-checked');
  const output=runChecked(process.execPath,['-e',`
    const Module=require('node:module'),load=Module._load;
    Module._load=function(id,...rest){
      if(!Module.isBuiltin(id) && !id.startsWith('.') && !require('node:path').isAbsolute(id))throw Error('dependency');
      return load.call(this,id,...rest);
    };
    const check=require('./scripts/check-release');
    check.sourceCheck().then(()=>process.stdout.write('ok'));
  `]);
  assert.equal(String(output),'ok');
});

test('desktop smoke denies unmapped fetch and session requests and keeps local previews',async()=>{
  const {offlineSmoke}=require('../scripts/run-smoke');
  const app=new (require('node:events').EventEmitter)();
  app.commandLine={appendSwitch(){}};
  const host={fetch:assert.fail};
  const reset=offlineSmoke(app,host);
  await assert.rejects(host.fetch('https://example.invalid'),/offline/);
  let listener;
  app.emit('session-created',{webRequest:{onBeforeRequest(fn){listener=fn;}}});
  const blocked=url=>new Promise(resolve=>listener({url},result=>resolve(result.cancel)));
  for(const scheme of ['https','http','ws','wss','ftp'])assert.ok(await blocked(scheme+'://example.invalid/'));
  for(const url of ['file:///fixture','sns-media://archive/fixture','about:blank'])assert.equal(await blocked(url),false);
  reset();
  assert.equal(host.fetch,assert.fail);
  assert.equal(app.listenerCount('session-created'),0);
});

test('a packed-only or tampered unpacked PowerShell helper cannot pass ASAR verification',async t=>{
  const root=await setup(t),input=path.join(root,'input'),file=path.join(root,'test.asar');
  for(const key of asarFiles())await copy(input,key,'.');
  await asar.createPackage(input,file);
  assert.throws(()=>verifyAsar(file));
  const other=path.join(root,'other.asar');
  await asar.createPackageWithOptions(input,other,{unpack:'**/windows-acl.ps1'});
  await fs.appendFile(path.join(other+'.unpacked','src/main/sns/windows-acl.ps1'),'\n# changed');
  assert.throws(()=>verifyAsar(other),/Source mismatch/);
});

test('desktop launch failure waits for close and removes the isolated fixture',async t=>{
  const tmp=await setup(t);
  let fixture;
  await assert.rejects(runSmoke({exe:path.join(tmp,'nonexistent'),args:[],onFixture:root=>{fixture=root;}}),/spawn/);
  await assert.rejects(fs.stat(fixture),{code:'ENOENT'});
});

test('ASAR rejects unlisted files, runtime omissions, duplicate normalized paths and unpacked extras',async t=>{
  const dir=await setup(t),input=path.join(dir,'input');
  for(const key of asarFiles())await copy(input,key,'.');
  let i=0;
  async function pack(){
    const file=path.join(dir,String(++i)+'.asar');
    await asar.createPackageWithOptions(input,file,{unpack:'**/windows-acl.ps1'});
    return file;
  }
  for(const extra of ['src/main/sns/debug.js','src/renderer/sns/private.json','src/main/sns/windows-tool-hashes.json',
    'src/main/sns/fixture.exe','src/renderer/sns/.env','LICENSE-EXTRA']){
    const name=path.join(input,extra);
    await fs.writeFile(name,'fixture');
    const file=await pack();
    assert.throws(()=>verifyAsar(file),/Unexpected/);
    await fs.unlink(name);
  }
  const file=await pack();
  const fake={...asar,listPackage:()=>[...asar.listPackage(file),'/SRC/main/sns/main.js']};
  assert.throws(()=>verifyAsar(file,{asar:fake}),/Duplicate/);
  await fs.writeFile(path.join(file+'.unpacked','extra.exe'),'fixture');
  assert.throws(()=>verifyAsar(file),/Unexpected/);
  await fs.unlink(path.join(input,'node_modules/electron-store/index.js'));
  const missing=await pack();
  assert.throws(()=>verifyAsar(missing),/Missing/);
});
test('extra plugin, tool, license or private resource is rejected on both platforms',async t=>{
  for(const win of [true,false]){
    const dir=await setup(t);
    await copy(dir,plugin);
    const folder=path.join(dir,'tools',win?'windows':'macos');
    await fs.mkdir(folder,{recursive:true});
    if(win)for(const name of [...tools,...licenses])await fs.writeFile(path.join(folder,name),'fixture');
    else await copy(dir,wheel);
    for(const file of [path.join(dir,path.dirname(plugin),'extra.py'),path.join(folder,'extra.exe'),
      path.join(folder,'LICENSE-extra.txt'),path.join(folder,'settings.json'),path.join(dir,'debug.js'),
      path.join(dir,'private.txt'),path.join(dir,'.env.local')]){
      await fs.writeFile(file,'extra');
      await assert.rejects(verifyResources(dir,win),/Unexpected/);
      await fs.unlink(file);
    }
    const extra=path.join(dir,win?'unlisted':'en_GB.lproj');
    await fs.mkdir(extra);
    if(!win){
      await fs.writeFile(path.join(dir,'electron.icns'),'fixture');
      await verifyResources(dir,false);
    }
    await fs.writeFile(path.join(extra,'private.json'),'fixture');
    await assert.rejects(verifyResources(dir,win),/Unexpected/);
  }
});
test('build stamp binds packages to this version and run, Windows candidate fails before packages',async t=>{
  const dir=await setup(t),version=require('../package.json').version;
  await assert.rejects(verifyPackages(true,dir),/candidate/);
  for(const marker of [{version,run:'old'},{version:'0',run:runId()}]){
    await fs.writeFile(path.join(dir,'.started-mac'),JSON.stringify(marker));
    await assert.rejects(verifyPackages(false,dir),{code:'ERR_ASSERTION'});
  }
});
async function buildInputs(t){
  const base=await setup(t);
  for(const win of [false,true]){
    const dir=path.join(base,win?'build-Windows':'build-macOS');
    await fs.mkdir(dir);
    for(const name of artifacts(win))await fs.writeFile(path.join(dir,name),name);
    await fs.writeFile(path.join(dir,win?'windows-sha256.json':'mac-sha256.json'),JSON.stringify(await artifactDigests(dir,win)));
  }
  return base;
}
test('only six digest-verified installers are collected, never JSON or existing release contents',async t=>{
  const base=await buildInputs(t);
  await collectArtifacts(base);
  const dir=path.join(base,'release-files');
  const names=[...artifacts(false),...artifacts(true)];
  assert.equal(names.length,6);
  assert.deepEqual((await fs.readdir(dir)).sort(),names.sort());
  for(const name of names)assert.equal(await fs.readFile(path.join(dir,name),'utf8'),name);
  await assert.rejects(collectArtifacts(base),{code:'EEXIST'});
});
test('missing, duplicate across platforms, extra, modified or unindexed artifacts never reach output',async t=>{
  for(const [win,operation] of [[false,'missing'],[true,'duplicate'],[true,'extra'],[false,'changed'],
    [true,'digest'],[false,'digest']]){
    const base=await buildInputs(t),dir=path.join(base,win?'build-Windows':'build-macOS');
    const file=path.join(dir,artifacts(win)[0]);
    if(operation==='missing')await fs.unlink(file);
    if(operation==='duplicate')await fs.writeFile(path.join(dir,artifacts(!win)[0]),'duplicate');
    if(operation==='extra')await fs.writeFile(path.join(dir,'extra.exe'),'extra');
    if(operation==='changed')await fs.appendFile(file,'changed');
    if(operation==='digest')await fs.writeFile(path.join(dir,win?'windows-sha256.json':'mac-sha256.json'),'{}');
    await assert.rejects(collectArtifacts(base));
    await assert.rejects(fs.stat(path.join(base,'release-files')),{code:'ENOENT'});
  }
});
test('release ID guard rejects blank, malformed, multiple and shell input',()=>{
  if(process.platform==='win32')return; // release runs only on Ubuntu
  const guard=workflow.jobs.release.steps[0];
  for(const id of ['','0','1,2','foo','1234 ','01','-1','1\n2','1234']){
    const result=require('node:child_process').spawnSync('/bin/bash',['-c',guard.run],{env:{VERIFIED_ID:id}});
    assert.equal(result.status,id==='1234'?0:1);
  }
});
