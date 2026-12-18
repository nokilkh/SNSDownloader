const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {png}=require('./sns-fixtures');

const date='2026-01-31T16:00:00Z';
const post={platform:'X',account:'example',accountId:'21',id:'12345678901234567890',kind:'post',
  date,text:'original',media:[]};
async function fixture(t){
  const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'sns-phase2-')));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const transfer=async(_item,file)=>{
    await fs.writeFile(file,png());
    return {quality:'best',ext:'png',width:1,height:1};
  };
  return {root,signal:new AbortController().signal,transfer};
}

const {archive,scan,checkMarkdown,renderArchiveMarkdown,markdownDigest}=require('../src/main/sns/archive');
const md=record=>path.join(record.folder,'index.md');
const meta=record=>path.join(record.folder,'metadata.json');
const read=file=>fs.readFile(file,'utf8');
const fail=code=>{throw Object.assign(Error('injected'),{code});};
const failRename=name=>({rename:(source,target)=>path.basename(target)===name?fail('EIO'):fs.rename(source,target)});

test('second rename fails, committed JSON repairs stale MD without repeating the revision',async t=>{
  const options=await fixture(t);
  const {record}=await archive(post,options);
  const revision={...post,text:'修訂\n🎥'};
  const old=await read(md(record));
  await assert.rejects(archive(revision,{...options,previous:record,fsAdapter:failRename('index.md')}),{code:'archive-inconsistent'});
  assert.equal(await read(md(record)),old);
  const disk=JSON.parse(await read(meta(record)));
  assert.equal(disk.text,revision.text);
  assert.equal(disk.markdownSha256,markdownDigest(renderArchiveMarkdown(disk)));
  const before=(await fs.stat(meta(record))).mtimeMs;
  const repaired=await archive(revision,{...options,previous:record});
  assert.equal(repaired.counts.versions,0);
  assert.equal(repaired.record.versions.length,1);
  assert.equal((await fs.stat(meta(record))).mtimeMs,before);
  assert.ok(await checkMarkdown(record.folder,repaired.record));
  const files=await fs.readdir(record.folder);
  assert.ok(!files.some(name=>name.endsWith('.part')));
  assert.equal(await read(path.join(record.folder,files.find(name=>name.startsWith('index-difference-')))),old);
});

test('missing Markdown regenerates, identical content and retry preserve both mtimes',async t=>{
  const options=await fixture(t);
  const {record}=await archive(post,options);
  await fs.unlink(md(record));
  const result=await archive(post,options);
  assert.equal(await read(md(record)),renderArchiveMarkdown(result.record));
  const times=()=>Promise.all([md(record),meta(record)].map(async file=>(await fs.stat(file)).mtimeMs));
  const before=await times();
  await new Promise(resolve=>setTimeout(resolve,25));
  await archive(post,{...options,retry:true});
  assert.deepEqual(await times(),before);
});

test('manual and truncated edits are preserved, failed copy prevents either replacement',async t=>{
  const options=await fixture(t);
  const {record}=await archive(post,options);
  const before=await read(meta(record));
  const custom='user notes\n';
  await fs.writeFile(md(record),custom);
  await assert.rejects(archive({...post,text:'updated'},{...options,fsAdapter:{copyFile:()=>fail('ENOSPC')}}),
    {code:'archive-inconsistent'});
  assert.equal(await read(meta(record)),before);
  assert.equal(await read(md(record)),custom);
  for(const value of [custom,'# ex']){
    await fs.writeFile(md(record),value);
    assert.equal((await archive(post,options)).counts.versions,0);
    const files=(await fs.readdir(record.folder)).filter(name=>name.startsWith('index-difference-'));
    assert.ok((await Promise.all(files.map(name=>read(path.join(record.folder,name))))).includes(value));
  }
});

test('a corrupt metadata file cannot be replaced even with a valid cached previous record',async t=>{
  const options=await fixture(t);
  const {record}=await archive(post,options);
  for(const data of ['{','null','{"schema":1,"media":{}}']){
    await fs.writeFile(meta(record),data);
    for(const previous of [undefined,record]){
      await assert.rejects(archive(post,{...options,previous}),{code:'archive-inconsistent'});
      assert.equal(await read(meta(record)),data);
    }
  }
});

test('legacy schema 1 is read without rewriting and gains optional fields on manual update',async t=>{
  const options=await fixture(t);
  const original={...post,text:'',expected:2};
  const {record}=await archive(original,options);
  const legacy=JSON.parse(await read(meta(record)));
  for(const key of ['textState','expected','markdownSha256','markdownVersion'])delete legacy[key];
  legacy.versions=[{text:'legacy',media:[]}];
  await fs.writeFile(meta(record),JSON.stringify(legacy));
  const [previous]=await scan(options.root);
  assert.equal(previous.textState,'unknown');
  assert.equal(previous.expected,2);
  assert.deepEqual(JSON.parse(await read(meta(record))),legacy);
  const result=await archive(post,{...options,previous});
  assert.equal(result.counts.versions,0);
  assert.equal(result.record.missing,2);
  assert.deepEqual(result.record.versions,legacy.versions);
  assert.equal(result.record.schema,1);
  assert.equal(result.record.markdownVersion,2);
});

