const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const {randomUUID}=require('node:crypto');
const {setTimeout:delay}=require('node:timers/promises');
const {once}=require('node:events');
const {runFile,activeChildren,stopChildren}=require('../src/main/sns/sources');
const {createAuthTemp}=require('../src/main/sns/authTemp');
const {archive}=require('../src/main/sns/archive');
const {fixture,post,from,through}=require('./sns-main-fixture');

test('abort waits for child close and clears the process tracker',async()=>{
  const ctl=new AbortController();
  const task=runFile(process.execPath,['-e',`
    process.on('SIGTERM',()=>setTimeout(()=>process.exit(0),60));
    process.stdout.write('ready');
    setInterval(()=>{},1000);
  `],{signal:ctl.signal,timeout:5000});
  const [child]=activeChildren;
  let closed=false;
  child.once('close',()=>{closed=true;});
  await once(child.stdout,'data');
  ctl.abort();
  await assert.rejects(task,error=>closed && error.name==='AbortError');
  await stopChildren();
  assert.equal(activeChildren.size,0);
});

test('failed spawn also drains its close event',async()=>{
  await assert.rejects(runFile(path.join(os.tmpdir(),randomUUID()),[]),{code:'ENOENT'});
  assert.equal(activeChildren.size,0);
});

test('repeated before-quit aborts once and waits for the credential directory and worker',async t=>{
  let file,release,aborts=0,prevented=0;
  const f=await fixture(t,{enumerate:async(a,s,url,jar,signal)=>{
    file=jar;
    await new Promise(resolve=>{
      release=resolve;
      signal.addEventListener('abort',()=>aborts++);
    });
    signal.throwIfAborted();
  }});
  f.call('save-account','X','example',from,null,through);
  f.call('start',null,false);
  await f.until(()=>Boolean(file));
  const event={preventDefault:()=>prevented++};
  f.beforeQuit(event);
  f.beforeQuit(event);
  await delay(10);
  assert.equal(f.quits(),0);
  assert.equal(aborts,1);
  assert.throws(()=>f.call('start',null,false),/busy/);
  await fs.access(file);
  release();
  await f.until(()=>f.quits()===1);
  await assert.rejects(fs.access(path.dirname(file)),{code:'ENOENT'});
  assert.equal(f.state().accounts[0].result.phase,'stopped');
  f.beforeQuit(event);
  assert.equal(prevented,2);
  assert.equal(f.quits(),1);
});

test('shutdown waits for an active trash call and cancels remaining dispatch',async t=>{
  let release,count=0;
  const f=await fixture(t,{trashItem:async()=>{
    count++;
    await new Promise(resolve=>{release=resolve;});
  }});
  for(const id of ['1','2'])await archive({...post,id},{root:f.root});
  const receipt=f.selection(await f.call('library'));
  const task=f.call('delete-posts',receipt);
  await f.until(()=>Boolean(release));
  f.beforeQuit({preventDefault(){}});
  await delay(10);
  assert.equal(f.quits(),0);
  release();
  assert.equal((await task).deleted.length,1);
  await f.until(()=>f.quits()===1);
  assert.equal(count,1);
});

test('only expired, owned, dead work directories with expected contents are cleaned',async t=>{
  const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'sns-shutdown-'));
  t.after(()=>fs.rm(tmp,{recursive:true,force:true}));
  const root=await fs.realpath(tmp);
  const auth=createAuthTemp(process.platform==='win32'?path.join(root,'private'):root,{legacyNamespace:root});
  const make=async patch=>{
    const id='work-'+randomUUID(),dir=path.join(root,id);
    await fs.mkdir(dir,{mode:0o700});
    const stat=await fs.lstat(dir);
    const owner={app:'sns-downloader-v1',id,directory:[stat.dev,stat.ino,stat.birthtimeMs].join(':'),
      pid:2147483646,createdAt:Date.now()-2*86400000,...patch};
    await fs.writeFile(path.join(dir,'owner.json'),JSON.stringify(owner),{mode:0o600});
    await fs.writeFile(path.join(dir,'session.txt'),'synthetic',{mode:0o600});
    return dir;
  };
  const expired=await make(),unknown=await make({app:'another'}),live=await make({pid:process.pid});
  const fresh=await make({createdAt:Date.now()}),extra=await make(),link=await make(),bad=await make({directory:'stale'});
  await fs.writeFile(path.join(extra,'unrelated'),'keep');
  await fs.unlink(path.join(link,'session.txt'));
  await require('./sns-fixtures').fixtureLink(t,path.join(extra,'unrelated'),path.join(link,'session.txt'));
  const unknownDir=path.join(root,'unknown');
  await fs.mkdir(unknownDir);
  await auth.withJar('synthetic',async file=>{
    const result=await auth.cleanupExpired();
    assert.equal(result.removed,1);
    assert.equal(result.remaining,6);
    await fs.access(file);
    if(process.platform!=='win32'){
      assert.equal((await fs.stat(file)).mode&0o777,0o600);
      assert.equal((await fs.stat(path.dirname(file))).mode&0o777,0o700);
    }
  });
  await auth.drain();
  await assert.rejects(fs.access(expired),{code:'ENOENT'});
  for(const dir of [unknown,live,fresh,extra,link,bad,unknownDir])await fs.access(dir);
  assert.equal(await fs.readFile(path.join(extra,'unrelated'),'utf8'),'keep');
});

