const assert=require('node:assert/strict');
const {accountPage}=require('../src/main/sns/tiktokWeb');
const {checkAccountAccess}=require('../src/main/sns/login');
const account={handle:'sample',platform:'TikTok'};
const item={author:{uniqueId:'sample',id:'100'},id:'7710980391611518226',createTime:110,
  imagePost:{images:[{imageURL:{urlList:['https://cdn.tiktokcdn.com/1.jpg']}},{imageURL:{urlList:[]}}]}};
const page={itemList:[item],statusCode:0,hasMore:true};
const partial=accountPage(account,page);
assert.equal(partial.incomplete,true);
assert.equal(partial.posts[0].expected,2);
assert.equal(partial.posts[0].media.length,1);
assert.equal(accountPage({...account,handle:'other'},page).posts.length,0);
assert.throws(()=>accountPage(account,{...page,statusCode:1}));
checkAccountAccess(account,async()=>({posts:[],errors:['tiktok-empty-body']}),async()=>({posts:[{}]}))
  .then(status=>assert.equal(status,'videos-empty-body')).catch(error=>{console.error(error);process.exitCode=1;});

const {test}=require('node:test');
const {creatorPosts}=require('../src/main/sns/tiktokWeb');
const {mediaURL}=require('../src/main/sns/sources');

test('TikTok primary timeout still checks the independent public video listing',async()=>{
  const timedOut=async()=>{throw Object.assign(new Error('deadline'),{killed:true});};
  assert.equal(await checkAccountAccess(account,timedOut,async()=>({posts:[{}]})),'videos-access');
  assert.equal(await checkAccountAccess(account,timedOut,async()=>({posts:[]})),'timeout');
});

test('mediaURL and accountPage accept numbered TikTok webapp-prime CDN hosts while rejecting web pages',()=>{
  assert.equal(mediaURL('https://v19-webapp-prime.tiktok.com/video/tos/useast2a/sample.mp4'),true);
  assert.equal(mediaURL('https://v77-webapp-prime.tiktok.com/video/tos/useast2a/sample.mp4'),true);
  assert.equal(mediaURL('https://www.tiktok.com/@sample/video/7710980391611518226'),false);
  const videoItem={
    author:{uniqueId:'sample',id:'100',secUid:'MS4wLjABAAAA1234567890abcdef'},
    id:'7710980391611518226',createTime:1700000000,desc:'hello',
    video:{width:1080,height:1920,bitrateInfo:[{Bitrate:1000,PlayAddr:{Width:1080,Height:1920,UrlList:['https://v19-webapp-prime.tiktok.com/video/tos/sample.mp4']}}]}
  };
  const parsed=accountPage(account,{itemList:[videoItem],statusCode:0,hasMore:false});
  assert.equal(parsed.incomplete,false);
  assert.equal(parsed.posts.length,1);
  assert.equal(parsed.posts[0].media.length,1);
  assert.equal(parsed.secUid,'MS4wLjABAAAA1234567890abcdef');
});

test('creatorPosts enables extractor retries, forwards secUid and falls back to handle if cached secUid yields no posts',async()=>{
  const calls=[];
  const runner=async(name,args,signal,timeout,env,{onRecord})=>{
    assert.equal(name,'yt-dlp');
    calls.push(args);
    if(args.some(a=>a.includes('sec_uid=MS4wLjABAAAAstale')))return;
    onRecord({
  id: '7710980391611518226', createTime: 1700000000, desc: 'ok',
  author: { id: '100', uniqueId: 'sample', secUid: 'MS4wLjABAAAAfreshSecUid999' },
  video: { width: 1080, height: 1920, bitrateInfo: [{ Bitrate: 1000, PlayAddr: { Width: 1080, Height: 1920, UrlList: ['https://v19-webapp-prime.tiktok.com/v.mp4'] } }] },
  last: true
});
  };
  const res=await creatorPosts({...account,secUid:'MS4wLjABAAAAstale'},new AbortController().signal,{runner,probe:true});
  assert.equal(calls.length,2,'should try cached secUid first and fall back to @handle');
  const retriesIndex=calls[0].indexOf('--extractor-retries');
  assert.ok(retriesIndex>=0 && Number(calls[0][retriesIndex+1])>=3,'must allow TikTokUserIE RetryManager retries');
  assert.ok(calls[0].some(a=>a.includes('sec_uid=MS4wLjABAAAAstale')));
  assert.ok(!calls[1].some(a=>a.includes('sec_uid=')));
  assert.equal(res.posts.length,1);
  assert.deepEqual(res.errors,[]);
  assert.equal(res.secUid,'MS4wLjABAAAAfreshSecUid999');
});

