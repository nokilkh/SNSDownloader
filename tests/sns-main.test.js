const verifiedListing={pages:1,requireEmptyEvidence:true,identityVerified:true,operationVerified:true,
  paginationVerified:true,emptyVerified:true};
const test=require('node:test');
const {png}=require('./sns-fixtures');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const {setTimeout:delay}=require('node:timers/promises');
const {listingCoverage,calendarDay}=require('../src/main/sns/coverage');
const {scan}=require('../src/main/sns/archive');

const {fixture,post,from,through}=require('./sns-main-fixture');

for(const platform of ['X','TikTok']){
  test('R060 '+platform+' reports 14 linked quality issues once across reload and retry',async t=>{
    const bytes=require('./sns-fixtures').sample();
    const listed=Array.from({length:14},(_,i)=>{
      const id=String(BigInt(post.id)+BigInt(i));
      const url=platform==='X'?post.url.replace(post.id,id):
        require('../src/main/sns/sources').routes({platform,handle:post.account})[0][1].replace('/posts','/video/'+id);
      return {...post,platform,url,id,expected:1,media:[{id:'clip',type:'video',width:32,height:24,
        expectedAudio:'required',variantVerified:true,sourceVariantId:'main',bitrate:100000}]};
    });
    let transfers=0,searches=0;
    const listing=posts=>({posts,errors:[],coverage:listingCoverage('posts',{pages:1,resolved:posts.length})});
    const f=await fixture(t,{enumerate:async(_a,_s,url)=>{
      if(new URL(url).searchParams.has('q')){searches++;return listing(listed);}
      return listing(listed.filter(p=>p.url===url));
    },tiktok:{creatorPosts:async(_a,_s,{id})=>listing(id?listed.filter(p=>p.id===id):listed)},
    transfer:async(_media,file)=>{
      transfers++;
      await fs.writeFile(file,bytes);
      return {quality:'best',ext:'mp4'};
    }});
    f.call('save-account',platform,post.account,from,null,through);
    for(const retry of [false,false,true]){
      const result=await f.update(retry);
      assert.equal(result.phase,'partial');
      assert.equal(result.success,undefined);
      assert.equal(result.counts.limited,14);
      assert.equal(result.counts.failed,0);
      assert.equal(result.postIssues.filter(p=>p.url).length,14);
      assert.ok(result.postIssues.every(p=>p.savedVideoOnly===true));
      assert.deepEqual(result.reasons,['video-quality-unverified']);
      assert.equal(result.unlinkedItems,0);
      assert.equal(f.coverage().scopes.posts.state,'verified');
      assert.equal(f.coverage().pending.length,14);
      assert.equal(transfers,14);
      if(platform==='X')assert.equal(searches,1);
      f.boot();
      await delay(0);
    }
  });
}

test('R060 X timeline and date search deduplicate video attempts without masking a broken listing',async t=>{
  let reads=0,writes=0,broken=false;
  const video={...post,date:new Date().toISOString(),expected:1,
    media:[{type:'video',id:'v',width:32,height:24,variantVerified:true,bitrate:100000}]};
  const bytes=require('./sns-fixtures').sample();
  const f=await fixture(t,{enumerate:async(_a,_s,url)=>{
    reads++;
    const failed=broken && new URL(url).searchParams.has('q');
    return {posts:[video],errors:failed?['listing-incomplete']:[],
      coverage:listingCoverage('posts',{resolved:1,failed:Number(failed),stop:failed?'unverified':new URL(url).searchParams.has('q')?'end':'timeline'})};
  },transfer:async(_m,file)=>{writes++;await fs.writeFile(file,bytes);return {ext:'mp4',quality:'best'};}});
  const today=new Date(Date.now()+28800000).toISOString().slice(0,10);
  f.call('save-account','X',post.account,today);
  const result=await f.update();
  assert.equal(writes,1);
  assert.equal(reads,2);
  assert.equal(result.xHistory.state,'searched');
  assert.deepEqual(result.reasons,['video-quality-unverified']);
  broken=true;
  const mixed=await f.update();
  assert.ok(mixed.reasons.includes('x-date-unverified'));
  assert.equal(mixed.unlinkedItems,1);
  assert.equal(mixed.postIssues.length,1);
  assert.equal(mixed.counts.limited,2);
  assert.equal(writes,1);
});