test('shutdown aborts a standalone login probe and waits for its jar cleanup',async t=>{
  let file,release,aborted=false;
  const f=await fixture(t,{enumerate:async(a,scope,url,jar,signal)=>{
    signal.throwIfAborted();
    file=jar;
    await new Promise(resolve=>{
      release=resolve;
      signal.addEventListener('abort',()=>{aborted=true;});
    });
    signal.throwIfAborted();
  }});
  f.call('save-account','X','example');
  const probe=f.call('check-login','X');
  await f.until(()=>Boolean(file));
  f.beforeQuit({preventDefault(){}});
  await f.until(()=>aborted);
  assert.equal(f.quits(),0);
  release();
  await probe;
  await f.until(()=>f.quits()===1);
  await assert.rejects(fs.stat(path.dirname(file)),{code:'ENOENT'});
});

if(process.platform==='win32')test('native Windows ACL is private on the namespace, directory and inherited files',async t=>{
  const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'sns-acl-'));
  t.after(()=>fs.rm(tmp,{recursive:true,force:true}));
  const {safeAclDiagnostic,system32}=require('../src/main/sns/windowsAcl');
  const namespace=path.join(tmp,'private');
  const auth=createAuthTemp(namespace,{diagnose:info=>t.diagnostic('ACL '+JSON.stringify(info))});
  const check=[
    "$ErrorActionPreference='Stop'",
    "$t=$env:SNS_TEST_DIR",
    "$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
    "$isDir=[IO.Directory]::Exists($t)",
    "$acl=if($isDir){[IO.Directory]::GetAccessControl($t)}else{[IO.File]::GetAccessControl($t)}",
    "$idType=[Security.Principal.SecurityIdentifier]",
    "$rules=@($acl.GetAccessRules($true,$true,$idType))",
    "$raw=[Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(),0)",
    "$ok=$null -ne $raw.DiscretionaryAcl -and $raw.DiscretionaryAcl.Count -eq $rules.Count -and $rules.Count -gt 0",
    "$aces=[Collections.Generic.List[string]]::new()",
    "foreach($r in $rules){if($r.IdentityReference.Value -ne $sid -or $r.AccessControlType.ToString() -ne 'Allow'){$ok=$false};[void]$aces.Add('{\"sid\":\"'+$r.IdentityReference.Value+'\",\"accessControlType\":\"'+$r.AccessControlType.ToString()+'\",\"isInherited\":'+$r.IsInherited.ToString().ToLowerInvariant()+',\"rights\":\"'+$r.FileSystemRights.ToString()+'\",\"inheritanceFlags\":\"'+$r.InheritanceFlags.ToString()+'\",\"propagationFlags\":\"'+$r.PropagationFlags.ToString()+'\"}')}",
    "$owner=$acl.GetOwner($idType).Value",
    "if($isDir){$ok=$ok -and $acl.AreAccessRulesProtected -and $owner -eq $sid -and $rules.Count -eq 1 -and !$rules[0].IsInherited -and $rules[0].FileSystemRights.ToString() -eq 'FullControl' -and [int]$rules[0].InheritanceFlags -eq 3 -and $rules[0].PropagationFlags.ToString() -eq 'None'}",
    "[Console]::WriteLine(('{\"owner\":\"'+$owner+'\",\"currentUserSid\":\"'+$sid+'\",\"protected\":'+$acl.AreAccessRulesProtected.ToString().ToLowerInvariant()+',\"aceCount\":'+$rules.Count+',\"aces\":['+[string]::Join(',',$aces)+'],\"ok\":'+$ok.ToString().ToLowerInvariant()+'}'))"
  ].join(';');
  await auth.withJar('synthetic',async file=>{
    for(const target of [namespace,path.dirname(file),path.join(path.dirname(file),'owner.json'),file]){
      const result=require('node:child_process').spawnSync(path.join(system32(),'WindowsPowerShell','v1.0','powershell.exe'),
        ['-NoProfile','-NonInteractive','-InputFormat','None','-OutputFormat','Text','-Command',check],
        {env:{...process.env,SNS_TEST_DIR:target},
          windowsHide:true,shell:false,timeout:10000,maxBuffer:65536,encoding:'utf8',stdio:['ignore','pipe','pipe']});
      let info;
      try{info=JSON.parse(result.stdout);}catch{}
      if(result.status!==0 || info?.ok!==true){
        t.diagnostic('ACL '+JSON.stringify(safeAclDiagnostic(info)));
        assert.fail('Windows ACL validation failed');
      }
    }
  });
});

