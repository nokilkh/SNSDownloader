const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const {setTimeout:delay}=require('node:timers/promises');
const {createOperationCoordinator,createResultWriter}=require('../src/main/sns/operations');
const {archive}=require('../src/main/sns/archive');
const {fixture,post,from,through}=require('./sns-main-fixture');
const {png}=require('./sns-fixtures');

test('stale run, unrelated account and delayed progress cannot overwrite a terminal result',async()=>{
  const ops=createOperationCoordinator(),account={key:'X:a'};
  let rows=[account],writes=0;
  const {setResult,flushResults}=createResultWriter(ops,{accounts:()=>rows,write:v=>{rows=v;writes++;},emit(){},delay:10});
  const begin=()=>ops.beginOperation('backing-up',{accountKeys:[account.key]});
  const old=begin();
  setResult(account,{phase:'running'},{runId:old.id,immediate:false});
  ops.finishOperation(old.id);
  const run=begin(),runId=run.id;
  flushResults();
  assert.equal(writes,0);
  assert.equal(ops.finishOperation(old.id),false);
  assert.equal(setResult(account,{phase:'running'},{runId:old.id}),false);
  assert.equal(setResult({key:'X:b'},{phase:'running'},{runId}),false);
  setResult(account,{phase:'running'},{runId,immediate:false});
  rows[0]={...account,secUid:'new'};
  setResult(account,{phase:'failed'},{runId,terminal:true});
  assert.equal(setResult(account,{phase:'running'},{runId}),false);
  await delay(25);
  assert.deepEqual(rows,[{...account,secUid:'new',result:{phase:'failed'}}]);
  assert.equal(writes,1);
  ops.finishOperation(runId);
  await run.completion;
});

test('a rejected store write keeps the last sequence for a second flush',()=>{
  const ops=createOperationCoordinator(),account={key:'IG:a'};
  const runId=ops.beginOperation('backing-up',{accountKeys:[account.key]}).id;
  let fail=true,rows=[account];
  const writer=createResultWriter(ops,{accounts:()=>rows,write:value=>{
    if(fail)throw Error('storage');
    rows=value;
  },emit(){}});
  for(const n of [1,2])writer.setResult(account,{n},{runId,immediate:false});
  assert.throws(writer.flushResults,/storage/);
  fail=false;
  writer.flushResults();
  assert.equal(rows[0].result.n,2);
});

test('deleting locks all backup, folder and account entry points until the last Trash call',async t=>{
  let release;
  const f=await fixture(t,{trashItem:()=>new Promise(resolve=>{release=resolve;})});
  f.call('save-account','X','example');
  for(const id of ['1','2'])await archive({...post,id},{root:f.root});
  const receipt=f.selection(await f.call('library'));
  const task=f.call('delete-posts',receipt);
  for(let i=0;i<2;i++){
    await f.until(()=>Boolean(release));
    assert.deepEqual(f.state().operation,{kind:'deleting',busy:true});
    assert.equal(f.state().job,null);
    for(const args of [['start',null,false],['start','X:example',true],['save-account','X','test'],['remove-account','X:example']]){
      assert.throws(()=>f.call(...args),/busy-deleting/);
    }
    await assert.rejects(f.call('folder','root'),/busy-deleting/);
    await assert.rejects(f.call('backup-post',post.url),/busy-deleting/);
    await assert.rejects(f.call('delete-posts',receipt),/busy-deleting/);
    await f.copied();
    assert.match(f.dialogs.at(-1).message,/刪除/);
    release();release=null;
  }
  assert.equal((await task).deleted.length,2);
  assert.equal(f.state().operation.kind,'idle');
});

test('backup and stopping lock deletion and prevent delayed folder selection from committing',async t=>{
  let choose,release;
  const f=await fixture(t,{choose:()=>new Promise(resolve=>{choose=resolve;}),
    enumerate:()=>new Promise(resolve=>{release=()=>resolve({posts:[],errors:[]});})});
  f.call('save-account','X','example',from,null,through);
  const select=f.call('folder','root');
  f.call('start',null,false);
  choose({canceled:false,filePaths:[f.root]});
  await assert.rejects(select,/busy/);
  await f.until(()=>Boolean(release));
  assert.equal(f.state().operation.kind,'backing-up');
  await assert.rejects(f.call('delete-posts',['x']),/busy/);
  f.call('control','stop');
  assert.equal(f.state().operation.kind,'stopping');
  await assert.rejects(f.call('delete-posts',['x']),/busy/);
  assert.throws(()=>f.call('start',null,false),/busy/);
  release();
  await f.until(s=>!s.operation.busy);
  assert.equal(f.state().accounts[0].result.phase,'stopped');
});

