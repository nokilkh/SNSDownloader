const {createRemoteWindow,installSnapshot}=require('./remoteWindow');
const {setTimeout:delay}=require('node:timers/promises');
const {normalize,mediaURL,decode,command,toolIssue}=require('./sources');
const {listingCoverage,calendarDay,dayInAccount}=require('./coverage');
const {limits,boundedText,createWorkBudget,exceeded}=require('./workBudget');
const {ytFlags,pluginDirectory}=require('./toolPolicy');

const secUidPattern=/^MS4wLjABAAAA[\w-]+$/;

function listingStats(){
  return {outside:new Set(),unknown:new Set(),failed:new Set(),unidentified:0};
}
function countsForRange(stats,account,posts){
  const failedIds=[...stats.failed];
  return {rangeStart:account.since||null,skippedOutside:stats.outside.size,unknownDate:stats.unknown.size,
    seen:posts.length+stats.unidentified+stats.outside.size+stats.unknown.size,
    resolved:posts.length,failedIds,failed:failedIds.length+stats.unidentified};
}

async function runCreatorQuery(account,pluginDir,signal,{probe=false,id,secUid,runner=command,budget}={}){
  const args=[...ytFlags,'--plugin-dirs',pluginDir,'--use-extractors','sns:tiktok',
    '--flat-playlist','--lazy-playlist','--no-progress','--no-warnings','--socket-timeout','12',
    '--extractor-retries',probe?'3':'5','--retries','0','--print','%(sns_item)j'];
  if(probe)args.push('--playlist-items','1:3');
  const extra=[];
  if(id && /^\d+$/.test(id))extra.push('post_id='+id);
  if(secUid && secUidPattern.test(secUid))extra.push('sec_uid='+secUid);
  if(extra.length)args.push('--extractor-args','snsaccount:'+extra.join(';'));
  let issue,truncated=false,empty=false,pages=0;
  const posts=[],stats=listingStats();
  let end=false,cutoff=false,incomplete=false,observedSecUid;
  const onRecord=item=>{
    try{
      if(end || cutoff){incomplete=true;return;}
      if(item?.cutoff===true){
        cutoff=true;
        incomplete=true;
        return;
      }
      if(item?.emptyPage===true && item.last===true){
        const bound=item.requested===true && item.operation==='creator' &&
          typeof item.handle==='string' && item.handle.toLowerCase()===account.handle.toLowerCase() &&
          secUidPattern.test(item.secUid || '') && (!secUid || item.secUid===secUid) &&
          (!observedSecUid || item.secUid===observedSecUid) &&
          Number.isSafeInteger(item.cursor) && item.cursor>=0 &&
          Number.isSafeInteger(item.pages) && item.pages>0 && item.pages<=limits.pages;
        const identity=/^\d+$/.test(item.accountId || '') && (!account.accountId || item.accountId===account.accountId);
        end=bound && (posts.length>0 || stats.outside.size>0 || (!secUid && identity));
        empty=end && !posts.length && !stats.outside.size;
        incomplete ||= !end;
        if(end){pages=item.pages;observedSecUid=item.secUid;}
        return;
      }
      const batch=accountPage(account,{itemList:[item],statusCode:0,hasMore:!item.last},stats,probe);
      if(batch.secUid && (secUid && batch.secUid!==secUid || observedSecUid && batch.secUid!==observedSecUid)){
        incomplete=true;return;
      }
      posts.push(...batch.posts);
      if(!observedSecUid && batch.secUid)observedSecUid=batch.secUid;
      incomplete ||= batch.incomplete;
      end=item.last===true;
    }catch{stats.unidentified++;incomplete=true;}
  }
  try{
    const result=await runner('yt-dlp',[...args,'--','https://www.tiktok.com/@'+account.handle],signal,
      probe?45000:480000,{},{format:'jsonl',onRecord,budget});
    if(result?.rateLimited)issue='rate-limit';
    truncated=Boolean(result?.stderrTruncated);
  }catch(error){
    signal.throwIfAborted();
    issue=toolIssue(error);
    truncated=Boolean(error.stderrTruncated);
  }
  const errors=issue?[issue]:[];
  if(truncated && issue!=='extractor')errors.push('extractor');
  if(incomplete || (!end && !probe && !id))errors.push('photos-unverified');
  if(stats.unknown.size)errors.push('unknown-date');
  if(id && !posts.some(p=>p.id===id) && !errors.length)errors.push('unverified');
  const stop=cutoff?'cutoff':id?'target':probe?'probe':end?'end':'unverified';
  return {posts,errors,observedOwner:stats.owner,secUid:observedSecUid,cutoff,stderrTruncated:truncated,coverage:listingCoverage('posts',{
    pages,requireEmptyEvidence:true,identityVerified:empty,operationVerified:empty,paginationVerified:empty,
    emptyVerified:empty && !probe && !id,...countsForRange(stats,account,posts),errors,stop,reachedEnd:stop==='end'})};
}