test('shutdown reports unresolved private copies once using safe counts and a translated warning',async t=>{
  const warnings=[];
  t.mock.method(console,'warn',(...args)=>warnings.push(args));
  const f=await fixture(t,{authTemp:{createAuthTemp:()=>({
    cleanupExpired:async()=>({removed:0,remaining:0,refused:0,failed:0}),
    drain:async()=>({removed:0,remaining:1,refused:0,failed:1,path:'fixture-private'})
  })}});
  f.call('language','en');
  f.beforeQuit({preventDefault(){}});
  f.beforeQuit({preventDefault(){}});
  await f.until(()=>f.quits()===1);
  assert.equal(warnings.length,1);
  assert.deepEqual(warnings[0][1],{code:'cleanup',remaining:1,failed:1,refused:0});
  assert.equal(f.dialogs.length,1);
  assert.match(f.dialogs[0].message,/Temporary sign-in data/);
  assert.doesNotMatch(JSON.stringify(f.dialogs),/fixture-private/);
});

test('shutdown waits for asynchronous flush and resets after failure',async()=>{
  const ops=require('../src/main/sns/operations').createOperationCoordinator();
  const pending=Promise.withResolvers();
  const task=ops.shutdown({flush:()=>pending.promise});
  await delay(5);
  const check=assert.rejects(task,/storage/);
  pending.reject(Error('storage'));
  await check;
  assert.equal(ops.quitting,false);
  let saved=false;
  await ops.shutdown({flush:async()=>{saved=true;}});
  assert.equal(saved,true);
});

test('before-quit retains a stopped result after persistent failure and can retry exit',async t=>{
  let release,fail=true;
  const f=await fixture(t,{enumerate:async(a,s,u,j,signal)=>{
    await new Promise(resolve=>{release=resolve;});
    signal.throwIfAborted();
  },beforeSet(key,value){if(fail && key==='accounts' && value[0]?.result?.phase==='stopped')throw Error('storage');}});
  f.call('save-account','X','example',from,null,through);
  f.call('start',null,false);
  await f.until(()=>Boolean(release));
  const event={preventDefault(){}};
  f.beforeQuit(event);
  release();
  await f.until(s=>!s.job && (f.dialogs.length || f.quits()));
  assert.equal(f.quits(),0);
  assert.equal(f.state().operation.kind,'storage-error');
  fail=false;
  f.beforeQuit(event);
  await f.until(()=>f.quits()===1);
  assert.equal(f.state().accounts[0].result.phase,'stopped');
});

test('retry remains reachable when the settings volume also rejects reads during exit',async t=>{
  let offline=false,recovered=false;
  const f=await fixture(t,{enumerate:async()=>({posts:[post],errors:[]}),
    beforeGet(){if(offline)throw Error('storage');},
    beforeSet(key,value){
      if(key==='accounts' && value[0]?.result?.phase==='complete' && !recovered){
        offline=true;
        throw Error('storage');
      }
    }});
  f.call('language','ja');
  f.call('save-account','X','example',from,null,through);
  f.call('start',null,false);
  await f.until(()=>offline);
  assert.equal(f.state().operation.kind,'storage-error');
  f.beforeQuit({preventDefault(){}});
  await f.until(()=>f.dialogs.length);
  assert.match(f.dialogs.at(-1).message,/保存/);
  assert.equal(f.quits(),0);
  offline=false;
  recovered=true;
  await f.call('retry-save');
  assert.equal(f.state().accounts[0].result.phase,'complete');
  assert.equal(f.state().operation.busy,false);
});
