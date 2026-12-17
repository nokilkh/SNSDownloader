const test=require('node:test');
const assert=require('node:assert/strict');
const {normalizeRanges,addRange,subtractRange,subtractPendingDays,closedRanges,rangeContains,
  coverageIdentity,readCoverage,calendarDay,dayMs}=require('../src/main/sns/coverage');
const root={real:'/synthetic',dev:4,ino:7};
const account={platform:'X',key:'X:example'};
const id='12345678901234567890';

test('a verified week cannot cover all earlier dates or an open end',()=>{
  const week={since:'2026-01-01',until:'2026-01-07'};
  assert.ok(!rangeContains(week,{since:null,until:null}));
  assert.ok(!rangeContains(week,{...week,until:null}));
  assert.ok(!rangeContains({...week,until:null},{since:null,until:null}));
  assert.ok(rangeContains({since:null,until:null},week));
  assert.ok(rangeContains(week,{since:'2026-01-07',until:'2026-01-07'}));
  assert.ok(!rangeContains(null,week));
});

test('coverage identity follows the real root, filesystem identity and confirmed account ID',()=>{
  const hash=coverageIdentity(root,account,id);
  assert.match(hash,/^[a-f0-9]{64}$/);
  for(const patch of [{real:'/second'},{dev:5},{ino:8}])assert.notEqual(coverageIdentity({...root,...patch},account,id),hash);
  assert.notEqual(coverageIdentity(root,account,'123'),hash);
  assert.equal(coverageIdentity(root,account,null),null);
  assert.equal(coverageIdentity(root,account,123),null);
});

test('legacy xHistoryHK proves only searched intervals, preserving the original and subtracting known gaps',()=>{
  const hash=coverageIdentity(root,account,id),key='xHistoryHK.'+hash;
  const store=new Map([[key,[[10,15]]]]);
  const pending=[{key:'X:'+id+':1',day:12,scope:'posts',issues:['unavailable'],mediaIds:['1']}];
  const state=readCoverage(store,root,account,id,{verifiedDays:[10,11,12,13],pending});
  assert.deepEqual(state.value.xHistory,{searched:[[10,15]],complete:[[10,12],[13,14]]});
  assert.deepEqual(store.get(key),[[10,15]]);
  assert.equal(store.has(state.key),false);
  store.set(state.key,JSON.parse(JSON.stringify(state.value)));
  assert.deepEqual(readCoverage(store,root,account,id).value.pending,pending);
  assert.deepEqual(readCoverage(store,{...root,ino:8},account,id).value.xHistory.complete,[]);
  assert.doesNotMatch(JSON.stringify(state.value),/synthetic/);
});

test('half-open ranges merge across years, split for one day, reject invalid entries and leave HK today open',()=>{
  const day=Date.parse('2027-01-01')/dayMs;
  assert.deepEqual(normalizeRanges([null,[],{},[2,1],[0,0],[NaN,4],['2',4],[1,2,3]]),[]);
  assert.deepEqual(normalizeRanges({}),[]);
  const ranges=addRange([[day-32,day-1],[day,day+32],[day-2,day]],day+1,day+3);
  assert.deepEqual(ranges,[[day-32,day+32]]);
  assert.deepEqual(subtractPendingDays(ranges,[{day}]),[[day-32,day],[day+1,day+32]]);
  assert.deepEqual(subtractRange(ranges,day-1,day),[[day-32,day-1],[day,day+32]]);
  assert.deepEqual(closedRanges(ranges,calendarDay(Date.parse('2026-12-31T16:00:00Z'))),[[day-32,day]]);
});

test('legacy issues with no metadata cannot silently certify a month or leak the original URL',()=>{
  const old={...account,handle:'example',result:{postIssues:[{url:'https://x.com/example/status/54',failed:1}]}};
  const hash=coverageIdentity(root,old,id);
  const store=new Map([['xHistoryHK.'+hash,[[10,12]]]]);
  const state=readCoverage(store,root,old,id,{verifiedDays:[10,11]});
  assert.equal(state.value.pending[0].key,'X:'+id+':54');
  assert.deepEqual(state.value.xHistory.complete,[]);
  assert.doesNotMatch(JSON.stringify(state.value),/https/);
});
