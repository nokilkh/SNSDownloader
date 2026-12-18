const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const {createHash}=require('node:crypto');
const {fixture,post}=require('./sns-main-fixture');
const {png,sample,fixtureLink}=require('./sns-fixtures');
const {archive}=require('../src/main/sns/archive');
const {loginSnapshot}=require('../src/main/sns/login');
const sha=data=>createHash('sha256').update(data).digest('hex');
const outside=async t=>{
  const folder=await fs.mkdtemp(path.join(os.tmpdir(),'sns-export-'));
  t.after(()=>fs.rm(folder,{recursive:true,force:true}));
  return fs.realpath(folder);
};

async function mediaFixture(t,{video=false,options={}}={}){
  const output=await outside(t),bytes=video?sample():png();
  const f=await fixture(t,{choose:()=>({filePaths:[output]}),save:()=>({filePath:path.join(output,'one.png')}),
    net:{fetch(){throw Error('unexpected network transport');}},...options});
  const {record}=await archive({...post,media:[{id:'1',type:video?'video':'image'}]},{root:f.root,transfer:async(_,file)=>{
    await fs.writeFile(file,bytes);
    return {ext:video?'mp4':'png',quality:'best'};
  }});
  const folder=record.folder,file=record.media[0].file;
  const meta=path.join(folder,'metadata.json'),source=path.join(folder,file);
  const edit=async mutate=>{
    const value=JSON.parse(await fs.readFile(meta));
    mutate(value);
    await fs.writeFile(meta,JSON.stringify(value));
  };
  const get=async()=>{
    const page=await f.call('library');
    return page.records[0];
  };
  return {...f,get,edit,output,bytes,folder,meta,source,file};
}

test('cookie selection rejects links, excessive length and swapped identity before any login probe',async t=>{
  for(const mode of ['symlink','hardlink','oversized','replaced','changed-during-read']){
    let probes=0;
    const io={open:async(name,flags)=>{
      if(mode==='replaced'){
        await fs.rename(name,name+'.old');
        await fs.copyFile(name+'.old',name);
      }
      const handle=await fs.open(name,flags);
      if(mode==='changed-during-read'){
        const read=handle.read.bind(handle);
        handle.read=async(...args)=>{
          const result=await read(...args);
          await fs.rename(name,name+'.old');
          await fs.copyFile(name+'.old',name);
          return result;
        };
      }
      return handle;
    }};
    const f=await fixture(t,{choose:()=>({filePaths:[file]}),fs:io,
      ig:async()=>{probes++;return {posts:[],errors:[]};}});
    f.call('save-account','IG','example');
    const file=path.join(f.root,'choice.txt'),input=file+'.fixture';
    const content=loginSnapshot(['sessionid','csrftoken'].map(name=>({domain:'.instagram.com',
      path:'/',secure:true,name,value:'synthetic'})),'IG');
    await fs.writeFile(input,content);
    if(mode==='symlink')await fixtureLink(t,input,file);
    else if(mode==='hardlink')await fs.link(input,file);
    else await fs.writeFile(file,mode==='oversized'?Buffer.alloc(1024*1024+1):content);
    await f.importIG();
    assert.equal(probes,0,mode);
    assert.equal(f.db.get('credentials.IG'),'AQ==');
    assert.match(f.dialogs.at(-1).message,/1 MB/,mode);
  }
});

test('sns-media serves the original verified handle with bounded video ranges and no path reopen',async t=>{
  const f=await mediaFixture(t,{video:true});
  const {href}=(await f.get()).preview;
  const range=value=>f.media(href,{headers:{Range:value}});
  for(const [header,first,last] of [['bytes=0-2',0,2],['bytes=6-',6,f.bytes.length-1],
    ['bytes=-9',f.bytes.length-9,f.bytes.length-1],['bytes=5-999999',5,f.bytes.length-1]]){
    const response=await range(header);
    assert.equal(response.status,206);
    assert.equal(response.headers.get('content-range'),'bytes '+first+'-'+last+'/'+f.bytes.length);
    assert.equal(response.headers.get('content-length'),String(last-first+1));
    assert.equal(response.headers.get('content-type'),'video/mp4');
    assert.deepEqual(Buffer.from(await response.arrayBuffer()),f.bytes.subarray(first,last+1));
  }
  for(const invalid of ['bytes=5-2','bytes=0-1,2-3','bytes=-0','bytes=999999-','bytes=-','items=1-3']){
    const response=await range(invalid);
    assert.equal(response.status,416);
    assert.equal(response.headers.get('content-range'),'bytes */'+f.bytes.length);
  }
  const response=await f.media(href);
  assert.equal(response.status,200);
  assert.equal(response.headers.get('accept-ranges'),'bytes');
  await fs.rename(f.source,f.source+'.original');
  await fs.writeFile(f.source,Buffer.alloc(f.bytes.length));
  assert.deepEqual(Buffer.from(await response.arrayBuffer()),f.bytes);
  assert.equal((await f.media(href)).status,404);
});

