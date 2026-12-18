const test = require('node:test');
const assert = require('node:assert/strict');
const { accessStatus, shouldTrySavedLogin, loginSnapshot, importCookieSnapshot, checkAccountAccess, pastedXSnapshot } = require('../src/main/sns/login');

test('access requires an authenticated session, positive viewer identity and verified target together',async()=>{
  const account={platform:'TikTok',handle:'sample'};
  const result={posts:[{}],errors:[],status:200};
  const context={accessMode:'authenticated',sessionValid:true,authenticatedEvidence:true,downloadAccessVerified:true};
  const check=options=>checkAccountAccess(account,async()=>result,null,options);
  assert.equal(await check({...context,accessMode:'public'}),'public-access');
  assert.equal(await check(context),'authenticated-access');
  for(const key of ['sessionValid','authenticatedEvidence','downloadAccessVerified']){
    assert.equal(await check({...context,[key]:false}),'unverified');
  }
  assert.equal(await check({...context,expired:true}),'expired');
  assert.equal(accessStatus({status:200},null,context),'empty');
  assert.equal(accessStatus({...result,errors:['rate-limit']},null,context),'rate-limit');
  assert.equal(await checkAccountAccess(account,async()=>({posts:[],errors:['access']}),
    async()=>result,context),'videos-access');
});

test('IG requires a session actor distinct from the target author field and rejects session removal',async()=>{
  const {instagramWebPosts}=require('../src/main/sns/instagramWeb');
  const account={platform:'IG',handle:'target'};
  const content=loginSnapshot(['sessionid','csrftoken'].map(name=>({domain:'.instagram.com',
    path:'/',name,value:'fixture',secure:true})),'IG');
  const node={pk:'111',code:'Demo',user:{pk:'123',username:'target'},taken_at:1795000000,
    media_type:1,image_versions2:{candidates:[{url:'https://scontent.cdninstagram.com/test.jpg',width:1,height:1}]}};
  const page={data:{xdt_api__v1__feed__user_timeline_graphql_connection:{
    edges:[{node}],page_info:{has_next_page:false}
  }}};
  for(const [actor,clear,expected] of [['999',false,true],['0',false,false],['999bad',false,false],['999',true,false]]){
    const home='["DTSGInitialData",[],{"token":"sample"}] ["LSD",[],{"token":"test"}] {"IG_USER_EIMU":"'+actor+'"}';
    const result=await instagramWebPosts(account,content,new AbortController().signal,{probe:true,fetcher:async url=>
      url.endsWith('/')?new Response(home):Response.json(page,clear?{headers:{'set-cookie':'sessionid=; Max-Age=0; Path=/'}}:{})});
    assert.equal(result.authenticatedEvidence,expected);
    if(expected)assert.equal(result.posts[0].accountId,'123');
  }
});

test('pasted X credentials create a scoped cookie jar and require two valid values', () => {
  const result=pastedXSnapshot(' fixture-auth\n','fixture-csrf ');
  assert.match(result,/\.x\.com\tTRUE\t\/\tTRUE\t0\tauth_token\tfixture-auth/);
  assert.match(result,/\tct0\tfixture-csrf/);
  for(const values of [['','fixture'],['fixture','broken\nvalue'],['fixture','a'.repeat(4097)],[null,'fixture']]){
    assert.throws(()=>pastedXSnapshot(...values),{message:'invalid-x-values'});
  }
});

