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
  for(const key of ['package.json',...sourceFiles()])await copy(input,key,'.');
  await asar.createPackage(input,file);
  verifyAsar(file);
  assert.throws(()=>verifyAsar(file,{since:Date.now()+5000}),/stale/);
  await fs.appendFile(path.join(input,'src/renderer/sns/uiText.js'),'\\n');
  const changed=path.join(dir,'changed.asar');
  await asar.createPackage(input,changed);
  assert.throws(()=>verifyAsar(changed),/Source mismatch/);
  await fs.unlink(path.join(input,'src/main/sns/preload.js'));
  const missing=path.join(dir,'missing.asar');
  await asar.createPackage(input,missing);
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
test('only a release dependent on both platforms and final verification may write',()=>{
  const workflow=require('js-yaml').load(require('node:fs').readFileSync('.github/workflows/build.yml','utf8'));
  assert.equal(workflow.permissions.contents,'read');
  assert.deepEqual(workflow.jobs.validate.strategy.matrix.os,['macos-latest','windows-latest']);
  assert.equal(workflow.jobs.release.needs,'verify');
  assert.equal(workflow.jobs.verify.needs,'validate');
  assert.equal(workflow.jobs.validate.needs,'source');
  assert.equal(workflow.jobs.release.permissions.contents,'write');
  const commands=workflow.jobs.validate.steps.map(s=>s.run);
  for(const command of ['npm test','npm run test:plugin','npm run test:desktop','npm run check:packages'])
    assert.ok(commands.includes(command));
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
  for(const url of ['file:///fixture','sns-media://archive/fixture'])assert.equal(await blocked(url),false);
  reset();
  assert.equal(host.fetch,assert.fail);
  assert.equal(app.listenerCount('session-created'),0);
});
