const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const {fixture,post}=require('./sns-main-fixture');
const {archive,scan,trashPostFolders,validateArchiveTarget}=require('../src/main/sns/archive');
const {createSmokeTrash,fixtureLink}=require('./sns-fixtures');

test('desktop batch trash accepts an 8.3 temp alias and leaves only the unselected post',async t=>{
  const f=await fixture(t,{trashItem:folder=>trash.trashItem(folder)});
  const profile=path.join(f.root,'profile-long-name'),short=path.join(f.root,'short-alias');
  await fs.mkdir(profile);
  await fixtureLink(t,profile,short);
  const fixtureDir=path.join(short,'sns-desktop-test');
  const root=path.join(fixtureDir,'SNSDownloader');
  await fs.mkdir(root,{recursive:true});
  f.db.set('root',root);
  // Model an NTFS short name: the JS link walk keeps it, native realpath expands it.
  const sync=require('node:fs'),original=sync.realpathSync;
  t.mock.method(sync,'realpathSync',(file,...args)=>file===fixtureDir?file:original(file,...args));
  const posts=[];
  for(const [platform,id] of [['X','9001'],['IG','9002'],['TikTok','9003']]){
    posts.push((await archive({...post,platform,id,url:null},{root})).record);
  }
  const trash=createSmokeTrash(fixtureDir);
  const page=await f.call('library');
  const ids=page.records.filter(row=>row.platform!=='TikTok').map(row=>row.exportId);
  const deletion=f.call('delete-posts',f.selection(page,ids));
  await f.until(()=>trash.release);
  assert.equal(f.state().operation.kind,'deleting');
  trash.release();
  const result=await deletion;
  assert.deepEqual(result.deleted,ids);
  assert.deepEqual(result.failed,[]);
  const after=await f.call('library-query',{generation:page.generation,filters:{query:'fixture'}});
  assert.deepEqual(after.records.map(row=>row.id),['9003']);
  assert.deepEqual((await scan(root)).map(row=>row.id),['9003']);
});

test('desktop trash refuses a redirected target without blocking the next item',async t=>{
  const f=await fixture(t);
  const root=path.join(f.root,'SNSDownloader');
  await fs.mkdir(root);
  const {record}=await archive(post,{root});
  const outside=path.join(f.root,'SNSDownloader-other'),redirect=path.join(root,'redirect');
  await fs.mkdir(outside);
  await fixtureLink(t,outside,redirect);
  const trash=createSmokeTrash(f.root);
  const refused=trash.trashItem(redirect);
  trash.release();
  await assert.rejects(refused,{code:'ERR_ASSERTION'});
  await fs.access(outside);
  await trash.trashItem(record.folder);
  assert.deepEqual(trash.folders,[record.folder]);
});

async function setup(t,options={}){
  const calls=[];
  const f=await fixture(t,{trashItem:async folder=>{calls.push(folder);},...options});
  const record=(await archive(post,{root:f.root})).record;
  const {folder}=record;
  const meta=path.join(folder,'metadata.json');
  const page=await f.call('library');
  const id=page.records[0].exportId;
  const receipt=f.selection(page);
  assert.ok(id);
  const reject=async()=>{
    const result=await f.call('delete-posts',receipt);
    assert.equal(result.failed[0].reason,'archive-changed');
    assert.deepEqual(result.deleted,[]);
    assert.deepEqual(calls,[]);
  };
  return {...f,folder,meta,id,calls,reject,receipt,page};
}

test('invalid year, month, stamp, ID or conflicting account suffix fail even if scanned at that location',async t=>{
  const f=await setup(t);
  const root=await fs.realpath(f.root);
  const parts=path.relative(root,f.folder).split(path.sep);
  for(const [index,component] of [[2,'1999'],[3,'13'],[3,'01'],[4,'2026-06-15_000001__'+post.id],
    [4,'2026-06-15_000000__8'],[1,'other__991']]){
    const changed=[...parts];changed[index]=component;
    const dest=path.join(root,...changed);
    await fs.mkdir(path.dirname(dest),{recursive:true});
    await fs.rename(f.folder,dest);
    const [record]=await scan(root,{rootGen:1});
    const result=await trashPostFolders(root,[record.snapshot],{expectedRootGen:1,trashItem:()=>assert.fail()});
    assert.equal(result.failed.length,1);
    await fs.rename(dest,f.folder);
  }
});

test('legacy handle, suffix and unknown date are allowed only under the scanned identity and generation',async t=>{
  const f=await fixture(t);
  for(const [id,accountFolder] of [['1','former'],['2','former__17']]){
    await archive({...post,id,date:null},{root:f.root,accountFolder});
  }
  const entries=await scan(f.root,{rootGen:2});
  assert.equal(entries.length,2);
  for(const record of entries){
    await validateArchiveTarget(f.root,record.snapshot,{expectedRootGen:2});
    await assert.rejects(validateArchiveTarget(f.root,record.snapshot,{expectedRootGen:3}),/archive-changed/);
  }
});