test('R060 X unknown dates stay separate and the UTC overlap never dispatches outside media',async t=>{
  const dates=['2026-05-31T15:59:59Z','2026-05-31T16:00:00Z','2026-06-30T15:59:59Z','2026-06-30T16:00:00Z',null];
  const f=await fixture(t,{enumerate:async()=>({posts:dates.map((date,i)=>({...post,date,id:String(300+i),
    expected:[0,3].includes(i)?1:0})),errors:[]})});
  f.call('save-account','X',post.account,from,null,through);
  const result=await f.update();
  assert.equal(result.counts.added,2);
  assert.equal(result.counts.limited,0);
  assert.equal(result.unknownDate,1);
  assert.ok(result.reasons.includes('unknown-date'));
  assert.ok(result.reasons.includes('x-date-unverified'));
});

test('R060 an interrupted X listing does not invent a number of unreadable items',async t=>{
  const f=await fixture(t,{enumerate:async()=>({posts:[post],errors:['network']})});
  f.call('save-account','X',post.account,from,null,through);
  const result=await f.update();
  assert.equal(result.listingInterrupted,true);
  assert.equal(result.unlinkedItems,0);
  assert.equal(result.counts.limited,0);
  assert.equal(result.xHistory.state,'pending');
  assert.ok(result.reasons.includes('x-date-unverified'));
});

test('R060 X media outage on a verified timeline does not start another listing',async t=>{
  const bytes=require('./sns-fixtures').sample();
  const dated={...post,expected:1,media:[{id:'v',type:'video',width:32,height:24}]};
  const posts=[dated,...['2026-05-31','2026-05-30'].map((date,i)=>({...post,date,id:String(i+1)}))];
  let calls=0,transfers=0;
  const f=await fixture(t,{enumerate:async()=>{calls++;return {posts,errors:[]};},
    transfer:async(_,file)=>{
      if(++transfers>1)throw Object.assign(Error(),{code:'network'});
      await fs.writeFile(file,bytes);
      return {ext:'mp4',quality:'limited'};
    }});
  f.call('save-account','X',post.account,from);
  await f.update();
  const result=await f.update();
  assert.equal(calls,2);
  assert.equal(f.coverage().scopes.posts.state,'verified');
  assert.equal(result.xHistory.state,'searched');
  assert.ok(result.reasons.includes('network'));
  assert.ok(!result.reasons.includes('quality-upgrade-failed'));
  assert.ok(!result.reasons.includes('x-date-unverified'));
  const retry=await f.update(true);
  assert.ok(retry.reasons.includes('network'));
  assert.ok(!retry.reasons.includes('listing-incomplete'));
});

test('R060 a TikTok date cutoff never certifies a partial listing',async t=>{
  const f=await fixture(t,{tiktok:{creatorPosts:async()=>({
    posts:[{...post,platform:'TikTok',url:null}],errors:[],
    coverage:listingCoverage('posts',{pages:1,resolved:1,rangeStart:from,skippedOutside:2,stop:'date-cutoff'})
  })}});
  f.call('save-account','TikTok',post.account,from);
  const result=await f.update();
  assert.equal(result.phase,'partial');
  assert.ok(result.reasons.includes('photos-unverified'));
  assert.equal(result.success,undefined);
});

test('R060 X drops obsolete date warnings on repair when the listing is verified',async t=>{
  const bytes=require('./sns-fixtures').sample();
  const clip={type:'video',id:'v',width:32,height:24,variantVerified:true,bitrate:100000};
  const f=await fixture(t,{enumerate:async()=>({posts:[{...post,media:[clip]}],errors:[]}),
    transfer:async(_,file)=>{await fs.writeFile(file,bytes);return {ext:'mp4',quality:'best'};}});
  f.call('save-account','X',post.account,from,null,through);
  await f.update();
  f.db.get('accounts')[0].result.reasons.push('x-date-unverified','listing-incomplete');
  clip.bitrate=1;
  const result=await f.update(true);
  assert.deepEqual(result.reasons,[]);
  assert.equal(result.success,undefined);
  assert.equal(result.phase,'complete');
});

test('R060 TikTok counts one known failed album once and never claims its link is missing',async t=>{
  const url=require('../src/main/sns/sources').routes({platform:'TikTok',handle:post.account})[0][1]
    .replace('/posts','/photo/'+post.id);
  const source={...post,platform:'TikTok',url,expected:1,media:[{id:'img',type:'image',width:1,height:1}]};
  let missing=false;
  const f=await fixture(t,{tiktok:{creatorPosts:async()=>({posts:[missing?{...source,media:[]}:source],
    errors:missing?['photos-unverified']:[],coverage:listingCoverage('posts',{resolved:1,failed:Number(missing),
      failedIds:missing?[post.id]:[]})})},
    transfer:async(_,file)=>{await fs.writeFile(file,png());return {ext:'png',quality:'best'};}});
  f.call('save-account','TikTok',post.account,from);
  assert.equal((await f.update()).phase,'complete');
  missing=true;
  const result=await f.update();
  assert.equal(result.counts.limited,1);
  assert.equal(result.unlinkedItems,0);
  assert.equal(result.postIssues.length,1);
  assert.ok(result.postIssues[0].url);
  assert.ok(!result.postIssues[0].savedVideoOnly);
});

