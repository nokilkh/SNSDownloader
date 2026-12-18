const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const {validateAndReplaceLogin,commitCredential,createCredentialProvider}=require('../src/main/sns/credentials');
const {createAuthTemp}=require('../src/main/sns/authTemp');
const {pastedXSnapshot,loginSnapshot}=require('../src/main/sns/login');
const {transfer}=require('../src/main/sns/archive');
const {createSemaphore}=require('../src/main/sns/concurrency');
const {runFile}=require('../src/main/sns/sources');
const {fixture,post}=require('./sns-main-fixture');

const jar=pastedXSnapshot('fixture','synthetic');
const verified={sessionValid:true,authenticatedEvidence:true,downloadAccessVerified:true,status:'authenticated-access'};
async function workspace(t){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'sns-credentials-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  return root;
}

function harness(verifyAccess){
  const calls=[];
  let blob='old';
  const controller=new AbortController();
  const options={signal:controller.signal,verifyAccess,readExisting:()=>blob,
    encrypt:()=>{calls.push('encrypt');return 'new';},
    commit:(next,previous)=>{assert.equal(previous,blob);calls.push('commit');blob=next;}};
  return {calls,controller,options,blob:()=>blob,replace:value=>{blob=value;},
    attempt:(content=jar)=>validateAndReplaceLogin('X',content,options)};
}

test('only a verified candidate is encrypted and committed, in order',async()=>{
  const h=harness(async(platform,content)=>{
    assert.equal(platform,'X');
    assert.equal(content,jar);
    assert.deepEqual(h.calls,[]);
    h.calls.push('verify');
    return verified;
  });
  assert.equal((await h.attempt()).accepted,true);
  assert.deepEqual(h.calls,['verify','encrypt','commit']);
  assert.equal(h.blob(),'new');
});

test('invalid, foreign and expired snapshots never reach the verifier',async()=>{
  let calls=0;
  const h=harness(async()=>{calls++;return verified;});
  for(const value of ['',jar.replaceAll('.x.com','.example.org'),jar.replaceAll('\t0\t','\t1\t')]){
    assert.equal((await h.attempt(value)).accepted,false);
  }
  assert.equal(calls,0);
  assert.equal(h.blob(),'old');
});

test('revocation, HTTP 200, public-only, partial and failed checks cannot replace a valid blob',async()=>{
  for(const response of [{status:'access'},{status:200},{status:'public-access'},{status:'connected'},
    {...verified,authenticatedEvidence:false},{...verified,sessionValid:false},{...verified,downloadAccessVerified:false},
    ...['partial-access','network','missing-tool','no-target','expired','rate-limit','timeout','aborted'].map(status=>({...verified,status})),
    Object.assign(Error(),{status:429}),Object.assign(Error(),{name:'TimeoutError'}),Object.assign(Error(),{name:'AbortError'})]){
    const h=harness(async()=>{if(response instanceof Error)throw response;return response;});
    const result=await h.attempt();
    assert.equal(result.accepted,false);
    assert.equal(result.previousPreserved,true);
    assert.deepEqual(h.calls,[]);
    assert.equal(h.blob(),'old');
  }
});

test('generation, cancellation and external replacement each disqualify a slow check',async()=>{
  for(const supersede of [h=>h.controller.abort(),h=>h.replace('external'),h=>{h.stale=true;}]){
    const pending=Promise.withResolvers();
    const h=harness(()=>pending.promise);
    h.options.generation=()=>!h.stale;
    const slow=h.attempt();
    supersede(h);
    pending.resolve(verified);
    assert.equal((await slow).accepted,false);
    assert.deepEqual(h.calls,[]);
    assert.notEqual(h.blob(),'new');
  }
});

test('encryption refusal and write failure preserve the prior credential',async()=>{
  for(const stage of ['encrypt','commit']){
    const h=harness(async()=>verified);
    h.options[stage]=()=>{throw Error(stage==='encrypt'?'no-encryption':'write');};
    const result=await h.attempt();
    assert.equal(result.status,stage==='encrypt'?'no-encryption':'credential-save-failed');
    assert.equal(h.blob(),'old');
  }
});

