const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const {fixture,post,from,through}=require('./sns-main-fixture');
const {png}=require('./sns-fixtures');
const {scan,archive}=require('../src/main/sns/archive');
const {buildRetryPlan,retryState}=require('../src/main/sns/retry');
const {calendarDay,listingCoverage}=require('../src/main/sns/coverage');

const image=(id,width=1)=>({id,type:'image',width,height:width,altState:'present',alt:'description'});
const entry=(id,media=[],extra={})=>({...post,id,url:'https://x.com/example/status/'+id,media,expected:media.length,...extra});
const metadata=p=>fs.readFile(path.join(p.folder,'metadata.json'),'utf8');
async function setup(t,initial){
  const state={reads:[],transfers:[],list:initial};
  const f=await fixture(t,{
    enumerate:async(a,scope,url)=>{
      state.reads.push(url);
      return {posts:state.read?state.read(url):state.list,errors:[]};
    },
    transfer:async(m,file)=>{
      state.transfers.push(m.id);
      const n=state.size || m.width || 1;
      await fs.writeFile(file,png(n,n));
      return {ext:'png',quality:'best'};
    }
  });
  f.call('save-account','X','example',from,null,through);
  return {...f,source:state,account:()=>f.state().accounts[0],reset:()=>{state.reads=[];state.transfers=[];}};
}

test('reasons alone never start a listing, transfer or create a new post',async t=>{
  const f=await setup(t,[entry('11',[image('a')])]);
  f.db.get('accounts')[0].result={phase:'partial',success:'previous',reasons:['replies-unverified']};
  assert.equal(f.account().canRetry,false);
  const result=await f.update(true);
  assert.equal(result.reason,'no-retry-items');
  assert.deepEqual(result.reasons,['replies-unverified']);
  assert.equal(result.success,'previous');
  assert.deepEqual(f.source.reads,[]);
  assert.deepEqual(await scan(f.root),[]);
});

test('three posts and a missing file allow exactly one transfer, even with larger neighbours and a new post',async t=>{
  const f=await setup(t,[entry('11',[image('a')]),entry('12',[image('b'),image('c')]),entry('13',[image('d')])]);
  const previous=await f.update();
  assert.equal(previous.phase,'complete');
  assert.equal(f.account().canRetry,false);
  const target=(await scan(f.root)).find(p=>p.id==='12');
  await fs.unlink(path.join(target.folder,target.media[0].file));
  f.reset();
  await f.call('retry-index');
  assert.equal(f.account().canRetry,true);
  assert.deepEqual(f.source.reads,[]);
  f.source.list=[entry('12',[image('b'),image('c',4),image('new')]),entry('14',[image('other')])];
  const result=await f.update(true);
  assert.deepEqual(f.source.reads,['https://x.com/example/status/12']);
  assert.deepEqual(f.source.transfers,['b']);
  assert.equal(result.success,previous.success);
  assert.equal(f.account().canRetry,false);
  const records=await scan(f.root);
  assert.equal(records.length,3);
  assert.deepEqual(records.find(p=>p.id==='12').media.map(m=>m.id),['b','c']);
});

test('only low quality files can upgrade and unverified replies remain unverified',async t=>{
  const f=await setup(t,[entry('11',[image('a',4),image('b')])]);
  f.source.size=1;
  await f.update();
  assert.equal(f.account().retrySummary.lowQuality,1);
  f.db.get('accounts')[0].result.reasons.push('replies-unverified');
  f.source.size=4;
  f.source.list=[entry('11',[image('a',4),image('b',4)])];
  f.reset();
  const result=await f.update(true);
  assert.deepEqual(f.source.transfers,['a']);
  assert.equal(result.counts.upgraded,1);
  assert.equal(result.phase,'partial');
  assert.ok(result.reasons.includes('replies-unverified'));
  assert.equal(f.account().canRetry,false);
});

test('unknown X ALT refreshes only metadata even if a bigger image appears',async t=>{
  const f=await setup(t,[entry('11',[{...image('a'),altState:'unknown',alt:undefined}])]);
  const prior=await f.update();
  assert.equal(prior.counts.limited,0);
  assert.equal(f.account().retrySummary.unknownAlt,1);
  f.reset();
  f.source.list=[entry('11',[image('a',3),image('extra')],{text:'not a text update'})];
  const result=await f.update(true);
  assert.equal(result.phase,'complete');
  assert.equal(f.source.reads.length,1);
  assert.deepEqual(f.source.transfers,[]);
  const [record]=await scan(f.root);
  assert.equal(record.text,post.text);
  assert.equal(record.media[0].alt,'description');
  assert.equal(record.versions.length,0);
  assert.equal(f.account().canRetry,false);
});