test('R060 TikTok retains actual unreadable items when a fallback also fails',async t=>{
  const f=await fixture(t,{tiktok:{creatorPosts:async()=>({
    posts:[],errors:['photos-unverified'],coverage:listingCoverage('posts',{failed:2})})},
    enumerate:async()=>({posts:[],errors:['network'],coverage:listingCoverage('posts',{stop:'unverified'})})});
  f.call('save-account','TikTok',post.account,from);
  const result=await f.update();
  assert.equal(result.unlinkedItems,2);
  assert.equal(result.counts.limited,2);
  assert.equal(result.postIssues.length,0);
  assert.equal(result.listingInterrupted,true);
});

test('IG date cutoffs certify only the requested range, unknown dates never count as limited',async t=>{
  let uncertain=false;
  const f=await fixture(t,{ig:async(account,jar,signal,options)=>{
    const scope=options.scope||'posts';
    if(scope==='story' || scope==='highlight')return {posts:[],errors:[],coverage:listingCoverage(scope,verifiedListing)};
    const unknownDate=scope==='reels' && uncertain?11:0;
    const errors=unknownDate?['unknown-date']:[];
    const posts=scope==='posts'?[{...post,platform:'IG',url:'https://www.instagram.com/p/Example/'}]:[];
    if(posts.length)await options.onPage(posts);
    options.onScan({stop:'date-cutoff',pages:1,posts:posts.length,unknownDate});
    return {posts,errors,coverage:listingCoverage(scope,{pages:1,rangeStart:account.since,stop:'date-cutoff',
      skippedOutside:4,resolved:posts.length,errors,unknownDate})};
  }});
  f.call('save-account','IG','example',from,null,through);
  const first=await f.update();
  assert.equal(first.phase,'complete');
  assert.equal(f.coverage().verifiedRange.since,from);
  assert.equal(f.coverage().scopes.reels.reachedEnd,false);
  uncertain=true;
  const second=await f.update();
  assert.equal(second.phase,'partial');
  assert.equal(second.success,first.success);
  assert.equal(second.igScopes.reels.unknownDate,11);
  assert.equal(second.counts.limited,0);
  assert.deepEqual(second.reasons,['unknown-date']);
});

test('signed history persists a partial date across restart, rechecks only it, and repairs without losing success',async t=>{
  let mode=0;
  const queries=[];
  const f=await fixture(t,{enumerate:async(_a,_s,url)=>{
    queries.push(new URL(url).searchParams.get('q'));
    return {posts:mode===1?[]:[{...post,expected:2,media:mode===2?[1,2].map(id=>({type:'image',id:String(id)})):[]}],errors:[]};
  },transfer:async(_media,file)=>{
    await fs.writeFile(file,png());
    return {quality:'best',width:1,height:1,ext:'png'};
  }});
  f.call('save-account','X','example',from,null,through);
  const first=await f.update();
  assert.equal(first.phase,'partial');
  assert.equal(first.counts.limited,2);
  const day=calendarDay(Date.parse(post.date));
  assert.equal(f.coverage().pending[0].day,day);
  assert.equal(f.coverage().xHistory.complete.length,2);
  assert.ok(!JSON.stringify(f.coverage()).includes(f.root));
  mode++;
  f.boot();
  await delay(0);
  const omitted=await f.update();
  assert.equal(omitted.phase,'partial');
  assert.equal(omitted.postIssues.length,1);
  assert.equal(omitted.counts.limited,2);
  assert.equal(f.coverage().pending.length,1);
  mode++;
  const repaired=await f.update();
  assert.equal(repaired.phase,'complete');
  assert.deepEqual(queries.slice(1),Array(2).fill('from:example since:2026-06-14 until:2026-06-16'));
  assert.deepEqual(f.coverage().pending,[]);
  assert.equal(f.coverage().verifiedRange.verifiedAt,repaired.success);
  f.call('save-account','X','example',null,'X:example',null);
  assert.equal(f.state().accounts[0].result.rangeChanged,true);
  const retry=await f.update(true);
  assert.notEqual(retry.phase,'complete');
  assert.equal(retry.success,repaired.success);
});
test('manual local inspection repairs Markdown for a covered X day without a second source call, flags damaged JSON',async t=>{
  let calls=0;
  const f=await fixture(t,{enumerate:async()=>{calls++;return {posts:[post],errors:[]};}});
  f.call('save-account','X','example',from,null,through);
  const first=await f.update();
  assert.equal(first.phase,'complete');
  const [record]=await scan(f.root);
  const md=path.join(record.folder,'index.md');
  const original=await fs.readFile(md,'utf8');
  await fs.writeFile(md,'edited');
  const repaired=await f.update(true);
  assert.equal(repaired.phase,'complete');
  assert.equal(await fs.readFile(md,'utf8'),original);
  assert.equal(calls,1);
  const meta=path.join(record.folder,'metadata.json');
  await fs.writeFile(meta,'{');
  const damaged=await f.update(true);
  assert.notEqual(damaged.phase,'complete');
  assert.equal(damaged.success,first.success);
  assert.ok(damaged.reasons.includes('archive-inconsistent'));
  assert.equal(await fs.readFile(meta,'utf8'),'{');
});