for(const code of ['EACCES','ENOSPC','EIO'])test(code+' at initialization records one failure and retains success',async t=>{
  const fail=async()=>{throw Object.assign(Error('fixture'),{code});};
  const f=await fixture(t,code==='EIO'?{archive:{scan:fail}}:{fs:{[code==='EACCES'?'access':'statfs']:fail}});
  f.call('save-account','X','example');
  f.db.get('accounts')[0].result={success:'previous'};
  const r=await f.update();
  assert.equal(r.phase,'failed');
  assert.equal(r.success,'previous');
  assert.deepEqual(r.reasons,['storage']);
  assert.deepEqual(r.counts,{added:0,skipped:0,versions:0,upgraded:0,failed:1,limited:0});
});

test('IG enumeration failure drains started page work before allowing another run',async t=>{
  let release,started=false;
  const f=await fixture(t,{ig:async(a,j,s,o)=>{
    void o.onPage([{...post,platform:'IG',media:[{id:'1',type:'image'}]}]);
    throw Object.assign(Error('storage'),{code:'EIO'});
  },transfer:async(m,file)=>{
    started=true;
    await new Promise(resolve=>{release=resolve;});
    await fs.writeFile(file,png());
    return {quality:'best',ext:'png'};
  }});
  f.call('save-account','IG','example');
  const update=f.update();
  await f.until(()=>started);
  assert.throws(()=>f.call('start',null,false),/busy/);
  release();
  const result=await update;
  assert.equal(result.phase,'partial');
  assert.equal(result.counts.added,1);
  assert.ok(result.reasons.includes('storage'));
});

test('a later account storage failure never rewrites an already completed account',async t=>{
  const f=await fixture(t,{enumerate:async a=>({posts:[a.handle==='example'?post:
    {...post,account:'other',accountId:'44',media:[{id:'1',type:'image'}]}],errors:[]}),
    transfer:async()=>{throw Object.assign(Error('storage'),{code:'ENOSPC'});}});
  for(const handle of ['example','other'])f.call('save-account','X',handle,from,null,through);
  f.call('start',null,false);
  await f.until(s=>!s.job);
  const [first,last]=f.state().accounts;
  assert.equal(first.result.phase,'complete');
  assert.equal(last.result.phase,'failed');
  assert.equal(last.result.postIssues[0].failed,1);
});

test('terminal pending outlives finish, blocks the next run and merges with latest accounts',()=>{
  const ops=createOperationCoordinator(),a={key:'X:a'};
  const runId=ops.beginOperation('backing-up',{accountKeys:[a.key]}).id;
  let rows=[a],fail=true;
  const writer=createResultWriter(ops,{accounts:()=>rows,write:next=>{
    if(fail)throw Error('storage');
    rows=next;
  },emit(){}});
  writer.setResult(a,{phase:'failed',accountId:'12'},{terminal:true,immediate:false,runId});
  assert.throws(writer.flushResults,/storage/);
  ops.finishOperation(runId);
  assert.throws(()=>ops.beginOperation('deleting'),/storage/);
  assert.equal(writer.setResult(a,{phase:'running'},{runId}),false);
  rows=[{key:'IG:b'},{...a,since:'2024-01-01',result:{success:'old'}}];
  fail=false;
  writer.flushResults();
  assert.deepEqual(rows,[{key:'IG:b'},{...a,since:'2024-01-01',accountId:'12',
    result:{success:'old',phase:'failed',accountId:'12'}}]);
  assert.equal(ops.getOperationState().busy,false);
});

test('retry-save persists the accepted terminal result without dispatching more work',async t=>{
  let fail=true,calls=0;
  const f=await fixture(t,{enumerate:async()=>{calls++;return {posts:[post],errors:[]};},
    beforeSet(key,value){if(fail && key==='accounts' && value[0]?.result?.phase==='complete')throw Error('storage');}});
  f.call('save-account','X','example',from,null,through);
  f.call('start',null,false);
  assert.deepEqual(f.db.get('operationV1'),{version:1,kind:'backing-up'});
  await f.until(s=>!s.job);
  assert.equal(f.state().operation.kind,'storage-error');
  assert.throws(()=>f.call('start',null,false),/storage/);
  assert.throws(()=>f.call('retry-save'),/storage/);
  fail=false;
  f.call('retry-save');
  assert.equal(f.state().accounts[0].result.phase,'complete');
  assert.equal(f.state().operation.busy,false);
  assert.equal(f.db.get('operationV1'),null);
  assert.equal(calls,1);
});

test('on-disk operation writes preserve unrelated settings and reject malformed settings without truncation',async t=>{
  const {writeOperationState}=require('../src/main/sns/credentials');
  const f=await fixture(t);
  const store={path:require('node:path').join(f.root,'settings.json')};
  const prior={lang:'ja',root:'fixture',accounts:[{key:'X:example'}]};
  await fs.writeFile(store.path,JSON.stringify(prior));
  const marker={version:1,kind:'deleting'};
  writeOperationState(store,{operationV1:marker});
  assert.deepEqual(JSON.parse(await fs.readFile(store.path)),{...prior,operationV1:marker});
  await fs.writeFile(store.path,'{');
  assert.throws(()=>writeOperationState(store,{operationV1:null}),/storage/);
  assert.equal(await fs.readFile(store.path,'utf8'),'{');
  assert.deepEqual(await fs.readdir(f.root),['settings.json']);
});