test('missing album slot admits one confirmed new ID only, existing photo is never fetched again',async t=>{
  const f=await setup(t,[entry('11',[image('a')],{expected:2})]);
  await f.update();
  assert.equal(f.account().retrySummary.missing,1);
  f.reset();
  f.source.list=[entry('11',[image('a',3),image('b'),image('c')])];
  await f.update(true);
  assert.deepEqual(f.source.transfers,[]);
  f.source.list=[entry('11',[image('a',3),image('b')])];
  await f.update(true);
  assert.deepEqual(f.source.transfers,['b']);
  assert.equal((await scan(f.root))[0].missing,0);
  assert.equal(f.account().canRetry,false);
});

test('historical fallback searches only missing HK day, rejects other IDs and preserves history',async t=>{
  const f=await setup(t,[entry('11',[],{expected:1})]);
  await f.update();
  const history=structuredClone(f.coverage().xHistory);
  f.reset();
  const extra=entry('22',[image('b')]);
  f.source.read=url=>url.includes('search?')?[extra,entry('11',[image('a')])]:[extra];
  await f.update(true);
  assert.equal(f.source.reads.length,2);
  assert.equal(new URL(f.source.reads[1]).searchParams.get('q'),'from:example since:2026-06-14 until:2026-06-16');
  assert.deepEqual(f.source.transfers,['a']);
  assert.deepEqual((await scan(f.root)).map(p=>p.id),['11']);
  assert.deepEqual(f.coverage().xHistory,history);
  assert.deepEqual(f.coverage().pending,[]);
});

test('out-of-range and unknown dates are read-only with no calls, no success change or limited count',async t=>{
  const f=await setup(t,[post]);
  const first=await f.update();
  const records=[];
  for(const [id,date] of [['11',null],['12','2026-06-30T16:00:00Z']]){
    records.push((await archive(entry(id,[],{date,expected:1}),{root:f.root})).record);
  }
  const before=await Promise.all(records.map(metadata));
  f.reset();
  const result=await f.update(true);
  assert.equal(result.counts.limited,0);
  assert.equal(result.success,first.success);
  assert.equal(result.reason,'no-retry-items');
  assert.deepEqual(f.source.reads,[]);
  assert.deepEqual(f.source.transfers,[]);
  assert.deepEqual(await Promise.all(records.map(metadata)),before);
  assert.equal((await scan(f.root)).length,3);
});

test('pending whitelist uses confirmed platform, account ID, date and item, independent of legacy hints',async()=>{
  const account={platform:'X',accountId:'17',since:from,until:through};
  const day=calendarDay(Date.parse(post.date));
  const pending=['X:17:1','X:18:2','IG:17:3','X:17:4'].map((key,i)=>({
    key,day:i===3?null:day,mediaIds:['photo'],issues:['unavailable']
  }));
  const plan=await buildRetryPlan(account,[],pending);
  assert.deepEqual([...plan.posts.keys()],['X:17:1']);
  assert.deepEqual([...plan.posts.get('X:17:1').mediaIds],['photo']);
  assert.deepEqual([...plan.days],[day]);
  assert.equal(retryState({...account,result:{postIssues:[{url:post.url,failed:1}]}}).canRetry,true);
  assert.equal(retryState({...account,result:{reasons:['access']}}).canRetry,false);
});

test('IG onPage and remaining lists cannot add a new post, album member or unrelated scope failure',async t=>{
  const transfers=[];
  const ig=(id,media)=>entry(id,media,{platform:'IG',url:'https://www.instagram.com/p/Example/'});
  const f=await fixture(t,{ig:async(a,jar,signal,options)=>{
    const scope=options.scope || 'posts';
    const posts=scope==='posts'?[ig('1',[image('a'),image('new')]),ig('2',[image('other')])]:[];
    await options.onPage(posts);
    const failedIds=scope==='reels'?['42']:[];
    return {posts,errors:[],coverage:listingCoverage(scope,{resolved:posts.length,failedIds,failed:failedIds.length})};
  },transfer:async(m,file)=>{
    transfers.push(m.id);
    await fs.writeFile(file,png());
    return {quality:'best',ext:'png'};
  }});
  f.call('save-account','IG','example');
  f.db.get('accounts')[0].accountId='17';
  await archive(ig('1',[image('a')]),{root:f.root,transfer:async()=>{throw Error('failed');}});
  const result=await f.update(true);
  assert.equal(result.counts.limited,0);
  assert.deepEqual(transfers,['a']);
  assert.deepEqual((await scan(f.root)).map(p=>p.id),['1']);
  assert.equal(f.state().accounts[0].canRetry,false);
});