test('IG remaining detects a shorter caption after paging without re-transferring unchanged media',async t=>{
  let calls=0;
  const entry={...post,platform:'IG',url:'https://www.instagram.com/p/Test/',text:'longer caption',sourceKind:'web',
    media:[{id:'01',type:'image',width:1,height:1,order:1}]};
  const f=await fixture(t,{ig:async(_account,_jar,_signal,options)=>{
    const scope=options.scope||'posts';
    const posts=scope==='posts'?[entry]:[];
    await options.onPage(posts);
    return {posts:posts.map(p=>({...p,text:'短'})),errors:[],coverage:listingCoverage(scope,{...verifiedListing,resolved:posts.length})};
  },transfer:async(_m,file)=>{
    calls++;
    await fs.writeFile(file,png());
    return {ext:'png',quality:'best'};
  }});
  f.call('save-account','IG','example',from,null,through);
  const result=await f.update();
  assert.equal(result.phase,'complete');
  assert.equal(result.counts.versions,1);
  const [record]=await scan(f.root);
  assert.equal(record.text,'短');
  assert.equal(record.versions[0].text,entry.text);
  assert.equal(calls,1);
});

test('Timeline loops on pure 429, holds on pause after cooldown, then accepts stop',async t=>{
  let calls=0,resume;
  const f=await fixture(t,{enumerate:async()=>{calls++;return {posts:[post],errors:['rate-limit']};},
    wait:async(signal,n)=>{
      if(n===1)await new Promise(resolve=>{resume=resolve;});
      else await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
    }});
  f.call('save-account','X','example',from);
  const finish=f.update();
  await f.until(s=>s.job?.cooldownUntil && !!resume);
  f.call('control','pause');
  resume();
  await f.until(s=>s.job?.phase==='paused' && !s.job.cooldown);
  assert.equal(calls,1);
  f.call('control','resume');
  await f.until(s=>calls===2 && s.job.cooldown?.accountKey==='X:example');
  f.call('control','stop');
  const result=await finish;
  assert.equal(result.phase,'stopped');
  assert.equal(result.xHistory.state,'pending');
  assert.equal(result.counts.added,1);
  assert.deepEqual(f.waits,[900000,900000]);
});

test('single-post partial source opens a warning and still archives the matching post',async t=>{
  const f=await fixture(t,{enumerate:async()=>({posts:[post],errors:['rate-limit']})});
  await f.call('backup-post',post.url);
  assert.equal(f.dialogs[0].type,'warning');
  assert.match(f.dialogs[0].message,/限制請求/);
  assert.equal((await scan(f.root))[0].id,post.id);
});

test('coverage write failure leaves previous coverage intact and cannot advance success',async t=>{
  const options={enumerate:async()=>({posts:[post],errors:[]})};
  const f=await fixture(t,options);
  f.call('save-account','X','example',from,null,through);
  const first=await f.update();
  assert.equal(first.phase,'complete');
  const saved=f.coverage();
  options.failCoverage=true;
  const failed=await f.update();
  assert.equal(failed.phase,'partial');
  assert.deepEqual(failed.reasons,['storage']);
  assert.equal(failed.success,first.success);
  assert.deepEqual(f.coverage(),saved);
});

