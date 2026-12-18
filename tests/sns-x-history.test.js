const test=require('node:test');
const assert=require('node:assert/strict');
const {scanHistory}=require('../src/main/sns/xHistory');
const day=86400000;
const now=Date.parse('2026-11-22T12:00:00Z');
const floor=Math.floor(now/day)-74;

test('continues across empty slices, preserves partial rows and resumes only unfinished closed dates',async()=>{
  let ranges=[],last,limit=true;
  const saved=new Set(),queries=[];
  const run=()=>scanHistory({floor,now,ranges,report:r=>{last=r;},commit:r=>{ranges=r;},
    search:async(from,until)=>{
      queries.push([from,until]);
      if(from==='2026-09-30')return {posts:[{id:'old',date:from+"T16:00:00Z"}],errors:limit?['rate-limit']:[]};
      return {posts:[],errors:[]};
    },save:async posts=>{for(const p of posts)saved.add(p.id);return [];}});
  assert.deepEqual(await run(),['rate-limit']);
  assert.ok(saved.has('old'));
  assert.equal(last.state,'pending');
  const pending=queries.at(-1);
  queries.length=0;
  limit=false;
  assert.deepEqual(await run(),[]);
  assert.deepEqual(queries[1],pending);
  assert.deepEqual(queries[0],['2026-11-21','2026-11-23']);
  assert.equal(queries.at(-1)[0],'2026-09-08');
  assert.equal(last.state,'searched');
});

test('splits dense windows before committing coverage, abort and write failure leave the window pending',async()=>{
  const calls=[],commits=[];
  await assert.rejects(scanHistory({floor,now,report(){},commit:r=>commits.push(r),
    search:async(from,until)=>{
      calls.push([from,until]);
      return {posts:Array.from({length:calls.length===1?200:1},(_,i)=>({id:i,date:from+"T16:00:00Z"})),errors:[]};
    },save:async()=>{if(calls.length===2)throw Error('cancelled');return [];}}),/cancelled/);
  assert.deepEqual(calls,[['2026-10-31','2026-11-23'],['2026-11-11','2026-11-23']]);
  assert.deepEqual(commits,[]);
});

test('January to June saves each Hong Kong month and waits 15 minutes on repeated June limits',async()=>{
  const events=[];
  let limits=2;
  await scanHistory({floor:Date.parse('2019-01-01')/day,until:Date.parse('2019-07-01')/day,
    search:async(from,end)=>{events.push('search '+end);return {posts:[{date:from+'T16:00:00Z'}],errors:limits-->0?['rate-limit']:[]};},
    save:async posts=>{assert.equal(posts.length,1);events.push('save');return [];},
    wait:async ms=>{assert.equal(ms,900000);events.push('wait');},commit(){},report(){}});
  assert.deepEqual(events,['search 2019-07-01','save','wait','search 2019-07-01','save','wait',
    ...['07','06','05','04','03','02'].flatMap(m=>['search 2019-'+m+'-01','save'])]);
});

const {runXWithCooldown}=require('../src/main/sns/xHistory');
const {summarizeRecord}=require('../src/main/sns/backupResult');
test('R060 a saved video awaiting verification does not reopen an enumerated HK day',async()=>{
  const start=Date.parse('2026-06-01')/day,end=start+17;
  const pending={day:start+4,key:'X:17:23',issues:['video-quality-unverified'],mediaIds:['clip']};
  let state,phase,calls=0;
  const run=()=>scanHistory({now,floor:start,until:end,ranges:state?.completeRanges,
    searchedRanges:state?.searchedRanges,pending:state?.pending,
    search:async()=>{calls++;return {posts:[{date:'2026-06-04T16:00:00Z'}],errors:[]};},
    save:async()=>({pending:[pending],errors:[]}),commitCoverage:value=>{state=value;},report:r=>{phase=r.state;}});
  assert.deepEqual(await run(),[]);
  assert.deepEqual(state.completeRanges,[[start,end]]);
  assert.deepEqual(state.pending,[pending]);
  assert.equal(phase,'searched');
  assert.deepEqual(await run(),[]);
  assert.equal(calls,1);
});

test('two limited items reopen only June 15 and survive restart and omission until repaired',async()=>{
  const start=Date.parse('2026-06-01')/day,end=start+30;
  const record={platform:'X',accountId:'1',id:'2',date:'2026-06-14T16:00:00Z',missing:2,media:[]};
  const {key,pending,limited,failed}=summarizeRecord(record);
  assert.equal(failed,0);
  assert.equal(limited,2);
  let state,mode=0;
  const calls=[];
  const run=()=>scanHistory({now,floor:start,until:end,ranges:state?.completeRanges,
    searchedRanges:state?.searchedRanges,pending:state?.pending,
    search:async(from,to)=>{calls.push([from,to]);return {posts:mode===1?[]:[record],errors:[]};},
    save:async()=>({errors:[],pending:mode?[]:[pending],resolvedKeys:mode===2?[key]:[]}),
    commitCoverage:value=>{state=JSON.parse(JSON.stringify(value));}});
  assert.deepEqual(await run(),['history-pending']);
  assert.deepEqual(state.searchedRanges,[[start,end]]);
  assert.deepEqual(state.completeRanges,[[start,start+14],[start+15,end]]);
  assert.equal(state.pending[0].day,start+14);
  mode++;
  assert.deepEqual(await run(),['history-pending']);
  assert.equal(state.pending[0].key,key);
  mode++;
  assert.deepEqual(await run(),[]);
  assert.deepEqual(state.completeRanges,[[start,end]]);
  assert.deepEqual(state.pending,[]);
  assert.deepEqual(calls.slice(1),Array(2).fill(['2026-06-14','2026-06-16']));
});

test('timeline and history use three 900000 ms cooldowns, save every partial batch, and recheck before resuming',async()=>{
  let attempts=0,saved=0,checks=0;
  const waits=[];
  const result=await runXWithCooldown({
    read:async()=>({posts:[++attempts],errors:attempts<4?['rate-limit']:[]}),
    save:async posts=>{saved+=posts.length;return {errors:[]};},
    wait:async ms=>waits.push(ms),ensureStorage:async()=>{checks++;}});
  assert.deepEqual(result.errors,[]);
  assert.deepEqual(waits,[900000,900000,900000]);
  assert.equal(checks,4);
  assert.equal(saved,4);
});

test('cooldown cancellation prevents another search and mixed network errors do not loop',async()=>{
  const controller=new AbortController();
  let attempts=0;
  await assert.rejects(scanHistory({floor,now,signal:controller.signal,
    search:async()=>{attempts++;return {posts:[],errors:['rate-limit']};},
    save:async()=>[],wait:async()=>controller.abort()}),{name:'AbortError'});
  assert.equal(attempts,1);
  const result=await runXWithCooldown({read:async()=>({posts:[],errors:['rate-limit','network']}),
    save:async()=>[],wait:async()=>assert.fail('mixed errors must stop')});
  assert.deepEqual(result.errors,['rate-limit','network']);
});

test('a reopened HK day overrides earlier proof and keeps both adjacent spans sealed',async()=>{
  const calls=[];
  const date=Date.parse('2026-06-15')/day;
  await scanHistory({now,floor:date-5,until:date+5,ranges:[[date-5,date+5]],reopened:[date,date],
    search:async(...args)=>{calls.push(args);return {posts:[],errors:[]};},save:async()=>[]});
  assert.deepEqual(calls,[['2026-06-14','2026-06-16']]);
});