test('X and IG preserve partial coverage when the primary authenticated list is unavailable', async () => {
  for (const [platform, primary, alternate, failure] of [
    ['X','/tweets','/posts','access'],['IG','/posts/','/reels/','profile-unverified']
  ]) {
    const seen=[];
    const status=await checkAccountAccess({platform,handle:'Example'},async (_scope,url)=>{
      seen.push(url);
      return url.endsWith(alternate)?{posts:[{}],errors:[]}:{posts:[],errors:[failure]};
    });
    assert.equal(status,platform==='X'?'posts-access':'reels-access');
    assert.equal(seen.length,2);
    assert.ok(seen[0].endsWith(primary),`Expected primary URL to end with ${primary}, got ${seen[0]}`);
    assert.ok(seen[1].endsWith(alternate),`Expected fallback URL to end with ${alternate}, got ${seen[1]}`);
  }
  let attempts=0;
  assert.equal(await checkAccountAccess({platform:'X',handle:'Example'},async ()=>{
    attempts++;return {posts:[],errors:['rate-limit']};
  }),'rate-limit');
  assert.equal(attempts,1);

  attempts=0;
  assert.equal(await checkAccountAccess({platform:'X',handle:'Example'},async ()=>{
    attempts++;throw Object.assign(new Error('outdated'), {code:'outdated-tool'});
  }),'outdated-tool');
  assert.equal(attempts,1);

  assert.equal(await checkAccountAccess({platform:'X',handle:'Example'},async (_scope,url)=>
    url.endsWith('/posts') ? {posts:[],errors:['rate-limit']} : {posts:[],errors:['access']}
  ),'rate-limit');

  assert.equal(await checkAccountAccess({platform:'X',handle:'Example'},async (_scope,url)=>{
    if (url.endsWith('/posts')) throw Object.assign(new Error('Command failed'), {stderr:'HTTP Error 429 Too Many Requests'});
    return {posts:[],errors:['access']};
  }),'rate-limit');

  assert.equal(await checkAccountAccess({platform:'X',handle:'Example'},async (_scope,url)=>{
    if (url.endsWith('/posts')) throw Object.assign(new Error('Timed out'), {name:'TimeoutError', killReason:'timeout', killed:true});
    return {posts:[],errors:['access']};
  }),'timeout');

  assert.equal(await checkAccountAccess({platform:'X',handle:'Example'},async (_scope,url)=>
    url.endsWith('/posts') ? {posts:[{}],errors:['rate-limit']} : {posts:[],errors:['access']}
  ),'rate-limit');

  assert.equal(await checkAccountAccess({platform:'IG',handle:'Example'},async (_scope,url)=>{
    if (url.endsWith('/reels/')) throw Object.assign(new Error('Timed out'), {name:'TimeoutError', killReason:'timeout', killed:true});
    return {posts:[],errors:['profile-unverified']};
  }),'timeout');
});

test('TikTok reports public video access separately from a blocked signed-in timeline', async () => {
  const account={platform:'TikTok',handle:'example'};
  const blocked=async ()=>({posts:[],errors:['forbidden']});
  const videos=async ()=>({posts:[{}],errors:['photos-unverified']});
  assert.equal(await checkAccountAccess(account,blocked,videos),'videos-access');
  assert.equal(await checkAccountAccess(account,blocked,async()=>({posts:[],errors:['photos-unverified']})),'forbidden');
  assert.equal(await checkAccountAccess(account,blocked,async()=>({posts:[],errors:['rate-limit']})),'rate-limit');
  assert.equal(await checkAccountAccess(account,blocked,async()=>{
    throw Object.assign(new Error('ECONNRESET'), {stderr:'network connection failed'});
  }),'network');
  assert.equal(await checkAccountAccess(account,async()=>({posts:[{}],errors:[]}),async()=>{
    assert.fail('fallback should not run when the primary list is readable');
  }),'public-access');
});

test('login access distinguishes actual posts from access denial, timeout and empty results', () => {
  assert.equal(accessStatus({posts:[{}], errors:[]}), 'public-access');
  assert.equal(accessStatus({posts:[{}], errors:['access']}), 'partial-access');
  assert.equal(accessStatus({posts:[], errors:['access']}), 'access');
  assert.equal(accessStatus({posts:[], errors:['outdated-tool']}), 'outdated-tool');
  assert.equal(accessStatus({posts:[], errors:['timeout']}), 'timeout');
  assert.equal(accessStatus({posts:[], errors:[]}), 'empty');
  assert.equal(accessStatus(null, Object.assign(new Error(), {killed:true})), 'timeout');
  assert.equal(accessStatus(null, Object.assign(new Error('Timed out'), {name:'TimeoutError', killReason:'timeout', killed:true, stderr:'item 1429519 failed'})), 'timeout');
  assert.equal(accessStatus(null, Object.assign(new Error('Timed out'), {name:'TimeoutError', killReason:'timeout', killed:true, stdout:'[[-1,{"error":"RateLimitError","message":""}]]', stderr:''})), 'rate-limit');
  assert.equal(accessStatus(null, Object.assign(new Error('Command failed'), {killed:true, stderr:'[twitter][warning] Waiting until 12:00 (rate limit)'})), 'rate-limit');
  assert.equal(accessStatus(null, Object.assign(new Error('Command failed'), {killed:true, stderr:'login required\nHTTP Error 429 Too Many Requests'})), 'rate-limit');
  assert.equal(accessStatus(null, Object.assign(new Error('Command failed'), {killed:true, stderr:"AbortExtraction: 'Could not authenticate you'"})), 'access');
  assert.equal(accessStatus(null, Object.assign(new Error('Command failed'), {killed:true, stderr:'HTTP Error 403 Forbidden'})), 'forbidden');
  assert.equal(accessStatus(null, Object.assign(new Error('Timed out'), {name:'TimeoutError', stderr:'429 rate limit'})), 'rate-limit');
  assert.equal(accessStatus(null, Object.assign(new Error('Aborted'), {name:'AbortError', code:'ABORT_ERR', killReason:'abort', killed:true})), 'aborted');
  assert.equal(accessStatus(null, Object.assign(new Error('Max buffer'), {code:'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', killReason:'maxBuffer', killed:true})), 'extractor');
  assert.equal(accessStatus(null, Object.assign(new Error('Outdated'), {code:'outdated-tool'})), 'outdated-tool');
});

