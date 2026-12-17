const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const {fixture,post}=require('./sns-main-fixture');
const {archive,scan,trashPostFolders,validateArchiveTarget}=require('../src/main/sns/archive');

async function setup(t,options={}){
  const calls=[];
  const f=await fixture(t,{trashItem:async folder=>{calls.push(folder);},...options});
  const record=(await archive(post,{root:f.root})).record;
  const {folder}=record;
  const meta=path.join(folder,'metadata.json');
  const {records}=await f.call('library');
  const id=records[0].exportId;
  assert.ok(id);
  const reject=async()=>{
    const result=await f.call('delete-posts',[id]);
    assert.equal(result.failed[0].reason,'archive-changed');
    assert.deepEqual(result.deleted,[]);
    assert.deepEqual(calls,[]);
  };
  return {...f,folder,meta,id,calls,reject};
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
  chosen=path.join(f.root,'other');
  await fs.mkdir(chosen);
  await f.call('folder','library');
  const result=await f.call('delete-posts',[next,f.folder]);
  assert.equal(result.failed.length,2);
  assert.deepEqual(f.calls,[]);
  await fs.access(f.meta);
});

test('Trash failure retains the original files with no permanent fallback',async t=>{
  const f=await setup(t,{trashItem:async()=>{throw Error('trash failed');}});
  const before=await fs.readFile(f.meta);
  const result=await f.call('delete-posts',[f.id]);
  assert.deepEqual(result.failed,[{id:f.id,reason:'trash-failed'}]);
  assert.deepEqual(await fs.readFile(f.meta),before);
  assert.equal(f.state().operation.busy,false);
});
