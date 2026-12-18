const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const {archive}=require('./fixtures/zip');
const {extractVerifiedZip}=require('../scripts/safe-zip');
const tool={name:'bin/tool.exe',body:'data'};
const outputs={'fixed.exe':{names:['tool.exe']}};
async function setup(t){
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'sns-zip-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const source=path.join(dir,'in.zip'),out=path.join(dir,'out');
  await fs.mkdir(out);
  async function extract(bytes,options={}){
    await fs.writeFile(source,bytes);
    return extractVerifiedZip(source,out,{outputs,...options});
  }
  async function reject(entries,pattern,options){
    await assert.rejects(extract(Array.isArray(entries)?archive(entries):entries,options),pattern);
    assert.deepEqual(await fs.readdir(out),[]);
    assert.deepEqual((await fs.readdir(dir)).sort(),['in.zip','out']);
  }
  return {extract,reject,out};
}
for(const [method,descriptor,zip64] of [[0,false,false],[8,true,false],[0,'unsigned',false],[8,false,true],[8,true,true]]){
  test('fixed output, store/deflate '+JSON.stringify({method,descriptor,zip64}),async t=>{
    const {extract,out}=await setup(t);
    const entries=[{name:'bin/'},{...tool,method,descriptor,zip64},
      {name:'LICENSE',method:8,body:Buffer.alloc(1024*1024)}];
    const bytes=archive(entries,{zip64End:zip64 && descriptor});
    const result=await extract(bytes);
    assert.deepEqual(await fs.readdir(out),['fixed.exe']);
    assert.match(result['fixed.exe'],/^[0-9a-f]{64}$/);
    await assert.rejects(extract(bytes),{code:'EEXIST'});
    assert.equal(await fs.readFile(path.join(out,'fixed.exe'),'utf8'),'data');
  });
}
test('unsigned descriptors accept a CRC equal to the optional signature',async t=>{
  const body=Buffer.from('ac0a7ad5','hex');
  assert.equal(require('node:zlib').crc32(body),0x08074b50);
  for(const zip64 of [false,true]){
    const {extract,out}=await setup(t);
    await extract(archive([{...tool,body,descriptor:'unsigned',zip64}]));
    assert.deepEqual(await fs.readFile(path.join(out,'fixed.exe')),body);
  }
});
test('every path and type is checked before extraction, including unused files',async t=>{
  const {reject}=await setup(t);
  for(const name of ['../escape','sub/../../escape','./a','sub//a','x/ /y','/abs','C:drive','C:/file',
    '//server/file','\\server\\file','a\\b','a\0b','a:ads','x.','x ','CoN.txt','PRN','aux','COM¹.txt',
    'Lpt9','NUL.txt','conout$','a?','a*','a|','a"','x/'.repeat(16)+'z','a'.repeat(256)])
    await reject([tool,{name}],/path|structure/);
  for(const attributes of [0xa1ff0000,0x10000000,0x400,16])
    await reject([tool,{name:'other',attributes}],/special/);
  for(const extra of [Buffer.from([0x75,0x70,0,0]),Buffer.from([0x6e,0x75,0,0]),Buffer.from([1])])
    await reject([tool,{name:'x',extra}]);
});
test('duplicate names, implicit parent conflicts and ambiguous tools',async t=>{
  const {reject}=await setup(t);
  for(const names of [['same','same'],['A','a'],['É','e\u0301'],['a','a/x'],['a/x','a'],['BIN/x'],['x/','x/']])
    await reject([tool,...names.map(name=>({name}))],/conflicting/);
  await reject([tool,{name:'other/Tool.EXE'}],/ambiguous/);
  await reject([tool],/destination/,{outputs:{'../escape':outputs['fixed.exe']}});
  await reject([tool],/ambiguous/,{outputs:{tool:{names:['tool.exe'],path:'other/tool.exe'}}});
});
test('malformed headers, descriptors, ZIP64, multi-disk, encrypted and overlapping ranges',async t=>{
  const {reject}=await setup(t);
  for(const patch of [{localName:'bin/evil.exe'},{flags:1},{flags:0x40},{method:99},
    {edit:({record})=>record.writeUInt16LE(1,34)},{edit:({head})=>head.writeUInt16LE(8,8)},
    {edit:({record})=>record.writeUInt32LE(0xfffffffe,42)},
    {descriptor:true,edit:({tail})=>tail.fill(0)},
    {zip64:true,edit:({centralExtra})=>centralExtra.fill(255,4,12)},
    {zip64:true,edit:({localExtra})=>localExtra.fill(0)}])await reject([{...tool,...patch}]);
  await reject([tool,{name:'x',edit:({record})=>record.writeUInt32LE(1,42)}],/Overlapping/);
  const multi=archive([tool]);
  multi.writeUInt16LE(1,multi.length-18);
  await reject(multi,/Multi-disk/);
  await reject(multi.subarray(0,-1),/end record/);
});
test('CRC, exact decompressed size, trailing deflate data and digest failures clean all outputs',async t=>{
  const {reject}=await setup(t);
  await reject([tool,{name:'ignored',body:'bad',edit:({payload})=>payload.fill(0)}],/CRC/);
  await reject([{...tool,method:8,edit:({head,record})=>{head.writeUInt32LE(1,22);record.writeUInt32LE(1,24);}}],/output limit/);
  await reject([{...tool,method:8,edit:({payload})=>{payload.fill(0);payload[0]=3;}}],/Trailing/);
  await reject([tool],/checksum/,{outputs:{'fixed.exe':{names:['tool.exe'],sha256:'0'.repeat(64)}}});
});
test('archive, count, total, output and expansion limits, timeout and cancellation',async t=>{
  const {reject}=await setup(t);
  for(const limits of [{archive:12},{directory:10},{entries:1},{entry:3},{total:5}])
    await reject([tool,{name:'x',body:'xxx'}],/limit/,{limits});
  await reject([{...tool,body:Buffer.alloc(1024*1024+1),method:8}],/expansion/);
  const many=[tool,...Array.from({length:100},(_,i)=>({name:String(i)}))];
  await reject(many,{name:'TimeoutError'},{limits:{timeout:1}});
  const controller=new AbortController();
  setImmediate(()=>controller.abort());
  await reject(many,{name:'AbortError'},{signal:controller.signal});
});