const {fixture}=require('./sns-main-fixture');
const {loginSnapshot}=require('../src/main/sns/login');
const {tikTokViewerEvidence}=require('../src/main/sns/tiktokWeb');
const listing={posts:[{platform:'TikTok',account:'sample',id:'1',accountId:'100'}],errors:[]};
const tikJar=expiry=>loginSnapshot([{domain:'.tiktok.com',path:'/',secure:true,name:'sessionid',
  value:'synthetic',expirationDate:expiry}],'TikTok',0);

test('anonymous public listing is neutral, can be rechecked and never starts a backup',async t=>{
  const f=await fixture(t,{tiktok:{creatorPosts:async()=>listing}});
  f.call('save-account','TikTok','sample');
  await f.call('check-login','TikTok');
  const state=f.state();
  assert.equal(state.login.TikTok,'public-access');
  assert.deepEqual(state.loginAccess.TikTok,{publicAccess:'available',authenticatedAccess:'unverified'});
  assert.equal(state.job,null);
  assert.equal(state.accounts[0].result,undefined);
  const {loginPresentation}=require('../src/renderer/sns/uiText');
  assert.deepEqual(loginPresentation(state.login.TikTok),{className:'',warning:false,authenticated:false});
});

test('public listing cannot validate expired, rejected or unconfirmed sessions',async t=>{
  let jar=tikJar(1),reads=0,result=listing;
  const f=await fixture(t,{safeStorage:{decryptString:()=>jar},
    tiktok:{creatorPosts:async()=>listing,webPosts:async(_a,content)=>{
      reads++;assert.equal(content,jar);return result;
    }}});
  f.db.set('credentials.TikTok','AA==');
  f.call('save-account','TikTok','sample');
  async function check(expected){
    await f.call('check-login','TikTok');
    assert.equal(f.state().login.TikTok,expected);
    assert.equal(f.state().loginAccess.TikTok.publicAccess,'available');
  }
  await check('expired');
  assert.equal(reads,0);
  jar=tikJar();
  await check('public-access');
  result={posts:[],errors:['access']};
  await check('access');
  result={...listing,authenticatedEvidence:true};
  await check('authenticated-access');
  result={...result,posts:[{...listing.posts[0],account:'unrelated'}]};
  await check('public-access');
  assert.equal(f.db.get('credentials.TikTok'),'AA==');
});

test('viewer adapter ignores profile authors and requires an explicit authenticated actor',()=>{
  const html=scope=>'<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__">'+
    JSON.stringify({__DEFAULT_SCOPE__:scope})+'</script>';
  const user={uniqueId:'viewer',secUid:'MS4wLjABAAAAfixture'};
  assert.equal(tikTokViewerEvidence(''),false);
  assert.equal(tikTokViewerEvidence(html({'webapp.user-detail':{userInfo:{user}}})),false);
  for(const ctx of [{user},{isLogin:true},{user,isLogin:false},{user:{...user,isCurrentUser:false},isLogin:true}])
    assert.equal(tikTokViewerEvidence(html({'webapp.app-context':ctx})),false);
  assert.equal(tikTokViewerEvidence(html({'webapp.app-context':{user,isLogin:true}})),true);
});

test('creatorPosts rejects legacy cutoff and does not pass a date stop to the plugin',async()=>{
  const calls=[];
  const runner=async(name,args,signal,timeout,env,{onRecord})=>{
    assert.equal(name,'yt-dlp');
    calls.push(args);
    onRecord({ cutoff: true, last: true });
  };
  const res=await creatorPosts({...account,secUid:'MS4wLjABAAAAcachedSecUid1234'},new AbortController().signal,{runner,sinceMs:1700000000*1000});
  assert.equal(calls.length,1);
  assert.ok(!calls[0].some(a=>a.includes('since_ts=')));
  assert.deepEqual(res.posts,[]);
  assert.deepEqual(res.errors,['photos-unverified']);
  assert.equal(res.coverage.reachedEnd,false);
  assert.equal(res.cutoff,true);
});