test('saved login is tried after a TikTok extractor failure, but not after rate limits or outdated tools', () => {
  assert.equal(shouldTrySavedLogin({posts:[],errors:['extractor']}),true);
  assert.equal(shouldTrySavedLogin({posts:[],errors:['rate-limit']}),false);
  assert.equal(shouldTrySavedLogin({posts:[],errors:['outdated-tool']}),false);
  assert.equal(shouldTrySavedLogin({posts:[{}],errors:[]}),false);
});

test('snapshot detects same-session cookie changes and excludes foreign cookies', () => {
  const base={domain:'.instagram.com',path:'/',secure:true,httpOnly:true};
  const marker={...base,name:'sessionid',value:'fixture-session'};
  const csrf={...base,name:'csrftoken',value:'first'};
  const foreign={...base,domain:'.example.com',name:'other',value:'fixture-foreign'};
  const before=loginSnapshot([marker,csrf,foreign],'IG');
  const after=loginSnapshot([marker,{...csrf,value:'second'}],'IG');
  assert.ok(before);
  assert.notEqual(before,after);
  assert.equal(before,loginSnapshot([csrf,marker],'IG'));
  assert.equal(before.includes('fixture-foreign'),false);
  assert.equal(loginSnapshot([csrf],'IG'),null);
  assert.equal(loginSnapshot([marker],'IG'),null);
});

test('imports X JSON with legacy domains, preserving expiration and dropping foreign cookies', () => {
  const make = (name, domain, value = 'synthetic') => ({name, domain, value, path:'/', expirationDate:200, secure:true, httpOnly:true});
  const results = importCookieSnapshot(JSON.stringify([
    make('auth_token','.twitter.com'), make('ct0','x.com'),
    make('tracking','x.com.example','foreign-value')
  ]),'X',100);
  assert.match(results, /#HttpOnly_\.x\.com\tTRUE\t\/\tTRUE\t200\tauth_token\tsynthetic/);
  assert.match(results, /ct0\tsynthetic/);
  assert.doesNotMatch(results, /foreign-value|twitter\.com/);
});

test('requires both active cookies on the downloader host and validates the import format', () => {
  const jar = (domain, expiry) => '# Netscape HTTP Cookie File\n' +
    '.instagram.com\tTRUE\t/\tTRUE\t0\tsessionid\tfixture\n' +
    domain + '\tFALSE\t/\tTRUE\t' + expiry + '\tcsrftoken\tfixture\n';
  assert.match(importCookieSnapshot(jar('www.instagram.com',200),'IG',100), /csrftoken/);
  for (const source of [jar('www.instagram.com',100), jar('i.instagram.com',200), jar('badinstagram.com',200)]) {
    assert.throws(() => importCookieSnapshot(source,'IG',100), {message:'missing-session'});
  }
  assert.throws(() => importCookieSnapshot('[]','IG'), {message:'invalid-cookie-file'});
  assert.throws(() => importCookieSnapshot(jar('www.instagram.com',200),'TikTok'), {message:'invalid-cookie-file'});
  assert.throws(() => importCookieSnapshot('x'.repeat(1048577),'X'), {message:'invalid-cookie-file'});
});

test('main process language changes accept exactly the supported UI locales',async t=>{
  const f=await require('./sns-main-fixture').fixture(t);
  for(const value of ['en','ja','zh-Hant']){
    f.call('language',value);
    for(const invalid of ['fr','en-US',null,12])f.call('language',invalid);
    assert.equal(f.call('state').lang,value);
  }
});

test('platform snapshots strip unrelated first-party cookies, sibling subdomains and non-root paths',()=>{
  for(const [platform,site] of Object.entries(require('../src/main/sns/sources').sites)){
    const make=name=>({name,domain:'.'+site.host,path:'/',secure:true,value:'fixture'});
    const required=site.loginCookies.map(make);
    const extra={...required[0],value:'unrelated'};
    const result=loginSnapshot([...required,make('tracking'),{...extra,path:'/other'},
      {...extra,domain:'cdn.'+site.host}],platform);
    assert.equal(result,loginSnapshot(required,platform));
    assert.doesNotMatch(result,/tracking|unrelated/);
  }
});