test('TikTok checks album identity only for the failed video and never dispatches an unrelated tool',async t=>{
  const lookups=[],transfers=[];
  const video=id=>entry(id,[{id:'0',type:'video',videoUseTool:true}],{platform:'TikTok',
    fromPublicPlaylist:true,url:'https://www.tiktok.com/@example/video/'+id});
  const f=await fixture(t,{tiktok:{creatorPosts:async(a,signal,options)=>{
    assert.equal(options.id,'1');
    return {posts:[video('1'),video('2')],errors:[],coverage:listingCoverage('posts',{resolved:2})};
  }},sources:{findTikTokAlbum:async p=>{
    lookups.push(p.id);
    return {...p,url:p.url.replace('/video/','/photo/'),expected:2,media:[image('a'),image('b')]};
  }},transfer:async(m,file)=>{
    transfers.push(m.id);
    await fs.writeFile(file,png());
    return {quality:'best',ext:'png'};
  }});
  f.call('save-account','TikTok','example');
  f.db.get('accounts')[0].accountId='17';
  await archive(video('1'),{root:f.root,transfer:async()=>{throw Error('unavailable');}});
  await f.update(true);
  assert.deepEqual(lookups,['1']);
  assert.deepEqual(transfers.sort(),['a','b']);
  const records=await scan(f.root);
  assert.equal(records.length,1);
  assert.equal(records[0].url.endsWith('/photo/1'),true);
  assert.equal(f.state().accounts[0].canRetry,false);
});

test('changing backup root discards previous retry summaries and pending work',async t=>{
  let selected;
  const reads=[];
  const f=await fixture(t,{choose:async()=>({canceled:false,filePaths:[selected]}),enumerate:async(a,s,url)=>{
    reads.push(url);
    return {posts:[entry('1',[],{expected:1})],errors:[]};
  }});
  f.call('save-account','X','example',from,null,through);
  await f.update();
  assert.equal(f.state().accounts[0].canRetry,true);
  const [old]=await scan(f.root);
  const oldMetadata=await metadata(old);
  selected=path.join(f.root,'new-root');
  await fs.mkdir(selected);
  await f.call('folder','root');
  await f.call('retry-index');
  assert.equal(f.state().accounts[0].canRetry,false);
  reads.length=0;
  assert.equal((await f.update(true)).started,false);
  assert.deepEqual(reads,[]);
  assert.deepEqual(await scan(selected),[]);
  assert.equal(await metadata(old),oldMetadata);
});

test('state IPC never triggers another scan after the local retry index has loaded',async t=>{
  let scans=0;
  const f=await fixture(t,{archive:{scan:async(...args)=>{scans++;return scan(...args);}}});
  f.call('save-account','X','example');
  f.db.get('accounts')[0].accountId='17';
  await archive(entry('1',[],{expected:1}),{root:f.root});
  await f.call('retry-index');
  for(let i=0;i<20;i++)assert.equal(f.state().accounts[0].canRetry,true);
  assert.equal(scans,1);
});

test('a newly identified album slot survives an X media cooldown without admitting other IDs',async t=>{
  const transfers=[];
  const f=await fixture(t,{enumerate:async()=>({posts:[entry('1',[image('a')]),entry('2',[image('b')])],errors:[]}),
    transfer:async(m,file)=>{
      transfers.push(m.id);
      if(transfers.length===1)throw Object.assign(Error('limited'),{code:'rate-limit'});
      await fs.writeFile(file,png());
      return {quality:'best',ext:'png'};
    }});
  f.call('save-account','X','example',from,null,through);
  f.db.get('accounts')[0].accountId='17';
  await archive(entry('1',[],{expected:1}),{root:f.root});
  const result=await f.update(true);
  assert.deepEqual(f.waits,[900000]);
  assert.deepEqual(transfers,['a','a']);
  assert.equal(result.counts.failed,0);
  assert.equal(f.state().accounts[0].canRetry,false);
  assert.equal((await scan(f.root)).length,1);
});

test('manually deleted X gaps do not become retry items and normal update rechecks only that HK day',async t=>{
  const reads=[];
  const f=await fixture(t,{trashItem:async folder=>fs.rename(folder,path.join(f.root,'removed')),
    enumerate:async(a,s,url)=>{reads.push(new URL(url).searchParams.get('q'));return {posts:[post],errors:[]};}});
  f.call('save-account','X','example',from,null,through);
  await f.update();
  const value=f.coverage();
  value.pending=[{key:'X:17:'+post.id,day:calendarDay(Date.parse(post.date)),issues:['unavailable'],mediaIds:[]}];
  await f.call('delete-posts',f.selection(await f.call('library')));
  assert.equal(f.state().accounts[0].canRetry,false);
  assert.equal((await f.update(true)).reason,'no-retry-items');
  assert.equal(reads.length,1);
  await f.update();
  assert.deepEqual(reads.slice(1),['from:example since:2026-06-14 until:2026-06-16']);
  assert.equal((await scan(f.root)).length,1);
  assert.deepEqual(f.coverage().xHistory,value.xHistory);
});
