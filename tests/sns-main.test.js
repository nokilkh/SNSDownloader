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
    assert.equal(options.coveragePolicy.requireEnd,true);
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
