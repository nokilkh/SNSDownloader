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
      setPermissionRequestHandler(){},setPermissionCheckHandler(){},
      cookies:{set:async cookie=>calls.push(cookie.name)},
      fetch:async(url,options)=>{
        calls.push(url);
        assert.equal(options.redirect,'manual');
        assert.equal(options.credentials,'include');
        return {status,url,text:async()=>body};
      },
      clearStorageData:()=>calls.push('clear')
    });
    const target={...item,imagePost:{images:[item.imagePost.images[0]]}};
    const dbg=Object.assign(new EventEmitter(),{
      attach(){},detach(){},isAttached:()=>true,sendCommand:async()=>({
        body:JSON.stringify({itemList:[target],statusCode:0,hasMore:false})
      })
    });
    class Window extends EventEmitter{
      isDestroyed(){return this.closed;}
      destroy(){this.closed=true;this.emit('closed');}
      webContents=Object.assign(new EventEmitter(),{session,debugger:dbg,setWindowOpenHandler(){},async loadURL(url){
        if(url==='about:blank')return;
        calls.push(url);
        dbg.emit('message',null,'Network.responseReceived',{requestId:'a',
          response:{status:200,url:'https://www.tiktok.com/api/post/item_list/'}});
        dbg.emit('message',null,'Network.loadingFinished',{requestId:'a'});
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
  const dbg=new EventEmitter(),session=new EventEmitter();
  let detached=false,destroyed=false;
  session.setPermissionRequestHandler=session.setPermissionCheckHandler=()=>{};
  Object.assign(dbg,{attach(){},isAttached:()=>true,detach(){detached=true;},
    sendCommand:async()=>({body:JSON.stringify({...page,cursor:'next'})})});
  const response=(status,url)=>dbg.emit('message',null,'Network.responseReceived',{requestId:'a',response:{url,status}});
  const url='https://www.tiktok.com/api/post/item_list/';
  class Window extends EventEmitter{
    isDestroyed(){return destroyed;}
    destroy(){destroyed=true;}
    webContents=Object.assign(new EventEmitter(),{session,debugger:dbg,setWindowOpenHandler(){},async loadURL(address){
      if(address==='about:blank')return;
      response(403,'https://www.tiktok.com/ad/');
      response(200,url);
      dbg.emit('message',null,'Network.loadingFinished',{requestId:'a'});
      response(429,url+'?cursor=next');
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
  session.setPermissionRequestHandler=session.setPermissionCheckHandler=()=>{};
  const events=[];
  Object.assign(dbg,{attach(){},isAttached:()=>true,detach(){events.push('detach');},sendCommand:async()=>{}});
  class Window extends EventEmitter{
    isDestroyed(){return events.includes('destroy');}
    destroy(){events.push('destroy');}
    webContents=Object.assign(new EventEmitter(),{session,debugger:dbg,setWindowOpenHandler(){},async loadURL(url){
      if(url!=='about:blank')controller.abort();
    }});
  }
  await assert.rejects(webPosts(account,null,controller.signal,{BrowserWindow:Window}),{name:'AbortError'});
  assert.deepEqual(events,['detach','destroy']);
  assert.equal(dbg.listenerCount('message'),0);
  assert.equal(session.listenerCount('will-download'),0);
});