for(const field of ['accountId','id','platform','date','text'])test('metadata edit invalidates snapshot for '+field,async t=>{
  const f=await setup(t);
  const data=JSON.parse(await fs.readFile(f.meta));
  data[field]=field==='platform'?'IG':'42';
  await fs.writeFile(f.meta,JSON.stringify(data));
  await f.reject();
});

test('a replaced directory is refused even if its files match the originals',async t=>{
  const f=await setup(t);
  await fs.rename(f.folder,f.folder+'.old');
  await fs.cp(f.folder+'.old',f.folder,{recursive:true,preserveTimestamps:true});
  await f.reject();
});

for(const kind of ['symlink','file','no metadata','metadata symlink','parent symlink'])test('refuse '+kind,async t=>{
  const f=await setup(t);
  const location=kind==='parent symlink'?path.dirname(f.folder):kind.includes('metadata')?f.meta:f.folder;
  await fs.rename(location,location+'.old');
  if(kind.includes('symlink'))await require('./sns-fixtures').fixtureLink(t,location+'.old',location);
  if(kind==='file')await fs.writeFile(location,'ordinary');
  await f.reject();
});

test('switching Library invalidates old random export IDs and rejects renderer paths',async t=>{
  let chosen;
  const f=await setup(t,{choose:async()=>({canceled:false,filePaths:[chosen]})});
  const again=await f.call('library');
  const next=again.records[0].exportId;
  assert.notEqual(next,f.id);
  const receipt=f.selection(again,[next]);
  chosen=path.join(f.root,'other');
  await fs.mkdir(chosen);
  await f.call('folder','library');
  await assert.rejects(f.call('delete-posts',receipt),/expired/);
  await assert.rejects(f.call('delete-posts',[next,f.folder]),/expired/);
  assert.deepEqual(f.calls,[]);
  await fs.access(f.meta);
});

test('Trash failure retains the original files with no permanent fallback',async t=>{
  const f=await setup(t,{trashItem:async()=>{throw Error('trash failed');}});
  const before=await fs.readFile(f.meta);
  const result=await f.call('delete-posts',f.receipt);
  assert.deepEqual(result.failed,[{id:f.id,reason:'trash-failed'}]);
  assert.deepEqual(await fs.readFile(f.meta),before);
  assert.equal(f.state().operation.busy,false);
});

test('raw IDs, incomplete or changed receipts, cancellation and query changes never reach Trash',async t=>{
  const f=await setup(t);
  const {receipt,page}=f;
  for(const invalid of [[f.id],{},null,...['count','generation','queryId','selectionId'].map(k=>({...receipt,[k]:'changed'}))]){
    await assert.rejects(f.call('delete-posts',invalid),/selection-expired/);
    assert.equal(f.calls.length,0);
  }
  assert.equal(f.call('library-cancel-selection',receipt),true);
  await assert.rejects(f.call('delete-posts',receipt),/selection-expired/);
  for(const filters of [{oldest:true},{query:'other'}]){
    const current=f.selection(page);
    Object.assign(page,await f.call('library-query',{generation:page.generation,filters}));
    await assert.rejects(f.call('delete-posts',current),/selection-expired/);
  }
  assert.equal(f.calls.length,0);
});

test('late cancellation cannot invalidate a newer receipt and replay cannot dispatch a second trash call',async t=>{
  const f=await setup(t);
  const receipt=f.selection(f.page);
  assert.equal(f.call('library-cancel-selection',f.receipt),false);
  const task=f.call('delete-posts',{...receipt,single:{exportId:'foreign'},ids:['wrong']});
  await assert.rejects(f.call('delete-posts',receipt),/busy-deleting/);
  assert.deepEqual((await task).deleted,[f.id]);
  assert.equal(f.calls.length,1);
  f.calls.length=0;
  await assert.rejects(f.call('delete-posts',receipt),/expired/);
  assert.equal(f.calls.length,0);
});

const {readCoverage,calendarDay,coverageIdentity}=require('../src/main/sns/coverage');
const identityOf=async folder=>{
  const real=await fs.realpath(folder),{dev,ino}=await fs.stat(real);
  return {real,dev,ino};
};
const date=calendarDay(Date.parse(post.date));
const account={key:'X:renamed',platform:'X',handle:'renamed',accountId:post.accountId,result:{phase:'complete'}};
const covered=()=>({version:1,accountId:post.accountId,verifiedRange:{since:null},scopes:{posts:{state:'verified'}},
  xHistory:{complete:[[date-3,date+4]],searched:[[date-3,date+4]]},pending:[]});

