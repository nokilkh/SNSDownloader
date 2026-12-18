const test=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs/promises');
const os=require('node:os');
const {createHash}=require('node:crypto');
const {prepareWindowsTools,stageTools,download,checkVersion}=require('../scripts/prepare-windows-tools');
const {validateManifest,validateToolsManifest,validateReleaseEligibility,tools,licenses}=require('../scripts/tool-manifest');
const {verifyPeX64}=require('../scripts/check-gallery-routes');
const {archive}=require('./fixtures/zip');
const manifest=require('../scripts/windows-tools.json');
const {resolveCommandPath,command}=require('../src/main/sns/sources');
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');

async function setup(t){
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'sns-win-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const data=structuredClone(manifest),bytes=Buffer.alloc(512);
  bytes.write('MZ');bytes.writeUInt32LE(128,60);bytes.write('PE',128);
  bytes.writeUInt16LE(0x8664,132);bytes.writeUInt16LE(0x20b,152);
  bytes.writeUInt16LE(1,134);bytes.writeUInt16LE(240,148);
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
  const deno=Buffer.from(bytes),ffprobe=Buffer.from(bytes);
  function assets(){
    const files=new Map([
      [data.galleryDl.url,bytes],[data.ytDlp.url,bytes],
      [data.deno.url,archive([{name:'deno.exe',body:deno,descriptor:true}])],
      [data.ffmpeg.url,archive([{name:'build/bin/ffmpeg.exe',body:bytes,method:8},
        {name:'build/bin/ffprobe.exe',body:ffprobe,zip64:true},
        {name:'build/LICENSE.txt',body:'GNU GENERAL PUBLIC LICENSE'}])],
      ['https://raw.githubusercontent.com/denoland/deno/v2.9.7/LICENSE.md','Permission is hereby granted'],
      ['https://raw.githubusercontent.com/yt-dlp/yt-dlp/2026.08.19/LICENSE','public domain']
    ]);
    for(const entry of [data.ytDlp,data.deno,data.ffmpeg]){
      const body=files.get(entry.url);
      Object.assign(entry,{sha256:hash(body),bytes:body.length});
    }
    return files;
  }
  const versions={'deno.exe':'deno 2.9.7 (stable, release, x86_64-pc-windows-msvc)',
    'yt-dlp.exe':'2026.08.19','ffmpeg.exe':'ffmpeg version n9.1-7-gb19b76de55-fixture',
    'ffprobe.exe':'ffprobe version n9.1-7-gb19b76de55-fixture'};
  const files=assets();
  const options={license,fetcher:async url=>{
    assert.ok(files.has(url.href));
    return new Response(files.get(url.href));
  },runner:async(file,args)=>{
    const name=path.basename(file);
    if(name===data.galleryDl.file)return runner(file,args);
    calls.push(file);
    if(name==='yt-dlp.exe')assert.ok(args.includes('--ignore-config') && args.includes('--no-plugin-dirs'));
    assert.equal(args.at(-1),name.startsWith('ff')?'-version':'--version');
    return {stdout:versions[name]};
  }};
  const run=(extra={})=>prepareWindowsTools({project:dir,temporaryRoot:dir,platform:'win32',verifyOnly:true,
    stageCandidate:(stage,_,opts)=>stageTools(stage,data,{...opts,...options,...extra})});
  return {dir,bytes,data,options,calls,run,assets,files,ffprobe,versions};
}
test('review pins reject changed bytes, origin, version, digest, architecture and unreviewed fields',()=>{
  assert.equal(validateToolsManifest(manifest),manifest);
  assert.equal(validateManifest(manifest),manifest.galleryDl);
  assert.equal(manifest.galleryDl.verification,'candidate');
  for(const key of ['galleryDl','ytDlp','deno','ffmpeg']){
    for(const patch of [{sha256:undefined},{sha256:'0'.repeat(64)},{file:'other.exe'},
      {url:'https://github.com/latest'},{architecture:'x86'},{version:'1.32.21'},{bytes:123},{inner:'unreviewed'}]){
      assert.throws(()=>validateToolsManifest({...manifest,[key]:{...manifest[key],...patch}}));
    }
  }
  assert.throws(()=>validateReleaseEligibility({...manifest,galleryDl:{...manifest.galleryDl,verification:'verified'}}),/licenses/);
});
test('candidate blocks installation before staging, downloads or mutation',async t=>{
  const {dir}=await setup(t);
  const options={project:dir,temporaryRoot:dir,stageCandidate:assert.fail,platform:'win32'};
  await assert.rejects(prepareWindowsTools(options),/candidate/);
  await assert.rejects(prepareWindowsTools({...options,platform:'darwin',verifyOnly:true}),/Windows/);
  assert.deepEqual(await fs.readdir(dir),[]);
  await fs.mkdir(path.join(dir,'resources/tools/windows'),{recursive:true});
  const old=path.join(dir,'resources/tools/windows/gallery-dl.exe');
  await fs.writeFile(old,'old');
  await assert.rejects(prepareWindowsTools(options),/candidate/);
  assert.equal(await fs.readFile(old,'utf8'),'old');
});
test('verify-only exercises all five isolated candidates, routes, license inputs and cleanup',async t=>{
  const {dir,run,calls}=await setup(t);
  const result=await run();
  assert.deepEqual(Object.keys(result.hashes).sort(),[...tools,...licenses].sort());
  assert.equal(result.galleryDl.profile,'combined-tweets');
  assert.equal(calls.length,6);
  assert.deepEqual([...new Set(calls.map(file=>path.basename(file)))].sort(),[...tools].sort());
  for(const file of calls)assert.match(path.relative(dir,file),/^sns-tools-[\w-]+[\\/]tools[\\/]/);
  assert.deepEqual(await fs.readdir(dir),[]);
  assert.equal(manifest.galleryDl.verification,'candidate');
});
test('cached direct assets are rehashed, never overwritten and never trusted on mismatch',async t=>{
  const {dir,run,bytes,options,calls}=await setup(t);
  const target=path.join(dir,manifest.galleryDl.file);
  await fs.writeFile(target,bytes);
  await run({cache:dir,fetcher:url=>{
    assert.notEqual(url.href,manifest.galleryDl.url);
    return options.fetcher(url);
  }});
  await fs.writeFile(target,'modified');
  await assert.rejects(run({cache:dir,fetcher:assert.fail}),/checksum/);
  assert.equal(calls.length,6);
  assert.equal(await fs.readFile(target,'utf8'),'modified');
});
test('all static errors stop before any candidate executes, including a bad last executable or license',async t=>{
  const {dir,run,calls,files,ffprobe,assets,data}=await setup(t);
  await assert.rejects(run({license:()=>Buffer.from('wrong')}),/License/);
  files.set(data.deno.url,Buffer.alloc(data.deno.bytes));
  await assert.rejects(run(),/checksum/);
  ffprobe.writeUInt16LE(332,132);
  files.set(data.deno.url,assets().get(data.deno.url));
  files.set(data.ffmpeg.url,assets().get(data.ffmpeg.url));
  await assert.rejects(run(),/x64/);
  assert.deepEqual(calls,[]);
  assert.deepEqual(await fs.readdir(dir),[]);
});
test('bad route, version drift and executable mutation fail and clean the staging tree',async t=>{
  const {dir,run,versions,data}=await setup(t);
  for(const name of Object.keys(versions))assert.throws(()=>checkVersion(name,'unrelated version',data));
  await assert.rejects(run({runner:async()=>({stdout:'1.32.22'})}),/routes/);
  await assert.rejects(run({runner:async()=>({stdout:'1.32.220'})}));
  await assert.rejects(run({runner:async file=>{
    await fs.appendFile(file,'x');
    return {stdout:'1.32.22'};
  }}),/changed/);
  assert.deepEqual(await fs.readdir(dir),[]);
});
test('invalid MZ, PE offset, signature, machine and optional header',async t=>{
  const {dir,bytes}=await setup(t);
  const target=path.join(dir,'synthetic.exe');
  for(const offset of [0,60,128,132,134,148,152]){
    const bad=Buffer.from(bytes);
    bad.writeUInt16LE(0xffff,offset);
    await fs.writeFile(target,bad);
    await assert.rejects(verifyPeX64(target));
  }
});
test('download rejects truncation, excessive size, redirection, hash drift and clobber',async t=>{
  const {dir,bytes}=await setup(t);
  const target=path.join(dir,'test');
  const get=(response,options)=>download(manifest.galleryDl.url,target,{fetcher:async()=>response,...options});
  for(const [response,pattern,options] of [
    [new Response(bytes,{headers:{'content-length':'513'}}),/Truncated/],
    [new Response(bytes,{headers:{'content-length':'90000000'}}),/too large/,{limit:64*1024*1024}],
    [Response.redirect('https://other.invalid/asset'),/Disallowed/],
    [Response.redirect('http://codeberg.org/attachments/asset'),/Disallowed/],
    [new Response(bytes),/too large/,{limit:12}],[new Response(bytes),/Truncated/,{expectedBytes:513}],
    [new Response(bytes),/checksum/,{expected:'0'.repeat(64)}]
  ])await assert.rejects(get(response,options),pattern);
  assert.deepEqual(await fs.readdir(dir),[]);
  await fs.writeFile(target,'old');
  await assert.rejects(get(new Response(bytes)),{code:'EEXIST'});
  assert.equal(await fs.readFile(target,'utf8'),'old');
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