test('IG scope errors at end survive, do not advance verifiedRange and never start a known-ID cutoff',async t=>{
  let fail=false;
  const f=await fixture(t,{ig:async(account,jar,signal,options)=>{
    assert.equal(options.timelineDates instanceof Map,Boolean(account.since));
    assert.equal(options.knownCompleteIds,undefined);
    const scope=options.scope||'posts';
    const errors=fail && scope==='reels'?['reels-unverified']:[];
    const posts=scope==='posts'?[{...post,platform:'IG',url:'https://www.instagram.com/p/Example/'}]:[];
    options.onScan({stop:'end',pages:1,posts:posts.length});
    if(posts.length)await options.onPage(posts);
    return {posts,errors,coverage:listingCoverage(scope,{...verifiedListing,resolved:posts.length,errors})};
  }});
  f.call('save-account','IG','example',from,null,through);
  const first=await f.update();
  assert.equal(first.phase,'complete');
  fail=true;
  f.call('save-account','IG','example',null,'IG:example',null);
  const second=await f.update();
  assert.equal(second.phase,'partial');
  assert.equal(second.success,first.success);
  assert.deepEqual(second.reasons,['reels-unverified']);
  assert.equal(f.coverage().verifiedRange.since,from);
});

test('X media 429 resumes the same search after cooldown and ALT-only retry makes no transfer',async t=>{
  let attempts=0,reads=0;
  const f=await fixture(t,{enumerate:async()=>({
    posts:[{...post,expected:1,media:[{id:'image',type:'image',altState:++reads>2?'present':'unknown',alt:reads>2?'text':undefined}]}],
    errors:[]}),
    transfer:async(_media,file)=>{
      if(++attempts===1)throw Object.assign(Error('limited'),{code:'rate-limit'});
      await fs.writeFile(file,png());
      return {quality:'best',width:1,height:1,ext:'png'};
    }});
  f.call('save-account','X','example',from,null,through);
  const result=await f.update();
  assert.equal(result.phase,'complete');
  assert.equal(result.retryable,true);
  assert.equal(result.counts.failed,0);
  assert.equal(result.counts.limited,0);
  assert.equal(result.counts.added,1);
  assert.deepEqual(f.waits,[900000]);
  const retry=await f.update(true);
  assert.equal(retry.phase,'complete');
  assert.equal(retry.retryable,false);
  assert.equal(retry.success,result.success);
  assert.equal(retry.counts.skipped,1);
  assert.equal(attempts,2);
  assert.equal((await scan(f.root))[0].media[0].alt,'text');
});

test('a single dated or pinned item always needs history and a signed retry can repair an incomplete timeline post',async t=>{
  let timeline=0,searches=0;
  const f=await fixture(t,{enumerate:async(_account,_scope,url)=>{
    if(url.includes('/search?')){
      searches++;
      return {posts:[],errors:[]};
    }
    const old={...post,id:'123',date:'2019-01-01T00:00:00Z',pinned:true};
    if(++timeline===1)return {posts:[old,{...post,text:'',contentMissing:true}],errors:['rate-limit']};
    return {posts:[post],errors:[]};
  }});
  f.call('save-account','X','example',from);
  const result=await f.update();
  assert.equal(timeline,2);
  assert.ok(searches>0);
  assert.equal(result.phase,'complete');
  assert.deepEqual(result.postIssues,[]);
  assert.equal(result.counts.added,1);
  assert.equal(result.counts.versions,0,'first confirmed text fills an unknown field');
});

test('R062 IG reuses only owner-bound older dates with a matching shortcode from the local index',async t=>{
  const {shortcodeId}=require('../src/main/sns/instagramWeb');
  const records=['Old1','Old2','Old3','Old4'].map(code=>({...post,id:shortcodeId(code),kind:'reel',platform:'IG',
    url:'https://www.instagram.com/reel/'+code+'/',date:'2026-05-04T12:00:00Z'}));
  records[1].url=records[2].url;
  records[2].accountId='91';
  records[3].date=post.date;
  let dates;
  const f=await fixture(t,{archive:{scan:async()=>records.map(r=>({...r,folder:path.join(f.root,'IG','example')})),
    inspectSavedRecord:async()=>({pending:null})},
    ig:async(_a,_j,_s,opts)=>{
      const scope=opts.scope||'posts';
      if(scope==='reels')dates=opts.timelineDates;
      return {posts:[],errors:[],coverage:listingCoverage(scope,{...verifiedListing,resolved:0})};
    }});
  f.call('save-account','IG','example',from,null,through);
  f.db.set('accounts',f.db.get('accounts').map(a=>({...a,accountId:'17'})));
  await f.update();
  assert.deepEqual([...dates],[[records[0].id,{time:Date.parse(records[0].date),userId:'17',code:'Old1'}]]);
});