test('partial deletion reopens only deleted and missing HK dates on the browsed root for all known handles',async t=>{
  const f=await fixture(t,{trashItem:async folder=>{if(folder.endsWith('__3'))throw Error('trash-failed');}});
  const library=path.join(f.root,'other');
  await fs.mkdir(library);
  f.db.set('library',library);
  f.db.set('accounts',[account]);
  const real=await identityOf(library),other=await identityOf(f.root);
  const key=(root,handle='renamed')=>'backupCoverageV1.'+coverageIdentity(root,{key:'X:'+handle},post.accountId);
  for(const handle of ['renamed','former','example'])f.db.set(key(real,handle),covered());
  f.db.set(key(other),covered());
  const folders=[];
  for(const [id,stamp] of [['1','14T15:59:59'],['2','14T16:00:00'],['3','15T16:00:00'],['4','14T16:00:01']]){
    const saved=await archive({...post,id,date:'2026-06-'+stamp+'Z'},{root:library,accountFolder:'former__17'});
    folders.push(saved.record.folder);
  }
  const page=await f.call('library');
  const [record]=await scan(library,{rootGen:4});
  assert.equal(record.snapshot.account,post.account);
  assert.equal(record.snapshot.calendarDay,date+1);
  assert.equal(Object.keys(record).includes('snapshot'),false);
  await fs.rename(folders[0],folders[0]+'.away');
  const result=await f.call('delete-posts',f.selection(page));
  assert.deepEqual([result.deleted.length,result.missing.length,result.failed.length],[2,1,1]);
  for(const handle of ['renamed','former','example']){
    const value=f.db.get(key(real,handle));
    assert.deepEqual(value.xHistory,{complete:[[date-3,date-1],[date+1,date+4]],searched:[[date-3,date+4]]});
    assert.equal(value.verifiedRange,null);
    assert.equal(value.scopes.posts,undefined);
  }
  assert.deepEqual(f.db.get(key(other)),covered());
  assert.deepEqual(f.db.get('accounts'),[account]);
});

test('failure to save the deletion intent stops Trash, failed Trash leaves coverage untouched',async t=>{
  let fail=true,calls=0;
  const f=await setup(t,{beforeSet(key){if(fail && key==='coverageInvalidationV1')throw Error('storage');},
    trashItem:async()=>{calls++;throw Error('failed');}});
  const key='backupCoverageV1.'+coverageIdentity(await identityOf(f.root),account,post.accountId);
  f.db.set(key,covered());
  f.db.set('accounts',[account]);
  await assert.rejects(f.call('delete-posts',f.receipt),/storage/);
  assert.equal(calls,0);
  fail=false;
  const result=await f.call('delete-posts',f.selection(await f.call('library')));
  assert.equal(result.failed.length,1);
  assert.deepEqual(f.db.get(key),covered());
  assert.deepEqual(f.db.get('accounts'),[account]);
});

test('post-Trash write failure remains visible, masks old coverage and recovers on boot',async t=>{
  const options={failCoverage:true,trashItem:async()=>{}};
  const f=await fixture(t,options);
  await archive(post,{root:f.root});
  const root=await identityOf(f.root),key='backupCoverageV1.'+coverageIdentity(root,account,post.accountId);
  f.db.set('accounts',[account]);
  f.db.set(key,covered());
  await assert.rejects(f.call('delete-posts',f.selection(await f.call('library'))),/storage/);
  assert.equal(f.state().operation.kind,'storage-error');
  assert.ok(f.db.get('coverageInvalidationV1'));
  const expected=[[date-3,date],[date+1,date+4]];
  assert.deepEqual(readCoverage(f.db,root,account,post.accountId).value.xHistory.complete,expected);
  options.failCoverage=false;
  f.boot();
  await f.until(()=>!f.db.get('coverageInvalidationV1'));
  assert.deepEqual(f.db.get(key).xHistory.complete,expected);
  assert.equal(f.state().accounts[0].result.rangeChanged,true);
});

test('crash during a batch recovers only absent folders and preserves unprocessed dates',async t=>{
  let intent;
  const f=await fixture(t,{trashItem:async folder=>{
    intent??=structuredClone(f.db.get('coverageInvalidationV1'));
    if(folder.endsWith('__2'))await fs.rename(folder,path.join(f.root,'trashed'));
    else throw Error('failed');
  }});
  f.db.set('accounts',[account]);
  const root=await identityOf(f.root),key='backupCoverageV1.'+coverageIdentity(root,account,post.accountId);
  f.db.set(key,covered());
  for(const [id,stamp] of [['1','14T15:59:59'],['2','14T16:00:00']]){
    await archive({...post,id,date:'2026-06-'+stamp+'Z'},{root:f.root});
  }
  await f.call('delete-posts',f.selection(await f.call('library')));
  assert.ok(intent);
  assert.ok(!JSON.stringify(intent).includes(f.root));
  f.db.set('coverageInvalidationV1',intent);
  f.db.set(key,covered());
  f.boot();
  await f.until(()=>!f.db.get('coverageInvalidationV1'));
  assert.deepEqual(f.db.get(key).xHistory.complete,[[date-3,date],[date+1,date+4]]);
});