test('stream cancellation, abort and invalid ranges always close the opened handle',async t=>{
  const {openVerifiedFile,mediaResponse}=require('../src/main/sns/safeFile');
  const file=path.join(await outside(t),'video.mp4');
  await fs.writeFile(file,Buffer.alloc(1024*1024));
  for(const mode of ['cancel','abort','invalid']){
    const opened=await openVerifiedFile(file);
    const controller=new AbortController();
    const result=await mediaResponse(opened,{range:mode==='invalid'?'bytes=-0':null,signal:controller.signal});
    if(mode!=='invalid'){
      const reader=result.body.getReader();
      assert.ok((await reader.read()).value.length<=128*1024);
      if(mode==='abort'){
        controller.abort();
        await assert.rejects(reader.read());
      }else await reader.cancel();
    }
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(opened.handle.fd,-1);
  }
});

test('export includes only referenced current and historical media and generates a self-contained v2 copy',async t=>{
  const f=await mediaFixture(t);
  const prior='media-0000000000000001.png',oldBytes=png(2,2);
  await fs.writeFile(path.join(f.folder,prior),oldBytes);
  await fs.writeFile(path.join(f.folder,'media-0000000000000002.png'),'extra');
  await fs.writeFile(path.join(f.folder,'media-0000000000000003.exe'),'extra');
  await fs.writeFile(path.join(f.folder,'index.md'),'<img src="untrusted">');
  await f.edit(data=>{
    data.markdownVersion=1;
    delete data.markdownSha256;
    data.versions=[{text:'earlier',media:[{id:'old',type:'image',file:prior}]},
      {text:'also',media:data.media}];
  });
  const before=await fs.readFile(f.meta);
  const {exportId}=await f.get();
  await f.call('copy',exportId,true);
  const [name]=await fs.readdir(f.output);
  const dest=path.join(f.output,name);
  assert.deepEqual((await fs.readdir(dest)).sort(),['metadata.json','index.md',prior,f.file].sort());
  const data=JSON.parse(await fs.readFile(path.join(dest,'metadata.json')));
  assert.equal(data.markdownVersion,2);
  const md=await fs.readFile(path.join(dest,'index.md'),'utf8');
  assert.doesNotMatch(md,/untrusted/);
  assert.equal(data.markdownSha256,sha(md));
  for(const v of [data,...data.versions])for(const item of v.media){
    const bytes=await fs.readFile(path.join(dest,item.file));
    assert.equal(item.bytes,bytes.length);
    assert.equal(item.sha256,sha(bytes));
  }
  assert.deepEqual(await fs.readFile(f.meta),before);
  await assert.rejects(f.call('copy',exportId,true));
  assert.deepEqual(await fs.readdir(f.output),[name]);
});

for(const mode of ['missing','bytes','digest','symlink','legacy corrupt','missing history','no file']){
  test('whole export rejects '+mode+' without leaving staged files',async t=>{
    const f=await mediaFixture(t);
    if(mode==='missing')await fs.unlink(f.source);
    if(mode==='symlink'){
      await fs.rename(f.source,f.source+'.away');
      await fixtureLink(t,f.source+'.away',f.source);
    }
    if(mode==='legacy corrupt')await fs.writeFile(f.source,Buffer.alloc(f.bytes.length));
    await f.edit(data=>{
      const item=data.media[0];
      if(mode==='bytes')item.bytes++;
      if(mode==='digest')item.sha256='0'.repeat(64);
      if(mode==='legacy corrupt')delete item.sha256;
      if(mode==='missing history')data.versions=[{text:'old',media:[{id:'h',type:'image',file:'media-0000000000000000.jpg'}]}];
      if(mode==='no file')delete item.file;
    });
    const {exportId}=await f.get();
    await assert.rejects(f.call('copy',exportId,true));
    assert.deepEqual(await fs.readdir(f.output),[]);
  });
}