const {actor,emitPage,mockDebugger,listing:cdpListing}=require('./fixtures/tiktok-cdp');
const {classifyListingResponse,webPosts}=require('../src/main/sns/tiktokWeb');
test('TikTok listing HTTP responses and empty bodies have distinct reasons',()=>{
  for(const [status,reason] of [[200,null],[401,'access'],[403,'forbidden'],[429,'rate-limit'],[408,'network'],
    [500,'network'],[599,'network'],['timeout','network'],[302,'photos-unverified']]){
    assert.equal(classifyListingResponse(status),reason);
  }
  assert.equal(classifyListingResponse(200,'  '),'tiktok-empty-body');
});
test('an isolated TikTok probe verifies the viewer before the target, rejecting generic HTTP 200 and 429',async()=>{
  const {EventEmitter}=require('node:events');
  const viewer={uniqueId:'viewer',secUid:'MS4wLjABAAAAfixture',isCurrentUser:true};
  const html='<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__">'+
    JSON.stringify({__DEFAULT_SCOPE__:{'webapp.app-context':{user:viewer}}})+'</script>';
  for(const [status,body,expected] of [[200,'<html/>','unverified'],[429,'','rate-limit'],[200,html,null]]){
    const calls=[];
    const session=Object.assign(new EventEmitter(),{
      webRequest:{onBeforeRequest(){}},setPermissionRequestHandler(){},setPermissionCheckHandler(){},
      cookies:{set:async cookie=>calls.push(cookie.name)},
      fetch:async(url,options)=>{
        calls.push(url);
        assert.equal(options.redirect,'manual');
        assert.equal(options.credentials,'include');
        return {status,url,body:new Response(body).body};
      },
      clearStorageData:()=>calls.push('clear')
    });
    const target={...item,imagePost:{images:[item.imagePost.images[0]]}};
    const dbg=mockDebugger(()=>({body:JSON.stringify({itemList:[target],statusCode:0,hasMore:false})}));
    class Window extends EventEmitter{
      isDestroyed(){return this.closed;}
      destroy(){this.closed=true;this.emit('closed');}
      webContents=Object.assign(new EventEmitter(),{session,debugger:dbg,setWindowOpenHandler(){},async executeJavaScriptInIsolatedWorld(){return actor;},async loadURL(url){
        if(url==='about:blank')return;
        calls.push(url);
        emitPage(dbg);
      }});
    }
    const result=await webPosts(account,tikJar(),new AbortController().signal,{BrowserWindow:Window,probe:true});
    assert.deepEqual(result.errors,expected?[expected]:[]);
    assert.equal(result.authenticatedEvidence,!expected);
    assert.equal(result.posts.length,expected?0:1);
    assert.deepEqual(calls,['sessionid','https://www.tiktok.com/foryou',
      ...(expected?[]:['https://www.tiktok.com/@sample']),'clear']);
  }
});

test('Web listing ignores unrelated responses, preserves content before 429 and releases debugger',async()=>{
  const {EventEmitter}=require('node:events');
  const dbg=mockDebugger(()=>({body:JSON.stringify({...page,cursor:'20'})})),session=new EventEmitter();
  let detached=false,destroyed=false;
  session.webRequest={onBeforeRequest(){}};
  session.setPermissionRequestHandler=session.setPermissionCheckHandler=()=>{};
  dbg.detach=()=>{detached=true;};
  class Window extends EventEmitter{
    isDestroyed(){return destroyed;}
    destroy(){destroyed=true;}
    webContents=Object.assign(new EventEmitter(),{session,debugger:dbg,setWindowOpenHandler(){},async executeJavaScriptInIsolatedWorld(){return actor;},async loadURL(address){
      if(address==='about:blank')return;
      dbg.emit('message',null,'Network.responseReceived',{requestId:'ad',response:{url:'https://www.tiktok.com/ad/',status:403}});
      emitPage(dbg);
      emitPage(dbg,{requestId:'b',cursor:'20',status:429});
    }});
  }
  const result=await webPosts(account,null,new AbortController().signal,{BrowserWindow:Window});
  assert.equal(result.posts.length,1);
  assert.ok(result.errors.includes('rate-limit'));
  assert.ok(!result.errors.includes('forbidden'));
  assert.equal(result.coverage.state,'partial');
  assert.ok(detached && destroyed);
  assert.equal(dbg.listenerCount('message'),0);
});