async function unknown(t){
  const options=await fixture(t);
  const item={...post,media:[{id:'photo',type:'image'}]};
  const {record}=await archive({...item,date:null},{...options,accountFolder:'example__21'});
  const target=path.join(options.root,'X','example__21','2026','02','2026-02-01_000000__'+item.id);
  return {item,previous:record,target,options:{...options,previous:record,transfer:()=>assert.fail('unnecessary download')}};
}

test('unknown date moves the whole folder across a Hong Kong month boundary and retains the account suffix',async t=>{
  const {item,previous,target,options}=await unknown(t);
  const saved=await archive(item,options);
  assert.equal(saved.record.folder,target);
  assert.equal(saved.counts.skipped,1);
  await assert.rejects(fs.stat(previous.folder),{code:'ENOENT'});
  assert.deepEqual(await fs.readFile(path.join(target,previous.media[0].file)),png());
  assert.ok(await checkMarkdown(target,saved.record));
  assert.equal((await scan(options.root)).length,1);
});

for(const failure of ['existing','symlink','EXDEV','identity','other root']){
  test('date recovery refuses '+failure+' without losing the source',async t=>{
    const {item,previous,target,options}=await unknown(t);
    if(failure==='existing')await fs.mkdir(target,{recursive:true});
    if(failure==='symlink')await require('./sns-fixtures').fixtureLink(t,options.root,path.dirname(path.dirname(target)));
    if(failure==='EXDEV')options.fsAdapter={rename:()=>fail('EXDEV')};
    if(failure==='identity')item.accountId='99';
    if(failure==='other root')options.root=(await fixture(t)).root;
    const before=await read(meta(previous));
    await assert.rejects(archive(item,options),{code:'archive-conflict'});
    assert.equal(await read(meta(previous)),before);
    assert.deepEqual(await fs.readFile(path.join(previous.folder,previous.media[0].file)),png());
    if(failure==='existing')assert.deepEqual(await fs.readdir(target),[]);
  });
}

test('rescan after folder rename and interrupted JSON commit repairs the moved record',async t=>{
  const {item,target,options}=await unknown(t);
  await assert.rejects(archive(item,{...options,fsAdapter:failRename('metadata.json')}),{code:'archive-inconsistent'});
  const [previous]=await scan(options.root);
  assert.equal(previous.folder,target);
  const result=await archive(item,{...options,previous});
  assert.equal(result.record.date,date);
  assert.equal(result.record.folder,target);
  assert.equal(result.counts.skipped,1);
  assert.equal(result.counts.versions,0);
  assert.ok(await checkMarkdown(target,result.record));
});

test('a completed move recovers the HK timestamp locally even when the next response has no date',async t=>{
  const {item,target,options}=await unknown(t);
  await assert.rejects(archive(item,{...options,fsAdapter:failRename('metadata.json')}),{code:'archive-inconsistent'});
  const [previous]=await scan(options.root);
  const result=await archive({...item,date:null},{...options,previous});
  assert.equal(Date.parse(result.record.date),Date.parse(date));
  assert.equal(result.record.folder,target);
  assert.ok(await checkMarkdown(target,result.record));
});

test('an impossible date cannot trigger a move',async t=>{
  const {item,previous,options}=await unknown(t);
  const result=await archive({...item,date:'2026-02-30T12:00:00Z'},options);
  assert.equal(result.record.folder,previous.folder);
  assert.equal(result.record.date,null);
});

test('abort before JSON commit keeps old data and removes both staged files',async t=>{
  const options=await fixture(t);
  const {record}=await archive(post,options);
  const controller=new AbortController();
  const open=async (...args)=>{
    const handle=await fs.open(...args);
    if(args[0].includes('index.md.'))controller.abort();
    return handle;
  };
  await assert.rejects(archive({...post,text:'changed'},{...options,signal:controller.signal,fsAdapter:{open}}),{name:'AbortError'});
  assert.deepEqual((await fs.readdir(record.folder)).sort(),['index.md','metadata.json']);
  assert.equal(JSON.parse(await read(meta(record))).text,'original');
});

test('a compact index preserves all prior revisions through inspection and repair',async t=>{
  const {archive,scan,inspectSavedRecord}=require('../src/main/sns/archive');
  const options=await fixture(t);
  const first=await archive(post,options);
  const second=await archive({...post,text:'edited'},{...options,previous:first.record});
  const metadata=JSON.parse(await fs.readFile(meta(second.record)));
  delete metadata.markdownVersion;
  await fs.writeFile(meta(second.record),JSON.stringify(metadata));
  const [compact]=await scan(options.root,{omitVersions:true});
  assert.equal(compact.versionCount,1);
  assert.equal(compact.versions,undefined);
  const real=await fs.realpath(options.root);
  const {dev,ino}=await fs.stat(real);
  await inspectSavedRecord(compact,{root:{real,dev,ino},signal:new AbortController().signal});
  assert.equal(compact.versions,undefined);
  const [saved]=await scan(real);
  assert.equal(saved.markdownVersion,2);
  assert.deepEqual(saved.versions,metadata.versions);
  assert.equal(saved.versionCount,undefined);
});