test('signed IG post, Story and highlight merge into two records with shared membership',async t=>{
  const f=await fixture(t,{ig:async(_a,_jar,_signal,options)=>{
    const scope=options.scope||'posts';
    const story=['story','highlight'].includes(scope);
    const posts=scope==='reels'?[]:[{...post,id:story?'42':'43',platform:'IG',kind:story?'story':'post',
      url:story?'https://www.instagram.com/stories/example/42/':'https://www.instagram.com/p/Test/',
      memberships:scope==='highlight'?[{id:'8',title:'Saved'}]:[]}];
    await options.onPage(posts);
    return {posts,errors:[],coverage:listingCoverage(scope,{...verifiedListing,resolved:posts.length})};
  }});
  f.call('save-account','IG','example',from,null,through);
  const result=await f.update();
  assert.equal(result.phase,'complete');
  const saved=await scan(f.root);
  assert.equal(saved.length,2);
  assert.deepEqual(saved.find(p=>p.id==='42').memberships,[{id:'8',title:'Saved'}]);
});

test('a media 429 stops more IG scopes and accounts but allows X work to finish',async t=>{
  const seen=[];
  const f=await fixture(t,{enumerate:async()=>({posts:[post],errors:[]}),
    ig:async(account,_jar,_signal,options)=>{
      seen.push(account.handle);
      const posts=[{...post,platform:'IG',url:'https://www.instagram.com/p/Example/',
        expected:1,media:[{id:'1',type:'image'}]}];
      await options.onPage(posts);
      return {posts,errors:[],coverage:listingCoverage('posts',{resolved:1})};
    },
    transfer:async()=>{throw Object.assign(Error('limited'),{code:'rate-limit'});}});
  for(const [platform,handle] of [['IG','example'],['IG','other'],['X','example']]){
    f.call('save-account',platform,handle,from,null,through);
  }
  f.call('start',null,false);
  await f.until(s=>!s.job);
  assert.deepEqual(seen,['example']);
  const results=f.state().accounts.map(a=>a.result);
  assert.equal(results[0].phase,'partial');
  assert.ok(results[0].reasons.includes('media-rate-limit'));
  assert.equal(results[1].phase,'failed');
  assert.equal(results[2].phase,'complete');
});

for(const flag of ['rateLimited','stderrTruncated']){
  test('IG keeps verified media, withholds success and reports '+flag+' after a successful transfer',async t=>{
    const scopes=[];
    const f=await fixture(t,{ig:async(_account,_jar,_signal,options)=>{
      const scope=options.scope||'posts';
      scopes.push(scope);
      const posts=scope==='posts'?[{...post,platform:'IG',url:'https://www.instagram.com/p/Test/',
        expected:1,media:[{id:'1',type:'image'}]}]:[];
      await options.onPage(posts);
      return {posts,errors:[],coverage:listingCoverage(scope,{...verifiedListing,resolved:posts.length})};
    },transfer:async(_media,file)=>{
      await fs.writeFile(file,png());
      return {ext:'png',quality:'best',[flag]:true};
    }});
    f.call('save-account','IG','example',from,null,through);
    const result=await f.update();
    assert.equal(result.phase,'partial');
    assert.ok(!result.success);
    assert.equal(result.counts.failed,0);
    assert.equal(result.reasons.includes('media-rate-limit'),flag==='rateLimited');
    assert.equal(result.reasons.includes('extractor'),flag==='stderrTruncated');
    assert.equal(scopes.length,flag==='rateLimited'?1:4);
    const [record]=await scan(f.root);
    assert.equal(record.media[0].integrity,'verified');
    assert.deepEqual(await fs.readFile(path.join(record.folder,record.media[0].file)),png());
  });
}

test('IG rejects an unproven empty scope even when other scopes carry evidence',async t=>{
  const f=await fixture(t,{ig:async(_account,_jar,_signal,options)=>{
    const scope=options.scope||'posts';
    const posts=scope==='posts'?[{...post,platform:'IG',url:'https://www.instagram.com/p/Test/'}]:[];
    return {posts,errors:[],coverage:listingCoverage(scope,scope==='story'?{}:{...verifiedListing,resolved:posts.length})};
  }});
  f.call('save-account','IG','example',from,null,through);
  const result=await f.update();
  assert.equal(result.phase,'partial');
  assert.ok(result.reasons.includes('stories-unverified'));
  assert.ok(!result.success);
});

