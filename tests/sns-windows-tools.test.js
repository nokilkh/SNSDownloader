const test=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs/promises');
const os=require('node:os');
const {createHash}=require('node:crypto');
const {prepareGallery,download}=require('../scripts/prepare-windows-tools');
const {validateManifest}=require('../scripts/check-gallery-routes');
const manifest=require('../scripts/windows-tools.json');
const {resolveCommandPath,command}=require('../src/main/sns/sources');
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');

async function setup(t){
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'sns-win-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const data=structuredClone(manifest),bytes=Buffer.alloc(512);
  bytes.write('MZ');bytes.writeUInt32LE(128,60);bytes.write('PE',128);
  bytes.writeUInt16LE(0x8664,132);bytes.writeUInt16LE(0x20b,152);
  const license=()=>Buffer.from('fixture license');
  Object.assign(data.galleryDl,{sha256:hash(bytes),licenseSha256:hash(license()),verification:'verified'});
  const methods={tweets:'user_tweets_and_replies',posts:'user_original_timeline',
    search:'search_timeline','status/123':'tweet_result_by_rest_id'};
  const calls=[];
  const runner=async(file,args)=>{
    calls.push(file);
    return {stdout:args.includes('--version')?data.galleryDl.version:
      'SNS_ROUTES='+JSON.stringify(methods)+'\n'+'"twitter" / "tweets"\n'.repeat(5)};
  };
  const options={data,runner,license,fetcher:async()=>new Response(bytes)};
  return {dir,bytes,options,calls,target:path.join(dir,data.galleryDl.file)};
}
test('accepts a digest-bound PE x64 after exact version and route checks, revalidates cache',async t=>{
  const {dir,bytes,options,calls,target}=await setup(t);
  assert.equal((await prepareGallery(dir,options)).digest,hash(bytes));
  assert.equal(calls.length,2);
  assert.deepEqual(await fs.readFile(target),bytes);
  await prepareGallery(dir,{...options,fetcher:assert.fail});
  assert.equal(calls.length,4);
  await fs.writeFile(target,'modified');
  await assert.rejects(prepareGallery(dir,{...options,fetcher:async()=>new Response('bad')}),/checksum/);
  assert.equal(calls.length,4);
  assert.equal(await fs.readFile(target,'utf8'),'modified');
});
test('missing or invalid digest, URL, version and architecture are rejected',()=>{
  for(const patch of [{sha256:undefined},{sha256:'0'},{file:'other.exe'},{url:'http://codeberg.org'},
    {architecture:'x86'},{version:'1.32.21'}]){
    assert.throws(()=>validateManifest({schema:1,galleryDl:{...manifest.galleryDl,...patch}}));
  }
});
test('truncation, size cap, redirection and bad PE stop before execution',async t=>{
  const {dir,bytes,options,calls}=await setup(t);
  for(const [response,pattern] of [
    [new Response(bytes,{headers:{'content-length':'513'}}),/Truncated/],
    [new Response(bytes,{headers:{'content-length':'90000000'}}),/too large/],
    [Response.redirect('https://other.invalid/asset'),/Disallowed/],
    [Response.redirect('http://codeberg.org/attachments/asset'),/Disallowed/]
  ])await assert.rejects(prepareGallery(dir,{...options,fetcher:async()=>response}),pattern);
  await assert.rejects(download(manifest.galleryDl.url,path.join(dir,'synthetic'),{
    fetcher:async()=>new Response(bytes),limit:12}),/too large/);
  bytes.writeUInt16LE(332,132);
  options.data.galleryDl.sha256=hash(bytes);
  await assert.rejects(prepareGallery(dir,options),/x64/);
  assert.equal(calls.length,0);
  assert.deepEqual((await fs.readdir(dir)).filter(n=>n.startsWith('.gallery-')),[]);
});
test('candidate, license mismatch, failed version and category-only probe never install',async t=>{
  const {dir,options}=await setup(t);
  await assert.rejects(prepareGallery(dir,{...options,license:()=>Buffer.from('wrong')}),/License/);
  await assert.rejects(prepareGallery(dir,{...options,runner:async()=>({stdout:'1.32.220'})}));
  await assert.rejects(prepareGallery(dir,{...options,runner:async()=>({stdout:'1.32.22'})}),/routes/);
  options.data.galleryDl.verification='candidate';
  await assert.rejects(prepareGallery(dir,{...options,fetcher:assert.fail,runner:assert.fail}),/candidate/);
  await prepareGallery(dir,{...options,isolated:true});
  assert.deepEqual(await fs.readdir(dir),[]);
});
test('Windows absolute paths, spaces and UNC bypass search, extension added only once',async()=>{
  const options={platform:'win32',pathApi:path.win32,bundled:'C:\\bundled',resolveExecutable:assert.fail};
  for(const name of ['C:\\Program Files\\SNS Downloader\\resources\\tools\\windows\\gallery-dl.exe',
    'C:\\Tools\\gallery-dl.exe','\\\\server\\share\\tools\\gallery-dl.exe']){
    assert.equal(resolveCommandPath(name,options),name);
  }
  for(const name of ['gallery-dl','gallery-dl.exe'])
    assert.equal(resolveCommandPath(name,{...options,resolveExecutable:()=>null}),'C:\\bundled\\gallery-dl.exe');
  assert.equal(resolveCommandPath('node',{...options,resolveExecutable:()=>({path:process.execPath})}),process.execPath);
  assert.equal((await command(process.execPath,['-p','40+2'])).stdout.trim(),'42');
  await assert.rejects(command(path.join(os.tmpdir(),'sns-missing',path.basename(process.execPath)),[]),{code:'ENOENT'});
});
