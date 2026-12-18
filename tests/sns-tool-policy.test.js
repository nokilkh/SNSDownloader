const test=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const os=require('node:os');
const fs=require('node:fs/promises');
const {command,enumerate}=require('../src/main/sns/sources');
const {buildToolEnvironment,commandSearchDirs,resolveExecutable,resolveCommandPath,
  verifyBundled,ytFlags,prepareCommand,canonicalPostURL,listingURL}=require('../src/main/sns/toolPolicy');
const {transfer}=require('../src/main/sns/archive');
const {dateSearchUrl}=require('../src/main/sns/xHistory');

test('child process gets a filtered environment, including when caller supplies overrides',async()=>{
  const forbidden=['NODE_OPTIONS','PYTHONHOME','PYTHONPATH','DYLD_INSERT_LIBRARIES','LD_PRELOAD',
    'GITHUB_TOKEN','HTTPS_PROXY','YTDLP_CONFIG','AWS_SECRET_ACCESS_KEY'];
  const environment=Object.fromEntries(forbidden.map(k=>[k,'sentinel']));
  const env={...environment,PATH:'relative:.:/usr/bin',LANG:'en_US.UTF-8'};
  const clean=buildToolEnvironment('yt-dlp',{platform:'linux',env,environment});
  assert.equal(clean.PATH,'/usr/bin');
  assert.equal(clean.LANG,env.LANG);
  for(const key of forbidden)assert.equal(clean[key],undefined);
  const result=await command(process.execPath,['-p','Object.keys(process.env).join(",")'],undefined,10000,environment);
  for(const key of forbidden)assert.ok(!result.stdout.trim().split(',').includes(key));
  if(process.platform==='darwin'){
    const wheel=buildToolEnvironment('gallery-dl',{env,environment:{useGalleryWheel:true}});
    assert.match(wheel.PYTHONPATH,/gallery_dl-1\.32\.21-py3-none-any\.whl$/);
    assert.equal(wheel.PYTHONPATH.includes('sentinel'),false);
  }
});

test('relative directories and fake binaries fail, packaged Windows never searches PATH',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'tools-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const file=path.join(root,'fake.exe');
  await fs.writeFile(file,'fixture',{mode:0o600});
  if(process.platform!=='win32'){
    const options={platform:'linux',env:{PATH:'.:relative:'+root}};
    assert.equal(resolveExecutable('fake.exe',options),null);
    await fs.chmod(file,0o700);
    assert.equal(resolveExecutable('fake.exe',options).path,file);
    assert.equal(resolveExecutable('../fake.exe',options),null);
  }
  const hashes={'fake.exe':await require('../src/main/sns/galleryRoutes').sha256(file)};
  await verifyBundled(file,root,hashes);
  await fs.appendFile(file,'modified');
  await assert.rejects(verifyBundled(file,root,hashes),{code:'ENOENT'});
  const config={platform:'win32',packaged:true,resourcesPath:'C:\\resources',env:{Path:'D:\\untrusted'}};
  const {dirs,bundled}=commandSearchDirs(config);
  assert.deepEqual(dirs,['C:\\resources\\tools\\windows']);
  for(const name of ['yt-dlp','..\\ffprobe','D:\\untrusted\\gallery-dl.exe']){
    assert.throws(()=>resolveCommandPath(name,{...config,pathApi:path.win32,bundled,
      resolveExecutable:()=>({path:'D:\\untrusted\\yt-dlp.exe'})}),{code:'ENOENT'});
  }
});

test('tool routes bind post identity, account, scope and platform and strip incidental URL parameters',async()=>{
  const x={platform:'X',account:'example',id:'12'};
  assert.equal(canonicalPostURL(x,'https://twitter.com/example/status/12/video/1?q=a#top'),'https://x.com/example/status/12');
  const ig={platform:'IG',account:'example',id:'1'};
  assert.equal(canonicalPostURL(ig,'https://instagram.com/p/B/?s=a'),'https://www.instagram.com/p/B/');
  assert.equal(canonicalPostURL({...ig,kind:'story'},'https://instagram.com/stories/example/1/'),'https://www.instagram.com/stories/example/1/');
  const tt={platform:'TikTok',account:'example',id:'12'};
  let calls=0;
  for(const [post,postUrl,credentials] of [[x,'https://x.com/other/status/12'],[x,'https://x.com/example/status/13'],
    [tt,'https://www.tiktok.com/@other/video/12'],[tt,'https://x.com/example/status/12'],
    [ig,'https://instagram.com/p/C/'],[{...ig,kind:'story'},'https://instagram.com/stories/other/1/'],
    [x,'https://x.com/example/status/12',{platform:'IG'}],[x,'https://127.0.0.1/']]){
    await assert.rejects(transfer({type:'video',videoUseTool:true,postUrl},path.join(os.tmpdir(),'synthetic.part'),
      new AbortController().signal,credentials,{post,runTool:async()=>{calls++;}}));
  }
  const account={platform:'X',handle:'example'};
  for(const url of ['https://x.com/example/with_replies',dateSearchUrl('example','2026-01-01','2026-02-01')]){
    assert.equal(listingURL(account,'posts',url),url);
  }
  await assert.rejects(enumerate(account,'posts',dateSearchUrl('other','2026-01-01','2026-02-01'),
    null,undefined,false,async()=>{calls++;}));
  assert.equal(calls,0);
});

test('ordinary yt-dlp ignores configuration, remote code and arbitrary plugin roots',async()=>{
  const args=[...ytFlags,'--plugin-dirs',os.tmpdir(),'--use-extractors','sns:tiktok'];
  await assert.rejects(prepareCommand('yt-dlp',args),/invalid-tool|missing-tool/);
  await assert.rejects(prepareCommand('yt-dlp',[...ytFlags,'--exec','other']),/invalid-tool|missing-tool/);
});
