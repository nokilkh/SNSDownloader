const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {inspectGalleryDlCapabilities}=require('../scripts/check-gallery-routes');
const {ensureXGalleryDlCapabilities,resolveXRoutes,normalize,routes}=require('../src/main/sns/sources');
const {checkAccountAccess}=require('../src/main/sns/login');
const {fixture,post,from,through}=require('./sns-main-fixture');
const account={handle:'example',platform:'X'};
const common={search:'search_timeline','status/123':'tweet_result_by_rest_id'};
const profiles={
  'combined-tweets':{...common,tweets:'user_tweets_and_replies',posts:'user_original_timeline',with_replies:'user_replies'},
  'legacy-with-replies':{...common,tweets:'user_tweets',with_replies:'user_tweets_and_replies'},
  unknown:{}
};
function simulate(profile){
  return async(exe,args)=>{
    if(args.includes('--version'))return {stdout:'1.32.22'};
    assert.ok(args.includes('--config-ignore') && args.includes('-E') && args.includes('-X'));
    assert.ok(args.includes('https://x.com/fixture/posts'));
    return {stdout:'"twitter" / "tweets"\n'.repeat(5)+'SNS_ROUTES='+JSON.stringify(profiles[profile])};
  };
}
for(const [profile,methods] of Object.entries(profiles))test('same -E and version, actual route '+profile,async()=>{
  const capabilities=await inspectGalleryDlCapabilities('fixture',{runner:simulate(profile)});
  assert.equal(capabilities.x.profile,profile);
  assert.equal(capabilities.x.repliesIncluded,profile!=='unknown');
  const resolved=resolveXRoutes(account,capabilities);
  assert.equal(routes(account,capabilities)[0][1],resolved.primary);
  const tried=[];
  await checkAccountAccess(account,async(_scope,url)=>{tried.push(url);return {posts:[],errors:['access']};},null,{capabilities});
  assert.deepEqual(tried,[resolved.primary,resolved.fallback]);
  if(profile==='unknown')return;
  assert.equal(methods[resolved.primary.split('/').at(-1)],'user_tweets_and_replies');
  assert.equal(methods.search,'search_timeline');
  const row=(id,extra={})=>[2,{tweet_id:String(id),author:{name:'example',id:'17'},content:'original',...extra}];
  const posts=normalize(account,'posts',[row(1),row(2,{reply_id:'8'}),row(3,{author:{name:'other',id:'8'},reply_id:'1'}),
    row(4,{retweet_id:'2'}),row(5,{quote_id:'1',author:{id:'8',name:'other'}}),
    [3,'https://pbs.twimg.com/media/p.jpg',{...row(1)[1],description:'ALT',extension:'jpg'}]]);
  assert.deepEqual(posts.map(p=>p.kind),['post','reply']);
  assert.equal(posts[0].text,'original');
  assert.equal(posts[0].media[0].alt,'ALT');
  assert.equal(normalize(account,'posts',[row(6,{date:'2026-12-01 11:00:00'})])[0].date,'2026-12-01T11:00:00.000Z');
});
test('unknown routes preserve posts, never complete account coverage',async t=>{
  const f=await fixture(t,{enumerate:async()=>({posts:[post],errors:[]}),
    sources:{ensureXGalleryDlCapabilities:async()=>({x:{profile:'unknown'}})}});
  f.call('save-account','X','example',from);
  const result=await f.update();
  assert.equal(result.phase,'partial');
  assert.ok(result.reasons.includes('tool-capability-unverified'));
  assert.equal(result.counts.added,1);
});
test('changed bytes invalidate cached capabilities even at identical version and stamp',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'sns-route-cache-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const file=path.join(dir,'tool');
  let profile='combined-tweets',calls=0;
  const runner=(name,args)=>{if(args.includes('-E'))calls++;return simulate(profile)(name,args);};
  runner.resolve=()=>({path:file,stamp:'same'});
  await fs.writeFile(file,'a');
  for(let i=0;i<2;i++)assert.equal((await ensureXGalleryDlCapabilities(null,runner)).x.profile,profile);
  assert.equal(calls,1);
  profile='unknown';await fs.writeFile(file,'b');
  assert.equal((await ensureXGalleryDlCapabilities(null,runner)).x.profile,profile);
  assert.equal(calls,2);
});