test('backup root remains excluded when browsing elsewhere, and standalone saves never replace files',async t=>{
  let parent;
  const f=await mediaFixture(t,{options:{choose:()=>({filePaths:[parent]})}});
  const {exportId,preview}=await f.get();
  const other=await outside(t);
  f.db.set('library',f.root);
  f.db.set('root',other);
  for(parent of [f.root,other]){
    await assert.rejects(f.call('copy',exportId,true),/invalid-path/);
  }
  const key=new URL(preview.href).pathname.slice(1);
  await f.call('copy',key,false);
  const dest=path.join(f.output,'one.png');
  assert.deepEqual(await fs.readFile(dest),f.bytes);
  await fs.writeFile(dest,'untouched');
  await assert.rejects(f.call('copy',key,false));
  assert.equal(await fs.readFile(dest,'utf8'),'untouched');
});

test('replacing the source after copying bytes aborts staging before publication',async t=>{
  const f=await mediaFixture(t);
  const {exportArchive}=require('../src/main/sns/exportArchive');
  const source=JSON.parse(await fs.readFile(f.meta));
  const validate=async()=>{
    await fs.rename(f.source,f.source+'.old');
    await fs.copyFile(f.source+'.old',f.source);
  };
  await assert.rejects(exportArchive({record:{...source,folder:f.folder},parent:f.output,roots:[f.root],validate}),/archive-changed/);
  assert.deepEqual(await fs.readdir(f.output),[]);
});

test('old version previews bind the correct post and reject an unchanged path with a new inode',async t=>{
  const f=await mediaFixture(t);
  const name='media-0000000000000009.png',file=path.join(f.folder,name);
  const bytes=png(3,3);
  await fs.writeFile(file,bytes);
  await f.edit(data=>{
    data.versions=[{text:'earlier',media:[{id:'1',type:'image',file:name,sha256:sha(bytes),bytes:bytes.length}]}];
  });
  const {records:[card],generation}=await f.call('library');
  const detail=await f.call('library-detail',{generation,exportId:card.exportId,version:0});
  const href=detail.selectedVersion.media[0].href;
  assert.notEqual(href,card.preview.href);
  const head=await f.media(href,{method:'HEAD',headers:{Range:'bytes=0-3'}});
  assert.equal(head.status,206);
  assert.equal(head.body,null);
  assert.deepEqual(Buffer.from(await (await f.media(href)).arrayBuffer()),bytes);
  await fs.rename(file,file+'.away');
  await fs.writeFile(file,bytes);
  assert.equal((await f.media(href)).status,404);
});

test('a destination created during publication is not replaced and cancellation removes only owned staging',async t=>{
  const {exportArchive}=require('../src/main/sns/exportArchive');
  const f=await mediaFixture(t);
  const record={...JSON.parse(await fs.readFile(f.meta)),folder:f.folder};
  const options={record,parent:f.output,roots:[f.root]};
  const other=path.join(f.output,'keep');
  await fs.writeFile(other,'keep');
  const controller=new AbortController();
  await assert.rejects(exportArchive({...options,signal:controller.signal,validate:async()=>controller.abort()}),{name:'AbortError'});
  assert.deepEqual(await fs.readdir(f.output),['keep']);
  const dest=path.join(f.output,path.basename(f.folder));
  await assert.rejects(exportArchive({...options,validate:async()=>fs.mkdir(dest)}),/invalid-path/);
  assert.deepEqual(await fs.readdir(dest),[]);
  assert.deepEqual((await fs.readdir(f.output)).sort(),['keep',path.basename(dest)].sort());
  assert.equal(await fs.readFile(other,'utf8'),'keep');
});

test('rejected extensions never create an export, including historical-only references',async t=>{
  const f=await mediaFixture(t);
  const {exportArchive}=require('../src/main/sns/exportArchive');
  const record={...JSON.parse(await fs.readFile(f.meta)),folder:f.folder};
  record.versions=[{media:[{id:'old',type:'image',file:'media-0000000000000000.html'}]}];
  await assert.rejects(exportArchive({record,parent:f.output,roots:[f.root],validate:async()=>{}}),/archive-changed/);
  assert.deepEqual(await fs.readdir(f.output),[]);
});
