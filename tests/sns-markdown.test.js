const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const {fixture,post}=require('./sns-main-fixture');
const {png}=require('./sns-fixtures');
const {archive,scan,repairMarkdown,commitArchiveRecord,markdownDigest}=require('../src/main/sns/archive');
const text='  🎵日本語\r\n<img src="//outside">\n```\n[ref]: https://example.org\n![x][ref]\n<https://example.org>\n  ';
const alt='*photo*\r\n``````\n[click](javascript:example)';
const literal='```';
const read=file=>fs.readFile(file,'utf8');
const differences=async folder=>(await fs.readdir(folder)).filter(name=>name.startsWith('index-difference-'));

test('literal fences outgrow input, preserving exact text and ALT and only controlled links',async t=>{
  const f=await fixture(t);
  const input={...post,text,url:post.url+'?tracking=1',media:[{type:'image',id:'1',alt,altState:'present'}]};
  const {record}=await archive(input,{root:f.root,transfer:async(_,file)=>{
    await fs.writeFile(file,png());return {ext:'png',quality:'best'};
  }});
  const metadata=JSON.parse(await read(path.join(record.folder,'metadata.json')));
  const md=await read(path.join(record.folder,'index.md'));
  assert.equal(metadata.text,text);
  assert.equal(metadata.media[0].alt,alt);
  assert.equal(metadata.markdownVersion,2);
  assert.equal(markdownDigest(md),metadata.markdownSha256);
  assert.ok(md.includes('\n````\n'+text+'\n````\n'));
  assert.ok(md.includes('\n```````\n'+alt+'\n```````\n'));
  assert.ok(md.includes('![圖片]('+metadata.media[0].file+')'));
  assert.ok(md.includes(post.url));
  assert.doesNotMatch(md,/tracking/);
});

test('headings, dates, URLs and relative links are independently constrained',()=>{
  const {renderMarkdownV2,renderLiteralBlock}=require('../src/main/sns/archiveMarkdown');
  assert.equal(renderLiteralBlock(''),literal+'\n\n'+literal);
  const md=renderMarkdownV2({...post,account:'a\n<img>',id:'[bad]',date:'today\n[bad]',
    url:'https://example.org/',media:[{file:'media-0000000000000000.svg',type:'image'}]});
  assert.doesNotMatch(md,/img|bad|today|example\.org|\.svg/);
  for(const url of ['https://x.com/else/status/'+post.id,'https://x.com/example/status/1','https://www.instagram.com/p/B/']){
    assert.doesNotMatch(renderMarkdownV2({...post,url}),/https:/);
  }
});

for(const version of [1,undefined])test('known legacy projection upgrades once, keeping observed, revisions and mtimes '+version,async t=>{
  const f=await fixture(t);
  const input={...post,text};
  const {record}=await archive(input,{root:f.root});
  const md=path.join(record.folder,'index.md'),meta=path.join(record.folder,'metadata.json');
  const before=JSON.parse(await read(meta));
  before.observed='2020-01-01T00:00:00Z';
  before.markdownVersion=version;
  const v1='# example · '+post.id+'\n\n**Sender**: @example\n**Date**: '+post.date+'\n**Source**: '+post.url+'\n\n---\n\n'+text+'\n';
  before.markdownSha256=version?markdownDigest(v1):undefined;
  await fs.writeFile(meta,JSON.stringify(before));
  await fs.writeFile(md,v1);
  const [previous]=await scan(f.root);
  await assert.rejects(commitArchiveRecord(record.folder,{...previous},{markdownOnly:true}),/archive-inconsistent/);
  const updated=await archive(input,{root:f.root,previous});
  const stored=JSON.parse(await read(meta));
  assert.equal(stored.markdownVersion,2);
  assert.equal(stored.observed,before.observed);
  assert.deepEqual(stored.versions,[]);
  assert.equal(updated.counts.versions,0);
  assert.deepEqual(await differences(record.folder),[]);
  const times=()=>Promise.all([meta,md].map(async file=>(await fs.stat(file)).mtimeMs));
  const initial=await times();
  await archive(input,{root:f.root});
  assert.deepEqual(await times(),initial);
});

test('forged metadata digest cannot suppress a difference backup and source changes stop a repair',async t=>{
  const f=await fixture(t);
  const {record}=await archive(post,{root:f.root});
  const md=path.join(record.folder,'index.md'),meta=path.join(record.folder,'metadata.json');
  const data=JSON.parse(await read(meta));
  const notes='hand edited';
  data.markdownSha256=markdownDigest(notes);
  await fs.writeFile(meta,JSON.stringify(data));
  await fs.writeFile(md,notes);
  await repairMarkdown(record.folder,data);
  const [copy]=await differences(record.folder);
  assert.equal(await read(path.join(record.folder,copy)),notes);
  await fs.writeFile(md,notes);
  const fsAdapter={copyFile:async(...args)=>{
    await fs.copyFile(...args);
    await fs.writeFile(md,'later edit');
  }};
  await assert.rejects(archive(post,{root:f.root,fsAdapter}),/archive-inconsistent/);
  assert.equal(await read(md),'later edit');
});