test('atomic settings replace preserves latest accounts and other platforms, including EXDEV failure',async t=>{
  const root=await workspace(t);
  const store={path:path.join(root,'settings.json')};
  const latest={accounts:[{handle:'current'}],credentials:{X:'old',IG:'unchanged'},lang:'ja'};
  await fs.writeFile(store.path,JSON.stringify(latest));
  const io={...require('node:fs'),renameSync:()=>{throw Object.assign(Error(),{code:'EXDEV'});}};
  const read=async()=>JSON.parse(await fs.readFile(store.path));
  for(const [expected,ops] of [['old',io],['outdated',undefined]]){
    assert.throws(()=>commitCredential(store,'X','new',expected,ops),/credential-save-failed/);
    assert.deepEqual(await read(),latest);
    assert.deepEqual(await fs.readdir(root),['settings.json']);
  }
  commitCredential(store,'X','new','old');
  latest.credentials.X='new';
  assert.deepEqual(await read(),latest);
  commitCredential(store,'X',undefined,'new');
  delete latest.credentials.X;
  assert.deepEqual(await read(),latest);
  assert.deepEqual(await fs.readdir(root),['settings.json']);
});

test('the installed settings backend reads an atomic credential replacement without losing later settings',async t=>{
  const Conf=require('conf');
  const config=new Conf({cwd:await workspace(t),configName:'test-settings'});
  config.set('credentials.IG','untouched');
  config.set('credentials.X','prior');
  const work=validateAndReplaceLogin('X',jar,{
    readExisting:()=>config.get('credentials.X'),
    verifyAccess:async()=>{config.set('accounts',[{handle:'latest'}]);return verified;},
    encrypt:()=>'opaque',commit:(blob,previous)=>commitCredential(config,'X',blob,previous)
  });
  assert.equal((await work).accepted,true);
  config.set('lang','ja');
  assert.equal(config.get('credentials.X'),'opaque');
  assert.equal(config.get('credentials.IG'),'untouched');
  assert.deepEqual(config.get('accounts'),[{handle:'latest'}]);
  assert.equal((await fs.readFile(config.path,'utf8')).includes('synthetic'),false);
});

test('IPC ignores a late X result after new paste, clear or cancel',async t=>{
  for(const supersede of ['paste-x-login','clear-login','cancel-x-check']){
    const pending=Promise.withResolvers();
    let reads=0,encryptions=0;
    const f=await fixture(t,{enumerate:async()=>++reads===1?pending.promise:{posts:[post],errors:[]},
      safeStorage:{encryptString:()=>{encryptions++;return Buffer.from('new');}},
      remote:{verifyXViewer:async()=>true}});
    f.call('save-account','X','example');
    const slow=f.call('paste-x-login','first','fixture');
    await f.until(()=>reads===1);
    const replacing=supersede==='paste-x-login';
    await f.call(supersede,replacing?'second':'X','fixture');
    pending.resolve({posts:[post],errors:[]});
    assert.equal((await slow).accepted,false);
    assert.equal(encryptions,replacing?1:0);
    assert.equal(f.db.get('credentials.X'),replacing?Buffer.from('new').toString('base64'):
      supersede==='clear-login'?undefined:'AA==');
    assert.equal(f.state().job,null);
    assert.equal(f.state().accounts[0].result,undefined);
  }
});

test('X requires a target and authenticated viewer, and refuses insecure storage',async t=>{
  let identity=false,available=false,backend;
  const f=await fixture(t,{enumerate:async()=>({posts:[post],errors:[]}),remote:{verifyXViewer:async()=>identity},
    safeStorage:{isEncryptionAvailable:()=>available,getSelectedStorageBackend:()=>backend}});
  const paste=()=>f.call('paste-x-login','test','fixture');
  assert.equal((await paste()).status,'no-target');
  f.call('save-account','X','example');
  assert.equal((await paste()).status,'candidate-rejected');
  identity=true;
  assert.equal((await paste()).status,'no-encryption');
  available=true;backend='basic_text';
  assert.equal((await paste()).status,'no-encryption');
  assert.equal(f.db.get('credentials.X'),'AA==');
});

test('IG import keeps the existing blob until a verified target read and never starts a job',async t=>{
  let identity=false;
  const f=await fixture(t,{choose:async()=>({filePaths:[file]}),
    ig:async()=>({posts:[{...post,platform:'IG'}],errors:[],authenticatedEvidence:identity})});
  const file=path.join(f.root,'synthetic.txt');
  const content=loginSnapshot(['sessionid','csrftoken'].map(name=>({domain:'.instagram.com',
    path:'/',secure:true,name,value:'synthetic'})),'IG');
  await fs.writeFile(file,content,{mode:0o600});
  await f.importIG();
  assert.equal(f.state().login.IG,'no-target');
  assert.equal(f.db.get('credentials.IG'),'AQ==');
  f.call('save-account','IG','example');
  await f.importIG();
  assert.equal(f.state().login.IG,'candidate-rejected');
  assert.equal(f.db.get('credentials.IG'),'AQ==');
  identity=true;
  await f.importIG();
  assert.equal(f.state().login.IG,'authenticated-access');
  assert.notEqual(f.db.get('credentials.IG'),'AQ==');
  assert.equal(f.state().job,null);
  assert.equal(f.state().accounts[0].result,undefined);
});

