const test=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const os=require('node:os');
const fs=require('node:fs/promises');
const {crc32}=require('node:zlib');
const {createWorkBudget,limits,monitorStaging}=require('../src/main/sns/workBudget');
const {checkTikTokViewer,decodedBody}=require('../src/main/sns/tiktokWeb');
const {listing}=require('./fixtures/tiktok-cdp');
const {recordParser}=require('../src/main/sns/records');
const {png}=require('./sns-fixtures');
const {validateMediaFile}=require('../src/main/sns/mediaQuality');
const {transfer}=require('../src/main/sns/archive');
const {isCoverageComplete}=require('../src/main/sns/backupResult');

async function workspace(t){
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'sns-limits-'));
  t.after(()=>fs.rm(dir,{force:true,recursive:true}));
  return dir;
}

test('viewer rejects missing and understated sizes above 8 MiB without calling text()',async()=>{
  for(const length of [undefined,'1',String(limits.viewer+1)]){
    let cancelled=false;
    const session={fetch:async url=>({status:200,url,headers:new Headers(length?{'content-length':length}:{}),
      text:assert.fail,body:new ReadableStream({
        pull(c){c.enqueue(Buffer.alloc(1024*1024));},
        cancel(){cancelled=true;}
      })})};
    const result=await checkTikTokViewer(session,new AbortController().signal);
    assert.equal(result.issue,'unverified');
    assert.ok(cancelled);
  }
});

test('CDP bounds buffers, pending entries, base64 and cumulative decoded bytes',async()=>{
  let reads=0;
  const read=async()=>{reads++;return {body:'{"statusCode":0,"itemList":[],"hasMore":false}'};};
  const tooBig=await listing({pages:[{size:limits.body+1}],read});
  assert.equal(tooBig.buffers.maxResourceBufferSize,16*1024*1024);
  assert.equal(tooBig.coverage.state,'unverified');
  assert.equal(reads,0);
  const over=await listing({pages:Array.from({length:33},(_,i)=>({requestId:String(i),cursor:String(i)})),read});
  assert.ok(reads<=32);
  assert.ok(!isCoverageComplete(over.coverage));
  const budget=createWorkBudget();
  assert.equal(budget.remaining('decoded'),256*1024*1024);
  assert.throws(()=>decodedBody({body:'A'.repeat(4*Math.ceil(limits.body/3)+4),base64Encoded:true},budget));
  const reduced=createWorkBudget({decoded:3});
  assert.equal(decodedBody({body:'YWJj',base64Encoded:true},reduced),'abc');
  assert.throws(()=>decodedBody({body:'x'},reduced),/work-limit/);
});

test('record byte and count limits retain complete records even when the same chunk exceeds the total',async()=>{
  for(const config of [{maxTotalBytes:10},{maxRecords:2}]){
    const seen=[];
    const parser=recordParser({...config,format:'jsonl',onRecord:item=>seen.push(item)});
    await assert.rejects(parser.write(Buffer.from('[1]\n[2]\n[3]\n')),/work-limit/);
    assert.deepEqual(seen,[[1],[2]]);
  }
  const budget=createWorkBudget({records:1});
  const parser=()=>recordParser({budget,onRecord:()=>{}});
  await parser().write(Buffer.from('[[1]]'));
  await assert.rejects(parser().write(Buffer.from('[[2]]')),/work-limit/);
});

test('IG endless unique cursors preserve known posts and cannot certify the last page',async()=>{
  const {instagramWebPosts}=require('../src/main/sns/instagramWeb');
  const account={platform:'IG',handle:'example',accountId:'123'};
  const jar=['sessionid','csrftoken'].map(key=>'.instagram.com\tTRUE\t/\tTRUE\t0\t'+key+'\tfixture').join('\n');
  const html='["DTSGInitialData",[],{"token":"a"}] ["LSD",[],{"token":"b"}] {"IG_USER_EIMU":"456"}';
  let pages=0;
  const result=await instagramWebPosts(account,jar,new AbortController().signal,{interval:0,
    budget:createWorkBudget({pages:2}),fetcher:async url=>{
      if(!url.endsWith('/graphql'))return new Response(html);
      const pk=String(++pages);
      return Response.json({data:{xdt_api__v1__feed__user_timeline_graphql_connection:{
        edges:[{node:{pk,user:{pk:'123',username:'example'},code:'ABC',taken_at:1795000000,media_type:1,
          image_versions2:{candidates:[{url:'https://scontent.cdninstagram.com/test.jpg',width:10,height:10}]}}}],
        page_info:{has_next_page:true,end_cursor:pk}
      }}});
    }});
  assert.equal(pages,2);
  assert.equal(result.posts.length,2);
  assert.equal(result.coverage.state,'partial');
  assert.ok(!isCoverageComplete(result.coverage));
});

test('PNG rejects unsafe dimensions, predicted and actual inflate excess before FFmpeg',async t=>{
  const file=path.join(await workspace(t),'bad.png');
  const rgb=png(10000,10000,Buffer.alloc(0));
  rgb[24]=16;rgb[25]=6;
  rgb.writeUInt32BE(crc32(rgb.subarray(12,29)),29);
  for(const data of [png(0xffffffff,0xffffffff,Buffer.alloc(0)),rgb,png(1,1,Buffer.alloc(65536))]){
    await fs.writeFile(file,data);
    let commands=0;
    const result=await validateMediaFile(file,{type:'image',commandRunner:()=>{commands++;}});
    assert.equal(commands,0);
    assert.equal(result.valid,false);
  }
  const controller=new AbortController();
  controller.abort();
  await assert.rejects(validateMediaFile(file,{type:'image',signal:controller.signal}),{name:'AbortError'});
});

test('staging checks sum fragments while active, cancel work and reject oversized results during cleanup',async t=>{
  const root=await workspace(t);
  const signal=new AbortController().signal;
  const base=path.join(root,'case');
  let aborted=false;
  await assert.rejects(monitorStaging(base,signal,async stop=>{
    await fs.writeFile(base+'.tool.part',Buffer.alloc(10));
    await fs.writeFile(base+'.tool.f1.mp4',Buffer.alloc(10));
    await new Promise(resolve=>stop.addEventListener('abort',()=>{aborted=true;resolve();},{once:true}));
  },{max:15,interval:10}),/work-limit/);
  assert.ok(aborted);
  const file=path.join(root,'out');
  const post={platform:'X',id:'1',account:'example'};
  await assert.rejects(transfer({videoUseTool:true,type:'video',postUrl:'https://x.com/example/status/1'},
    file,signal,null,{post,staging:{max:10},runTool:async(_,args)=>{
      const filepath=args[args.indexOf('-o')+1].replace('%(ext)s','mp4');
      await fs.writeFile(filepath,Buffer.alloc(11));
      return {stdout:JSON.stringify({filepath})};
    }}),/work-limit/);
  assert.deepEqual((await fs.readdir(root)).filter(s=>s.startsWith('out')),[]);
});