for(const platform of ['X','TikTok']){
  test('R062 '+platform+' can recheck login during a signed transfer',async t=>{
    const url=platform==='X'?post.url:'https://www.tiktok.com/@example/photo/'+post.id;
    const item={...post,platform,url,expected:1,media:[{id:'img',type:'image',altState:'empty'}]};
    const list=async()=>({posts:[item],errors:[],authenticatedEvidence:true,
      coverage:listingCoverage('posts',{pages:1,resolved:1})});
    let checked,validate;
    const f=await fixture(t,{enumerate:list,tiktok:{creatorPosts:list,webPosts:list},
      remote:{verifyXViewer:async()=>true},
      transfer:async(_,file,_signal,credentials)=>{
        validate=credentials.validate;
        validate();
        checked=await f.call('check-login',platform);
        validate();
        await fs.writeFile(file,png());
        return {ext:'png',quality:'best'};
      }});
    if(platform==='TikTok')f.db.set('credentials.TikTok',Buffer.from([2]).toString('base64'));
    f.call('save-account',platform,post.account,from,null,through);
    const result=await f.update();
    assert.equal(checked?.status,'authenticated-access');
    assert.deepEqual(result.reasons,[]);
    assert.equal(result.phase,'complete');
    assert.equal(result.counts.added,1);
    assert.throws(validate,{name:'AbortError'});
  });
}

for(const action of ['recheck','reject','cancel','replace']){
  test('R062 IG shared session during backup and login '+action,async t=>{
    const {EventEmitter}=require('node:events');
    const {host,loginCookies}=require('../src/main/sns/sources').sites.IG;
    const win=new EventEmitter(),cookies=new EventEmitter();
    cookies.get=async()=>loginCookies.map(name=>({name,domain:'.'+host,path:'/',secure:true,value:'fixture'}));
    win.webContents=Object.assign(new EventEmitter(),{session:{cookies}});
    win.isDestroyed=()=>Boolean(win.closed);
    win.destroy=()=>{win.closed=true;win.emit('closed');};
    const resume=Promise.withResolvers(),probe=Promise.withResolvers();
    const shared={cookies:new Map([['fixture',true]])};
    const item={...post,platform:'IG',url:'https://www.instagram.com/p/Test/'};
    let box,validate,checking=false,scopes=0,final;
    const f=await fixture(t,{remote:{createRemoteWindow:()=>({win,load:async()=>{}})},
      ig:async(_account,content,_signal,options)=>{
        if(options.probe){
          checking=true;
          await probe.promise;
          return {posts:[item],errors:[],authenticatedEvidence:action!=='reject'};
        }
        scopes++;
        const scope=options.scope||'posts';
        const posts=scope==='posts'?[item]:[];
        if(scope==='posts'){
          validate=options.validate;
          box=options.sessionBox;
          Object.assign(box,{current:shared,jar:content});
          await resume.promise;
        }
        options.validate();
        return {posts,errors:[],coverage:listingCoverage(scope,{...verifiedListing,resolved:posts.length})};
      }});
    f.call('save-account','IG',post.account,from,null,through);
    if(action!=='recheck')await f.call('login','IG');
    const backup=f.update();
    await f.until(()=>Boolean(box));
    try{
      assert.throws(()=>f.call('clear-login','IG'),/busy/);
      const check=f.call('check-login','IG');
      await f.until(()=>checking);
      assert.doesNotThrow(validate);
      assert.ok(box.current===shared && box.jar && shared.cookies.size===1);
      if(action==='cancel')win.destroy();
      probe.resolve();
      const result=await check;
      assert.equal(result.status,({recheck:'authenticated-access',reject:'candidate-rejected',
        cancel:'aborted',replace:'authenticated-access'})[action]);
      assert.equal(result.accepted,action==='replace');
      if(action==='replace'){
        assert.throws(validate,{name:'AbortError'});
        assert.equal(shared.cookies.size,0);
        assert.ok(!box.current && !box.jar);
      }else{
        assert.doesNotThrow(validate);
        assert.ok(box.current===shared && box.jar && shared.cookies.size===1);
      }
    }finally{
      probe.resolve();
      resume.resolve();
      final=await backup;
    }
    if(action==='replace'){
      assert.ok(final.reasons.includes('aborted'));
      assert.notEqual(final.phase,'complete');
    }else{
      assert.equal(scopes,4);
      assert.equal(final.phase,'complete');
      assert.equal(final.counts.added,1);
    }
    if(action==='reject'){
      assert.equal(win.isDestroyed(),false);
      f.call('clear-login','IG');
      assert.equal(win.isDestroyed(),true);
      assert.equal(f.state().login.IG,'anonymous');
      assert.equal(f.db.has('credentials.IG'),false);
    }
  });
}