test('four parallel yt-dlp transfers have private writable copies, released on child close',async t=>{
  const root=await workspace(t);
  const registry=createAuthTemp(path.join(root,'auth'));
  const signal=new AbortController().signal;
  let snapshots=0;
  const provider=createCredentialProvider(()=>{snapshots++;return jar;},{platform:'X',signal,registry});
  const media={type:'video',videoUseTool:true,postUrl:post.url};
  const sample=path.join(root,'sample.mp4');
  await fs.writeFile(sample,require('./sns-fixtures').sample());
  const paths=new Set(),barrier=Promise.withResolvers(),toolLimiter=createSemaphore(4);
  const runTool=async(name,args)=>{
    assert.equal(name,'yt-dlp');
    const file=args[args.indexOf('--cookies')+1],output=args[args.indexOf('-o')+1].replace('%(ext)s','mp4');
    paths.add(file);
    if(paths.size===4)barrier.resolve();
    await barrier.promise;
    if(process.platform!=='win32'){
      assert.equal((await fs.stat(file)).mode&0o777,0o600);
      assert.equal((await fs.stat(path.dirname(file))).mode&0o777,0o700);
    }
    // Four real child processes stand in for yt-dlp. Each rewrites its own jar.
    await runFile(process.execPath,['-e',
      "const fs=require('node:fs');fs.writeFileSync(process.argv[1],process.argv[2]);fs.copyFileSync(process.argv[3],process.argv[2])",
      file,output,sample],{signal});
    assert.equal(await fs.readFile(file,'utf8'),output);
    return {stdout:JSON.stringify({filepath:output,width:32,height:24})};
  };
  const results=await Promise.all([0,1,2,3].map(i=>transfer(media,path.join(root,'out'+i),signal,provider,{post,runTool,toolLimiter})));
  assert.equal(results.every(r=>r.source==='yt-dlp'),true);
  assert.equal(paths.size,4);
  assert.equal(snapshots,1);
  await provider.withReadOnlyFile(async file=>assert.equal(await fs.readFile(file,'utf8'),jar));
  assert.deepEqual(await fs.readdir(path.join(root,'auth')),[]);
});

test('child errors redact the temporary path and standalone copies are removed',async()=>{
  const {withCredentialFile}=require('../src/main/sns/credentials');
  let dir;
  await withCredentialFile(jar,async file=>{
    dir=path.dirname(file);
    const result=await runFile(process.execPath,['-e',
      'process.stderr.write(process.argv.at(-1))','--','--cookies',file]);
    assert.equal(result.stderr,'[redacted]');
  });
  await assert.rejects(fs.stat(dir),{code:'ENOENT'});
});

test('registry retries safe cleanup after a temporary failure',async t=>{
  const root=await workspace(t);
  const registry=createAuthTemp(path.join(root,'work'));
  let extra;
  await assert.rejects(registry.withJar(jar,async file=>{
    extra=path.join(path.dirname(file),'unknown');
    await fs.writeFile(extra,'keep');
  }),{code:'storage'});
  assert.equal(await fs.readFile(extra,'utf8'),'keep');
  await fs.unlink(extra);
  await registry.drain();
  assert.deepEqual(await fs.readdir(path.join(root,'work')).catch(e=>{if(e.code!=='ENOENT')throw e;return [];}),[]);
});

test('no jar is acquired while queued, and failure and abort both clean up',async t=>{
  const root=await workspace(t);
  const registry=createAuthTemp(path.join(root,'work')),toolLimiter=createSemaphore(1);
  const controller=new AbortController(),{signal}=controller;
  const provider=createCredentialProvider(()=>jar,{platform:'X',signal,registry});
  const release=await toolLimiter.acquire(signal);
  const waiting=transfer({videoUseTool:true,postUrl:post.url},path.join(root,'out'),signal,provider,
    {post,toolLimiter,runTool:()=>assert.fail('queued child started')});
  assert.deepEqual(await fs.readdir(path.join(root,'work')).catch(e=>{if(e.code!=='ENOENT')throw e;return [];}),[]);
  controller.abort();
  release();
  await assert.rejects(waiting,{name:'AbortError'});
  for(const abort of [true,false]){
    const stop=new AbortController();
    const active=createCredentialProvider(()=>jar,{signal:stop.signal,registry});
    await assert.rejects(active.withWritableFile(async file=>{
      await fs.access(file);
      if(abort)stop.abort();
      stop.signal.throwIfAborted();
      throw Error('child failed');
    }),abort?{name:'AbortError'}:/child failed/);
    assert.deepEqual(await fs.readdir(path.join(root,'work')).catch(e=>{if(e.code!=='ENOENT')throw e;return [];}),[]);
  }
  await registry.drain();
});

