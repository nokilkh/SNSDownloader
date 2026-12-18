const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const {archive,scan}=require('../src/main/sns/archive');
const {fixture,post}=require('./sns-main-fixture');
const {createLibraryIndex}=require('../src/main/sns/library');

const image={id:'photo-1',type:'image',file:'media-0123456789abcdef.png',alt:'説明',altState:'present'};
const old={...post,schema:1,date:null,media:[image],expected:1,versions:[{text:'before',media:[image]}]};
const validate=value=>require('../src/main/sns/recordSchema').validateRecord(value);

test('legacy schema 1 accepts undated revisions sharing a file without quality or digest',()=>{
  const result=validate(old);
  assert.equal(result.status,'repairable');
  assert.equal(result.record.textState,'present');
  assert.deepEqual(result.record.versions,old.versions);
  assert.equal(validate({...old,schema:2}).status,'unsupported');
  assert.equal(validate({...old,markdownVersion:9}).status,'unsupported');
  assert.equal(validate({...old,media:[{...image,bytes:8}],versions:[{text:'old',media:[{...image,bytes:9}]}]}).status,'corrupt');
});

test('invalid schema, identity, field states and media evidence are rejected across all revisions',()=>{
  const fields=[{schema:'1'},{platform:'Test'},{account:'../a'},{accountId:12},{id:'-1'},{date:'2026-02-30'},
    {text:7},{textState:'empty'},{contentMissing:'yes'},{missing:-1},{expected:1.5},{versions:[null]},
    {versions:[{text:{},media:[]}]},{versions:[{text:'ok',media:[{...image,id:7}]}]},
    {media:[image,image]},{memberships:[{id:'../1',title:'a'}]},{memberships:[{id:'12',title:[]}]}];
  for(const bad of fields)assert.equal(validate({...old,...bad}).status,'corrupt',Object.keys(bad)[0]);
  for(const patch of [{file:'media-0123456789abcdef.html'},{file:'../a'},{type:'video'},{id:''},
    {bytes:-1},{bytes:2**53},{sha256:'not-a-digest'},{width:-2},{height:1.2},{sourceWidth:'1'},
    {alt:1},{altState:'na'},{quality:'original'},{integrity:'yes'},{integrityVersion:-1},
    {order:-1},{source:'outside'},{variantVerified:1},{hasAudio:5},{expectedAudio:'yes'},{fps:-1},
    {videoEvidence:'bad'},{toolEvidence:{}},{sourceFps:-1},{sourceBitrate:'1'},{toolMismatch:1},
    {videoEvidenceVersion:'2'},{videoEvidenceVersion:0}]){
    assert.equal(validate({...old,media:[{...image,...patch}]}).status,'corrupt',Object.keys(patch)[0]);
  }
});

test('Library counts missing metadata, broken JSON, unsupported and oversized files before omitting history',async t=>{
  const f=await fixture(t);
  const records=[];
  for(let i=1;i<=6;i++)records.push((await archive({...post,id:String(i)},{root:f.root})).record);
  const files=records.map(record=>path.join(record.folder,'metadata.json'));
  await fs.unlink(files[0]);
  await fs.writeFile(files[1],'{');
  await fs.writeFile(files[2],JSON.stringify({...old,schema:2}));
  await fs.truncate(files[3],32*1024*1024+1);
  await fs.writeFile(files[4],JSON.stringify({...records[4],versions:[{media:[null]}]}));
  const page=await f.call('library');
  assert.equal(page.total,1);
  assert.deepEqual(page.issues,{corrupt:3,unsupported:1,missing:1,unavailable:0});
  assert.equal((await scan(f.root,{omitVersions:true})).length,1);
  for(const i of [1,2,4]){
    const before=await fs.readFile(files[i]);
    await assert.rejects(archive({...post,id:String(i+1)},{root:f.root}),/archive-inconsistent/);
    assert.deepEqual(await fs.readFile(files[i]),before);
  }
  await fs.unlink(files[5]);
  const empty=await f.call('library');
  assert.equal(empty.total,0);
  assert.equal(empty.issues.missing,2);
});

test('unavailable subtrees and missing media are reported and unknown fields stay out of IPC',async t=>{
  const f=await fixture(t);
  const {record}=await archive(post,{root:f.root});
  const meta=path.join(record.folder,'metadata.json');
  const raw={...old,date:post.date,url:'https://x.com/else/status/'+post.id,custom:'privateField',
    media:[{...image,custom:'privateField',href:'privateField',available:true}]};
  await fs.writeFile(meta,JSON.stringify(raw));
  const {records,generation,issues}=await f.call('library');
  assert.equal(issues.missing,1);
  const detail=await f.call('library-detail',{generation,exportId:records[0].exportId});
  assert.equal(detail.current.url,null);
  assert.equal(detail.selectedVersion.media[0].available,false);
  assert.equal(detail.selectedVersion.media[0].href,undefined);
  assert.doesNotMatch(JSON.stringify(detail),/privateField/);
  assert.equal((await scan(f.root))[0].custom,'privateField');
  const index=await createLibraryIndex(f.root,{read:async(root,{onIssue})=>{
    onIssue({kind:'unavailable'});return [];
  }});
  assert.equal(index.summary().issues.unavailable,1);
});

test('invalid UTF-8 is not repaired by replacing bytes when the JSON structure still parses',async t=>{
  const f=await fixture(t);
  const {record}=await archive(post,{root:f.root});
  const file=path.join(record.folder,'metadata.json');
  const bad=await fs.readFile(file);
  bad[bad.indexOf(post.text)]=255;
  await fs.writeFile(file,bad);
  const page=await f.call('library');
  assert.equal(page.total,0);
  assert.equal(page.issues.corrupt,1);
  await assert.rejects(archive(post,{root:f.root}),/archive-inconsistent/);
  assert.deepEqual(await fs.readFile(file),bad);
});

test('file type, version integrity and old unknown-date values stay consistent',()=>{
  assert.equal(validate({...old,date:'unknown-date'}).status,'repairable');
  assert.equal(validate({...old,media:[{...image,file:'media-0123456789abcdef.mp4'}]}).status,'corrupt');
  assert.equal(validate({...old,media:[{...image,sha256:'A'.repeat(64)}],
    versions:[{media:[{...image,sha256:'b'.repeat(64)}]}]}).status,'corrupt');
  assert.equal(validate({...old,versions:[{media:[{...image,integrity:'bad'}]}]}).status,'corrupt');
});
