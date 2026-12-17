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
  const {records}=await f.call('library');
  const task=f.call('delete-posts',records.map(p=>p.exportId));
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
  const auth=createAuthTemp(root);
  const make=async patch=>{
    const id='work-'+randomUUID(),dir=path.join(root,id);
    await fs.mkdir(dir,{mode:0o700});
    const stat=await fs.lstat(dir);
    const owner={app:'sns-downloader-v1',id,directory:[stat.dev,stat.ino,stat.birthtimeMs].join(':'),
      pid:2147483646,createdAt:Date.now()-2*86400000,...patch};
    await fs.writeFile(path.join(dir,'owner.json'),JSON.stringify(owner),{mode:0o600});
    return dir;
  };
  const expired=await make(),unknown=await make({app:'another'}),live=await make({pid:process.pid});
  const fresh=await make({createdAt:Date.now()}),extra=await make(),link=await make(),bad=await make({directory:'stale'});
  await fs.writeFile(path.join(extra,'unrelated'),'keep');
  await require('./sns-fixtures').fixtureLink(t,path.join(extra,'unrelated'),path.join(link,'session.txt'));
  const unknownDir=path.join(root,'unknown');
  await fs.mkdir(unknownDir);
  await auth.withJar('synthetic',async file=>{
    await auth.cleanupExpired();
    await fs.access(file);
    if(process.platform!=='win32'){
      assert.equal((await fs.stat(file)).mode&0o777,0o600);
      assert.equal((await fs.stat(path.dirname(file))).mode&0o777,0o700);
    }else{
      const check=[
        "$ErrorActionPreference='Stop'",
        "$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
        "$acl=Get-Acl -LiteralPath $env:SNS_TEST_DIR",
        "$rules=$acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])",
        "if (!$acl.AreAccessRulesProtected -or $rules.Count -ne 1 -or $rules[0].IdentityReference.Value -ne $sid -or $rules[0].AccessControlType -ne 'Allow') {exit 1}"
      ].join(';');
      require('node:child_process').execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',check],
        {env:{...process.env,SNS_TEST_DIR:path.dirname(file)},timeout:10000,stdio:'ignore'});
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