test('provider rechecks old saved data after a queue, expiration and generation changes',async()=>{
  let now=100,current=true,files=0,children=0;
  const registry={withJar:async(_data,fn)=>{files++;return fn('fixture');}};
  const content=jar.replaceAll('\t0\t','\t200\t');
  const provider=createCredentialProvider(()=>content,{platform:'X',registry,now:()=>now,isCurrent:()=>current});
  await provider.withReadOnlyFile(()=>children++);
  const limiter=createSemaphore(1);
  const release=await limiter.acquire();
  const pending=limiter.run(()=>provider.withWritableFile(()=>children++));
  now=200;
  release();
  await assert.rejects(pending,{code:'expired'});
  now=100;
  current=false;
  await assert.rejects(provider.withReadOnlyFile(()=>children++),{name:'AbortError'});
  assert.deepEqual([files,children],[1,1]);
  const wrong=createCredentialProvider(()=>jar,{platform:'IG',registry});
  await assert.rejects(wrong.withWritableFile(assert.fail),{code:'unverified'});
});

test('revocation during preparation never writes a credential or starts a child',async t=>{
  const root=await workspace(t);
  let current=true,writes=0;
  const io={...fs,open:async(file,...args)=>{
    const handle=await fs.open(file,...args);
    if(path.basename(file)==='session.txt'){
      current=false;
      handle.writeFile=async()=>{writes++;};
    }
    return handle;
  }};
  const registry=createAuthTemp(path.join(root,'private'),{io});
  const provider=createCredentialProvider(()=>jar,{platform:'X',registry,isCurrent:()=>current});
  await assert.rejects(provider.withWritableFile(assert.fail),{name:'AbortError'});
  assert.equal(writes,0);
  assert.deepEqual(await fs.readdir(path.join(root,'private')),[]);
});

test('transient cleanup errors retry and persistent failures remain registered until a successful drain',async t=>{
  const root=await workspace(t);
  let failures=1,calls=0;
  const io={...fs,unlink:async file=>{
    if(path.basename(file)==='session.txt'){
      calls++;
      if(failures-->0)throw Object.assign(Error('locked'),{code:'EBUSY'});
    }
    return fs.unlink(file);
  }};
  const registry=createAuthTemp(path.join(root,'private'),{io});
  await registry.withJar(jar,async()=>{});
  assert.equal(calls,2);
  failures=Infinity;
  await assert.rejects(registry.withJar(jar,async()=>{}),{code:'storage'});
  assert.equal(calls,5);
  assert.deepEqual(await registry.drain(),{removed:0,remaining:1,refused:0,failed:1});
  failures=0;
  assert.deepEqual(await registry.drain(),{removed:1,remaining:0,refused:0,failed:0});
  assert.deepEqual(await registry.drain(),{removed:0,remaining:0,refused:0,failed:0});
});

test('the inline smoke history reader holds one checked copy only within the synthetic sweep',async t=>{
  const root=await workspace(t),sample=path.join(root,'sample');
  const credentials={createCredentialProvider};
  const registry=createAuthTemp(path.join(root,'credentials'));
  let current=true;
  const files=new Set();
  const history={scanHistory:async()=>{
    for(let i=0;i<5;i++)await provider.withReadOnlyFile(async file=>{
      await fs.access(file);
      files.add(file);
    });
    await provider.withWritableFile(file=>assert.ok(!files.has(file)));
    current=false;
    await assert.rejects(provider.withReadOnlyFile(assert.fail),{name:'AbortError'});
  }};
  const {installHistoryReader}=require('./fixtures/fake-gallery');
  const reset=installHistoryReader(history,credentials,sample,()=>jar,registry);
  t.after(reset);
  const provider=credentials.createCredentialProvider(()=>jar,{platform:'X',registry,isCurrent:()=>current});
  await fs.writeFile(sample+'.auto-old','[]');
  await history.scanHistory({signal:new AbortController().signal});
  assert.equal(files.size,1);
  await assert.rejects(fs.access([...files][0]),{code:'ENOENT'});
  current=true;
  await provider.withReadOnlyFile(file=>assert.ok(!files.has(file)));
});