async function creatorPosts(account,signal,{probe=false,id,runner,budget=createWorkBudget()}={}){
  if(require('./sources').target('TikTok',account.handle).handle!==account.handle)throw Error('invalid-account');
  const pluginDir=pluginDirectory();
  if(!pluginDir)return {posts:[],errors:['missing-tool']};
  const cached=secUidPattern.test(account.secUid || '') ? account.secUid : null;
  if(cached){
    const fast=await runCreatorQuery(account,pluginDir,signal,{probe,id,runner,budget,secUid:cached});
    signal.throwIfAborted();
    if(fast.posts.length || fast.coverage.skippedOutside || fast.coverage.unknownDate || fast.stderrTruncated ||
       budget.limited || fast.errors.includes('rate-limit') || fast.cutoff || !budget.remaining('records') ||
       !budget.remaining('output'))return fast;
  }
  signal.throwIfAborted();
  return runCreatorQuery(account,pluginDir,signal,{probe,id,runner,budget});
}

// Keep only the rendition name shared with yt-dlp, never the full URL key.
function toolFormatId(variant){
  const key=variant.PlayAddr.UrlKey;
  if(typeof key!=='string' || key.length>512)return;
  const match=/^v[^_]{1,180}_((?:bytevc1|h264|h265)_\d{2,4}p_([1-9]\d{0,9}))(?:_|$)/.exec(key);
  if(match && Number(match[2])===Number(variant.Bitrate))return match[1];
}