test('TikTok Web abort detaches and removes listeners before destroying the isolated window',async()=>{
  const {EventEmitter}=require('node:events');
  const controller=new AbortController();
  const session=new EventEmitter(),dbg=new EventEmitter();
  session.webRequest={onBeforeRequest(){}};
  session.setPermissionRequestHandler=session.setPermissionCheckHandler=()=>{};
  const events=[];
  Object.assign(dbg,{attach(){},isAttached:()=>true,detach(){events.push('detach');},sendCommand:async()=>{}});
  class Window extends EventEmitter{
    isDestroyed(){return events.includes('destroy');}
    destroy(){events.push('destroy');}
    webContents=Object.assign(new EventEmitter(),{session,debugger:dbg,setWindowOpenHandler(){},async executeJavaScriptInIsolatedWorld(){return actor;},async loadURL(url){
      if(url!=='about:blank')controller.abort();
    }});
  }
  await assert.rejects(webPosts(account,null,controller.signal,{BrowserWindow:Window}),{name:'AbortError'});
  assert.deepEqual(events,['detach','destroy']);
  assert.equal(dbg.listenerCount('message'),0);
  assert.equal(session.listenerCount('will-download'),0);
});

test('Creator empty requires an actual API call and rechecks the handle once after a cached result',async()=>{
  const marker={requested:true,operation:'creator',emptyPage:true,last:true,handle:'sample',
    secUid:actor.secUid,accountId:'100',pages:1,cursor:123};
  for(const change of [{},{requested:false},{operation:'other'},{cursor:null},{handle:'other'},{accountId:'50'},null]){
    let calls=0;
    const result=await creatorPosts({...account,accountId:'100',secUid:'MS4wLjABAAAAstale'},
      new AbortController().signal,{runner:async(_,args,_signal,_timeout,_env,{onRecord})=>{
        if(++calls===1)onRecord({...marker,accountId:null,secUid:'MS4wLjABAAAAstale'});
        else if(change)onRecord({...marker,...change});
      }});
    assert.equal(calls,2);
    assert.equal(result.coverage.state,change && !Object.keys(change).length?'empty':'unverified');
  }
  let requests=0;
  const limited=await creatorPosts({...account,secUid:actor.secUid},new AbortController().signal,{
    runner:async()=>{requests++;return {rateLimited:true};}});
  assert.equal(requests,1);
  assert.ok(limited.errors.includes('rate-limit'));
});

test('empty CDP response needs target profile, frame, loader, request ID, cursor and strict status',async()=>{
  assert.equal((await cdpListing()).coverage.state,'empty');
  for(const options of [
    {target:{...actor,id:'101'}},{target:{...actor,handle:'viewer'}},{target:{...actor,secUid:'MS4wLjABAAAAother'}},
    ...[{skipRequest:true},{cursor:'20'},{responseId:'other'},{request:{documentURL:'https://www.tiktok.com/@other'}},
      {response:{loaderId:'other'}},{request:{frameId:'child'}},{size:null}].map(p=>({pages:[p]})),
    ...[{},{statusCode:false},{statusCode:0,hasMore:0}].map(fields=>({results:{a:{itemList:[],hasMore:false,...fields}}}))
  ])assert.equal((await cdpListing(options)).coverage.state,'unverified');
});

test('CDP cursor chain is committed in request order, with at most two body reads',async()=>{
  let active=0,peak=0;
  const result=await cdpListing({
    pages:['0','10','20'].map(cursor=>({cursor,requestId:cursor})),
    read:async cursor=>{
      peak=Math.max(peak,++active);
      await new Promise(resolve=>setTimeout(resolve,cursor==='0'?15:1));
      active--;
      return {body:JSON.stringify({itemList:[],statusCode:0,hasMore:cursor!=='20',cursor:String(Number(cursor)+10)})};
    }
  });
  assert.equal(peak,2);
  assert.equal(result.coverage.state,'empty');
  assert.equal(result.coverage.pages,3);
});

test('a faster second CDP response cannot spend the first page’s remaining byte budget',async()=>{
  const first=JSON.stringify({...page,cursor:'20',itemList:[{...item,imagePost:{images:item.imagePost.images.slice(0,1)}}]});
  const budget=require('../src/main/sns/workBudget').createWorkBudget({decoded:Buffer.byteLength(first)});
  const calls=[];
  const result=await cdpListing({
    pages:['0','20','40'].map(cursor=>({cursor,requestId:cursor})),
    options:{budget},read:async cursor=>{
      calls.push(cursor);
      if(cursor==='0')await new Promise(resolve=>setTimeout(resolve,15));
      return {body:cursor==='0'?first:JSON.stringify({itemList:[],statusCode:0,hasMore:false})};
    }
  });
  assert.equal(result.posts.length,1);
  assert.equal(result.coverage.state,'partial');
  assert.ok(budget.limited);
  assert.deepEqual(calls,['0','20']);
});