for(const changed of [false,true]){
  test('R062 retry after abort with '+(changed?'changed range':'current listing proof'),async t=>{
    let mode='initial';
    const f=await fixture(t,{enumerate:async()=>mode==='abort'?{posts:[],errors:['aborted']}:
      {posts:[{...post,expected:1,media:[{id:'img',type:'image',altState:mode==='initial'?'unknown':'empty'}]}],errors:[]},
      transfer:async(_,file)=>{
        await fs.writeFile(file,png());
        return {ext:'png',quality:'best'};
      }});
    f.call('save-account','X',post.account,from,null,through);
    const initial=await f.update();
    assert.equal(initial.retryable,true);
    mode='abort';
    const failed=await f.update(true);
    assert.ok(failed.reasons.includes('aborted'));
    if(changed)f.call('save-account','X',post.account,'2026-05-01',null,through);
    mode='repair';
    const repaired=await f.update(true);
    if(changed){
      assert.ok(repaired.reasons.includes('listing-incomplete'));
      assert.ok(repaired.reasons.includes('aborted'));
      assert.notEqual(repaired.phase,'complete');
    }else{
      assert.deepEqual(repaired.reasons,[]);
      assert.equal(repaired.phase,'complete');
    }
    assert.equal(repaired.success,initial.success);
    assert.equal(repaired.retryable,false);
  });
}

test('an expired saved login never reaches an authenticated tool or a probe',async t=>{
  const expired=require('../src/main/sns/login').pastedXSnapshot('synthetic','fixture').replaceAll('\t0\t','\t1\t');
  const files=[];
  const f=await fixture(t,{safeStorage:{decryptString:()=>expired},enumerate:async(_a,_s,_url,file)=>{
    files.push(file);
    return {posts:[],errors:['access']};
  }});
  f.call('save-account','X','example',from,null,through);
  await f.call('check-login','X');
  assert.equal(f.state().login.X,'expired');
  assert.equal(files.length,0);
  const result=await f.update();
  assert.ok(result.reasons.includes('expired'));
  assert.ok(files.every(file=>!file));
});

test('a saved session expiring during X cooldown cannot be used by the retry',async t=>{
  const realNow=Date.now;
  let clock=realNow(),signed=0;
  const expiry=Math.floor(clock/1000)+600;
  const jar=require('../src/main/sns/login').pastedXSnapshot('fixture','synthetic').replaceAll('\t0\t','\t'+expiry+'\t');
  t.mock.method(Date,'now',()=>clock);
  const f=await fixture(t,{safeStorage:{decryptString:()=>jar},enumerate:async(_a,_s,_url,file)=>{
    if(file)signed++;
    return {posts:[],errors:[signed===1 && file?'rate-limit':'access']};
  },wait:async()=>{clock+=900000;}});
  f.call('save-account','X','example',from,null,through);
  const result=await f.update();
  assert.equal(signed,1);
  assert.ok(result.reasons.includes('expired'));
  assert.equal(result.success,undefined);
});

test('clearing a login revokes a completed IG probe even when its abort controller is gone',async t=>{
  let validate;
  const f=await fixture(t,{ig:async(_account,_content,_signal,options)=>{
    validate=options.validate;
    return {posts:[{...post,platform:'IG'}],errors:[],authenticatedEvidence:true};
  }});
  f.call('save-account','IG','example');
  await f.call('check-login','IG');
  assert.equal(f.state().login.IG,'authenticated-access');
  assert.ok(validate());
  f.call('clear-login','IG');
  assert.throws(validate,{name:'AbortError'});
  assert.equal(f.state().login.IG,'anonymous');
  assert.equal(f.state().loginAccess.IG,undefined);
});

test('only the lock holder creates Store and restores and focuses the first window',async t=>{
  const other=await fixture(t,{lock:false});
  assert.equal(other.stores(),0);
  assert.equal(other.quits(),1);
  const first=await fixture(t,{minimized:true});
  assert.equal(first.stores(),1);
  first.secondInstance();
  assert.deepEqual(first.windowActions,['restore','show','focus']);
  assert.equal(first.quits(),0);
});

test('interrupted operation marker survives restart without dispatching another backup',async t=>{
  let calls=0;
  const f=await fixture(t,{enumerate:async()=>{calls++;return {posts:[],errors:[]};}});
  f.db.set('accounts',[{key:'X:example',handle:'example',platform:'X',result:{phase:'running'}}]);
  f.db.set('operationV1',{version:1,kind:'backing-up'});
  f.boot();
  await delay(0);
  assert.equal(f.state().interrupted,true);
  assert.equal(f.state().accounts[0].result.phase,'stopped');
  assert.equal(f.state().job,null);
  assert.equal(calls,0);
});