function accountPage(account,page,stats=listingStats(),probe=false) {
  if(page.statusCode!==0 || !Array.isArray(page.itemList) || typeof page.hasMore!=='boolean')throw Error('unverified');
  const posts=[];
  let incomplete=false, secUid;
  for(const item of page.itemList){
    if(typeof item?.author?.uniqueId!=='string' || item.author.uniqueId.toLowerCase()!==account.handle.toLowerCase() ||
      (account.accountId && String(item.author.id)!==account.accountId) ||
      (stats.owner && String(item.author.id)!==stats.owner) || !/^\d+$/.test(item.author.id) || !/^\d+$/.test(item.id)){
      stats.unidentified++;
      incomplete=true;
      continue;
    }
    stats.owner=String(item.author.id);
    if(!secUid && secUidPattern.test(item.author.secUid || ''))secUid=item.author.secUid;
    const time=Number(item.createTime)*1000;
    const id=String(item.id);
    if(!(time>0) || !Number.isFinite(+new Date(time))){
      stats.unknown.add(id);
      continue;
    }
    if(!probe && !dayInAccount(calendarDay(time),account)){
      stats.outside.add(id);
      continue;
    }
    const images=item.imagePost?.images;
    const malformed=(item.imagePost && !Array.isArray(images)) || (item.video?.bitrateInfo && !Array.isArray(item.video.bitrateInfo));
    const variants=(malformed?[]:item.video?.bitrateInfo || []).filter(v=>Array.isArray(v?.PlayAddr?.UrlList) && v.PlayAddr.UrlList.some(mediaURL))
      .sort((a,b)=>b.PlayAddr.Height*b.PlayAddr.Width-a.PlayAddr.Height*a.PlayAddr.Width || b.Bitrate-a.Bitrate);
    const base={id,author:item.author,desc:item.desc,sourceKind:'web',date:new Date(time).toISOString(),
      count:Array.isArray(images) && images.length || 1,post_type:item.imagePost?'image':'video'};
    const rows=[];
    if(Array.isArray(images)){
      for(const [index,img] of images.entries()){
        const urls=Array.isArray(img?.imageURL?.urlList)?img.imageURL.urlList.filter(mediaURL):[];
        if(urls.length)rows.push([3,urls[0],{...base,num:index+1,extension:'jpg',width:img.imageWidth,height:img.imageHeight,_fallback:urls.slice(1)}]);
      }
    }else if(!malformed){
      const addr=variants[0]?.PlayAddr;
      const urls=variants.flatMap(v=>v.PlayAddr.UrlList).concat(item.video?.playAddr || []).filter(mediaURL);
      if(urls.length)rows.push([3,urls[0],{...base,num:0,extension:'mp4',variants:variants.map((v,i)=>({
        urls:v.PlayAddr.UrlList,width:v.PlayAddr.Width,height:v.PlayAddr.Height,bitrate:v.Bitrate,filesize:v.PlayAddr.DataSize,
        fps:v.FPS||v.Fps||v.PlayAddr.Fps,sourceVariantId:v.GearName||v.PlayAddr.Uri||i,toolFormatId:toolFormatId(v)
      })),duration:item.video.duration,hasAudio:item.video.hasAudio,codec:item.video.codecType,
      fps:item.video.fps,bitrate:item.video.bitrate,width:addr?.Width || item.video.width,height:addr?.Height || item.video.height,_fallback:urls.slice(1)}]);
    }
    if(rows.length!==base.count || malformed){
      incomplete=true;
      stats.failed.add(id);
    }
    const [post]=normalize(probe?{...account,since:null,until:null}:account,'posts',[[2,base],...rows]);
    if(post){
      for(const m of post.media)if(m.type==='video')m.directBest=Boolean(variants.length);
      posts.push(post);
    }
  }
  return {posts,incomplete,secUid};
}

function classifyListingResponse(status,body) {
  if(status===200)return arguments.length>1 && !body?.trim()?'tiktok-empty-body':null;
  if(status===401)return 'access';
  if(status===403)return 'forbidden';
  if(status===429)return 'rate-limit';
  if(status===408 || status==='timeout' || (status>=500 && status<=599))return 'network';
  return 'photos-unverified';
}

// Only the viewer's app context on the first-party For You page is eligible.
// A profile's author, a logged-in-looking URL and public item lists are not.
function tikTokViewerEvidence(html) {
  const raw=html.match(/<script\b[^>]*\bid=["']__UNIVERSAL_DATA_FOR_REHYDRATION__["'][^>]*>([\s\S]*?)<\/script>/i)?.[1];
  if(!raw)return false;
  try{
    const context=JSON.parse(raw)?.__DEFAULT_SCOPE__?.['webapp.app-context'];
    const viewer=context?.user;
    // Some first-party For You responses supply the signed-in account
    // under app-context.user with a numeric UID, without either flag.
    const account=typeof viewer?.uid==='string' && /^[1-9]\d{0,19}$/.test(viewer.uid) &&
      typeof viewer.nickName==='string' && !!viewer.nickName.trim();
    return context?.isLogin!==false && viewer?.isCurrentUser!==false &&
      (context?.isLogin===true || viewer?.isCurrentUser===true ||
        (context?.isLogin==null && viewer?.isCurrentUser==null && account)) &&
      typeof viewer?.uniqueId==='string' && /^[\w.]{1,30}$/.test(viewer.uniqueId) &&
      typeof viewer.secUid==='string' && secUidPattern.test(viewer.secUid);
  }catch{return false;}
}

async function checkTikTokViewer(session,signal){
  const url='https://www.tiktok.com/foryou';
  const response=await session.fetch(url,{credentials:'include',redirect:'manual',cache:'no-store',
    signal:AbortSignal.any([signal,AbortSignal.timeout(12000)])});
  // Electron session.fetch can return an empty Response.url even on a
  // direct request. Redirects are disabled and must never supply identity.
  const direct=response.url===url || (response.url==='' && response.redirected===false);
  if(response.status!==200 || response.redirected || !direct){
    await response.body?.cancel().catch(()=>{});
    const issue=classifyListingResponse(response.status);
    return {issue:issue && issue!=='photos-unverified'?issue:'unverified'};
  }
  try{return {authenticatedEvidence:tikTokViewerEvidence(await boundedText(response,limits.viewer,signal))};}
  catch(error){
    signal.throwIfAborted();
    if(error.code==='unverified')return {issue:'unverified'};
    throw error;
  }
}

// Read only the target's identity from the loaded profile. The signed-in
// viewer and a cached secUid are not proof of the current target.
function targetProfile(){
  const text=document.getElementById('__UNIVERSAL_DATA_FOR_REHYDRATION__')?.textContent;
  if(!text || text.length>8*1024*1024)return null;
  const user=JSON.parse(text)?.__DEFAULT_SCOPE__?.['webapp.user-detail']?.userInfo?.user;
  if(!user)return null;
  return {handle:user.uniqueId,secUid:user.secUid,id:user.id,url:location.href};
}

const networkBuffers={maxTotalBufferSize:limits.body*limits.concurrent,maxResourceBufferSize:limits.body};
function decodedBody(response,budget) {
  const {body,base64Encoded}=response;
  if(typeof body!=='string')throw exceeded();
  let bytes;
  if(base64Encoded){
    if(body.length>4*Math.ceil(limits.body/3) || body.length%4 || /[^A-Za-z0-9+/=]/.test(body))throw exceeded();
    bytes=body.length/4*3-(body.endsWith('==')?2:body.endsWith('=')?1:0);
  }else bytes=Buffer.byteLength(body);
  if(bytes>limits.body)throw exceeded();
  budget.consume('decoded',bytes);
  if(!base64Encoded)return body;
  const buffer=Buffer.from(body,'base64');
  if(buffer.length!==bytes)throw exceeded();
  return buffer.toString('utf8');
}

function listingRequest(value) {
  try{
    const url=new URL(value);
    if(url.origin==='https://www.tiktok.com' && !url.username && !url.password &&
       url.pathname==='/api/post/item_list/')return url;
  }catch{}
}

async function webPosts(account,jar,signal,{probe=false,id,BrowserWindow,validate,budget=createWorkBudget(),credentials,runner=command}={}) {
  if(require('./sources').target('TikTok',account.handle).handle!==account.handle)throw Error('invalid-account');
  const profile='https://www.tiktok.com/@'+account.handle;
  const {win,load,dispose}=createRemoteWindow('TikTok',{purpose:'list',BrowserWindow});
  const wc=win.webContents, dbg=wc.debugger;
  const posts=new Map(),pending=new Map(),visited=new Set(),requests=new Set(),issues=new Set();
  const stats=listingStats();
  let cursor='0',end=false,partial=false,pages=0,last=Date.now(),target,frame,bytes=0;
  let authenticatedEvidence=false,disposed=false,active=0;
  const timers=new AbortController();
  const timed=async(task,ms)=>{
    const timer=new AbortController();
    try{return await Promise.race([task,delay(ms,false,{signal:AbortSignal.any([signal,timer.signal,timers.signal]),ref:false})]);}
    finally{timer.abort();}
  };
  function fail(issue='photos-unverified'){issues.add(issue);}
  function accept(body,entry){
    if(end || entry.cursor!==cursor || visited.has(cursor))throw Error('cursor');
    const issue=classifyListingResponse(200,body);
    if(issue){fail(issue);return;}
    const page=decode(body);
    const batch=accountPage({...account,accountId:String(target.id)},page,stats,probe);
    if(page.itemList.some(item=>item?.author?.secUid && item.author.secUid!==target.secUid))throw Error('identity');
    budget.consume('items',page.itemList.length);
    for(const post of batch.posts)posts.set(post.id,post);
    pages++;partial ||= batch.incomplete;last=Date.now();
    end=page.hasMore===false;
    visited.add(cursor);
    if(!end){
      const next=String(page.cursor);
      if(!/^\d+$/.test(next) || visited.has(next))throw Error('cursor');
      cursor=next;
    }
  }
  // Read at most two bodies concurrently. Commit in request order so that a
  // fast second response cannot establish its own cursor or skip a failure.
  function pump(){
    if(disposed || !target || signal.aborted)return;
    while(pending.size){
      const [key,first]=pending.entries().next().value;
      if(!first.done)break;
      pending.delete(key);
      if(first.failed){fail();pending.clear();return;}
      try{validate?.();accept(decodedBody(first.response,budget),first);}
      catch{fail();pending.clear();return;}
    }
    // A ready body still occupies a slot until its earlier sibling commits.
    // Charge decoded bytes in cursor order, including for base64 responses.
    let slots=limits.concurrent;
    for(const [requestId,entry] of pending){
      if(slots--===0 || active>=limits.concurrent || budget.limited)break;
      if(!entry.ready || entry.started)continue;
      if(entry.frameId!==frame.id || entry.loaderId!==frame.loaderId || entry.secUid!==target.secUid){
        fail();pending.delete(requestId);continue;
      }
      entry.started=true;
      active++;
      timed(dbg.sendCommand('Network.getResponseBody',{requestId}),10000).then(response=>{
        if(disposed || signal.aborted)return;
        if(!response)throw exceeded();
        entry.response=response;
      }).catch(()=>{entry.failed=true;}).finally(()=>{
        entry.done=true;
        active--;
        pump();
      });
    }
  }
  function onMessage(_event,method,p){
    if(disposed || !method.startsWith('Network.'))return;
    const key=p.requestId;
    const entry=pending.get(key);
    try{
      if(method==='Network.requestWillBeSent'){
        const url=listingRequest(p.request?.url);
        if(!url && !entry)return;
        if(end || issues.size)return;
        if(!url || typeof key!=='string' || !key || requests.has(key) || p.redirectResponse ||
           p.request.method!=='GET' || p.documentURL!==profile ||
           !p.frameId || !p.loaderId || url.searchParams.getAll('secUid').length!==1 ||
           url.searchParams.getAll('cursor').length!==1 || pending.size>=limits.pending)throw exceeded();
        const start=url.searchParams.get('cursor'),secUid=url.searchParams.get('secUid');
        if(!/^\d+$/.test(start) || !secUidPattern.test(secUid))throw Error('invalid-listing');
        budget.consume('pages');
        requests.add(key);
        pending.set(key,{frameId:p.frameId,loaderId:p.loaderId,url:url.href,secUid,cursor:start,bytes:0,at:Date.now()});
      }else if(method==='Network.responseReceived'){
        const url=listingRequest(p.response?.url);
        if(!url && !entry)return;
        const issue=classifyListingResponse(p.response.status);
        if(issue){fail(issue);pending.delete(key);return;}
        if(!entry || entry.received || entry.url!==url?.href || entry.frameId!==p.frameId ||
           entry.loaderId!==p.loaderId)throw Error('invalid-response');
        entry.received=true;
      }else if(entry){
        if(method==='Network.loadingFailed'){fail('network');pending.delete(key);return;}
        if(method==='Network.dataReceived'){
          if(!entry.received || entry.ready || !Number.isSafeInteger(p.dataLength) || p.dataLength<0 ||
             (entry.bytes+=p.dataLength)>limits.body || (bytes+=p.dataLength)>limits.decoded)throw exceeded();
        }
        if(method==='Network.loadingFinished'){
          if(!entry.received || entry.ready || !entry.bytes)throw exceeded();
          entry.ready=true;
          pump();
        }
      }
    }catch{fail();pending.delete(key);}
  }
  const destroy=()=>{
    if(disposed)return;
    disposed=true;
    dbg.removeListener('message',onMessage);
    timers.abort();
    pending.clear();
    try{if(dbg.isAttached())dbg.detach();}catch{}
    if(!win.isDestroyed())win.destroy();
  };
  signal.addEventListener('abort',destroy,{once:true});
  try{
    signal.throwIfAborted();
    await installSnapshot(wc.session,'TikTok',jar,signal,validate);
    if(probe && jar){
      const viewer=await checkTikTokViewer(wc.session,signal);
      if(!viewer.authenticatedEvidence){
        const issue=viewer.issue || 'unverified';
        return {posts:[],errors:[issue],authenticatedEvidence:false,
          coverage:listingCoverage('posts',{stop:issue,errors:[issue],resolved:0})};
      }
      authenticatedEvidence=true;
      // A profile shell may omit its hydration script. Use the same signed
      // session for the actual downloader probe, never the public results.
      if(credentials){
        if(credentials.platform!=='TikTok' || credentials.validate()!==jar)throw exceeded();
        const result=await creatorPosts(account,signal,{probe:true,budget,runner:(name,args,...rest)=>{
          if(name!=='yt-dlp' || args.at(-2)!=='--' || args.at(-1)!==profile)throw exceeded();
          return credentials.withWritableFile(file=>runner(name,
            [...args.slice(0,-2),'--cookies',file,'--',profile],...rest));
        }});
        signal.throwIfAborted();
        if(credentials.validate()!==jar)throw exceeded();
        return {...result,authenticatedEvidence};
      }
    }
    validate?.();
    await load('about:blank');
    try{
      dbg.attach('1.3');
      dbg.on('message',onMessage);
      if(!await timed(dbg.sendCommand('Network.enable',networkBuffers).then(()=>true),5000))throw exceeded();
    }catch{throw exceeded();}
    validate?.();
    const loaded=await timed(load(profile).then(()=>true),15000);
    if(!loaded)throw Error('network');
    signal.throwIfAborted();
    const root=await timed(dbg.sendCommand('Page.getFrameTree'),5000);
    frame=root?.frameTree?.frame;
    const actor=await timed(wc.executeJavaScriptInIsolatedWorld(1001,[{code:'('+targetProfile.toString()+')()'}]),5000);
    if(!frame?.id || !frame.loaderId || frame.url!==profile || actor?.url!==profile ||
       actor.handle?.toLowerCase()!==account.handle.toLowerCase() || !secUidPattern.test(actor.secUid || '') ||
       !/^\d+$/.test(actor.id) || account.accountId && String(actor.id)!==account.accountId)throw exceeded();
    target=actor;
    pump();
    const deadline=Date.now()+(probe?15000:180000);
    while(!end && !issues.size && !(id && posts.has(id)) && !(probe && pages) && Date.now()<deadline && Date.now()-last<20000){
      signal.throwIfAborted();
      validate?.();
      if(pending.size){
        if([...pending.values()].some(item=>Date.now()-item.at>15000)){fail('network');break;}
        await delay(20,undefined,{signal});
      }else{
        await timed(wc.executeJavaScript('window.scrollTo(0,document.documentElement.scrollHeight)').catch(()=>{}),1000);
        await delay(500,undefined,{signal});
      }
    }
    while(active && !signal.aborted)await delay(10,undefined,{signal});
    validate?.();
    if(pending.size && !probe && !id)fail();
    if(!end && !issues.size && !(id && posts.has(id)) && !(probe && pages))fail('network');
  }catch(error){signal.throwIfAborted();fail(['expired','aborted','unverified'].includes(error.code)?error.code:'network');}
  finally{
    signal.removeEventListener('abort',destroy);
    destroy();
    await dispose();
  }
  signal.throwIfAborted();
  if(partial || (id && !posts.has(id) && !issues.size))fail();
  if(stats.unknown.size)fail('unknown-date');
  const errors=[...issues];
  const stop=errors[0] || (probe?'probe':id?'target':end?'end':'unverified');
  const listed=[...posts.values()];
  return {posts:listed,errors,observedOwner:stats.owner,...(probe?{authenticatedEvidence}:{}),coverage:listingCoverage('posts',{
    requireEmptyEvidence:true,identityVerified:Boolean(target),operationVerified:pages>0,paginationVerified:end,
    emptyVerified:stop==='end' && !partial,pages,stop,errors,...countsForRange(stats,account,listed),reachedEnd:end && !probe && !id})};
}
module.exports={tikTokViewerEvidence,accountPage,webPosts,creatorPosts,classifyListingResponse,
  checkTikTokViewer,decodedBody,networkBuffers};
