const {setTimeout:delay}=require('node:timers/promises');
const {createWorkBudget}=require('./workBudget');
const {mergePost}=require('./contentMerge');
const {decode,mediaURL,normalize,target}=require('./sources');
const {sessionSnapshot}=require('./login');
const {listingCoverage}=require('./coverage');

const origin='https://www.instagram.com';
const timelineField='xdt_api__v1__feed__user_timeline_graphql_connection';
const documentId='29104886249145907';
const reelsDocumentId='28170354102656082';
const highlightsTrayOp={name:'PolarisProfileStoryHighlightsTrayContentQuery',docId:'26970053832668570',params:[]};
const storiesGalleryOp={name:'PolarisStoriesV3ReelPageGalleryQuery',docId:'30276333305287704',params:['PolarisCommunityNoteStoriesLabelEnabled']};
const relayPrefix='__relay_internal__pv__Polaris';
const appId='936619743392459';
const asbdId='359341';
const bundlePrefix='https://static.cdninstagram.com/rsrc.php/';
const invalid='ig-web-unverified';
const scopeIssue={reels:'reels-unverified',story:'stories-unverified',highlight:'highlights-unverified'};
const bootstrapFailure='ig-web-bootstrap';
const queryFailure='ig-web-query';
const identityFailure='ig-web-identity';
const stopCodes=new Set(['expired','aborted','access','forbidden','network','rate-limit',invalid,bootstrapFailure,queryFailure,identityFailure]);

// A grid entry can omit its publication date. A matching shortcode and ID
// can hint at creation time, never prove publication or a complete backup.
function reelCreatedAt(node,id){
  if(!/^\d{17,19}$/.test(id) || !/^[\w-]{1,32}$/.test(node?.code||'') || shortcodeId(node.code)!==id)return NaN;
  // Instagram Engineering, “Sharding & IDs at Instagram” (41-bit ms component).
  return Number(BigInt(id)>>23n)+1314220021721;
}

function publishedAt(node){
  const seconds=node?.taken_at ?? node?.taken_at_timestamp;
  return /^\d{1,10}$/.test(String(seconds)) && +seconds>0 ? Number(seconds)*1000 : NaN;
}

function instagramRange(account,probe){
  if(probe || !account.since)return null;
  const start=Date.parse(account.since+'T00:00:00+08:00');
  const end=account.until?Date.parse(account.until+'T00:00:00+08:00')+86400000:Infinity;
  const outside=new Set(),unknown=new Set(),estimated=new Set();
  let last=Infinity,ordered=true;
  return {
    start,
    beginPage(){last=Infinity;ordered=true;},
    // Inspect the whole page, ignoring pins. Estimated times can stop paging
    // but remain in unknownDate, preventing this run from certifying the range.
    observe(node,time){
      if(!Number.isFinite(time) || node?.timeline_pinned_user_ids?.length || node?.clips_tab_pinned_user_ids?.length ||
        node?.is_pinned || node?.pinned)return;
      if(time>last)ordered=false;
      last=time;
    },
    crossed(){return ordered && last<start;},
    get skipped(){return outside.size+unknown.size;},
    skip(id,time,hint=NaN){
      const key=/^\d+$/.test(id)?id:Symbol();
      if(!Number.isFinite(time)){
        if(!outside.has(key)){
          unknown.add(key);
          if(hint<start)estimated.add(key);
        }
        return true;
      }
      unknown.delete(key);
      estimated.delete(key);
      if(time<start || time>=end){outside.add(key);return true;}
      outside.delete(key);
      return false;
    },
    summary(){
      return {rangeStart:account.since,skippedOutside:outside.size,unknownDate:unknown.size,estimatedOlder:estimated.size};
    }
  };
}

function igCookies(jar) {
  const result=new Map();
  const now=Date.now()/1000;
  for(const line of jar.split(/\r?\n/)){
    const [domain,children,path,secure,expiry,name,value]=line.replace(/^#HttpOnly_/,'').split('\t');
    if(!domain || domain.startsWith('#') || path!=='/' ||
      !['TRUE','FALSE'].includes(secure) ||
      !((domain.replace(/^\./,'')==='instagram.com' && children==='TRUE') || domain.replace(/^\./,'')==='www.instagram.com') ||
      !/^[a-z\d_.-]+$/i.test(name || '') || !value || /[^\x21-\x7e]|[;,]/.test(value) ||
      !/^\d+$/.test(expiry || '') || (Number(expiry)!==0 && Number(expiry)<=now))continue;
    result.set(name,value);
  }
  return result;
}

function queryVariables(handle,cursor) {
  const result={
    username:handle,first:12,include_multi_captions:true,
    data:{count:12,include_reel_media_seen_timestamp:true,include_relationship_info:true,
      latest_besties_reel_media:true,latest_reel_media:true}
  };
  for(const [provider,enabled] of Object.entries({
    MultiCaptionCarouselEnabled:true,ShortDramaEnabled:true,SEOIsCrawler:false,
    ThreadsStyleCommentsEnabled:false,ReelsRecoDebugOverlayEnabled:false
  }))result[relayPrefix+provider+'relayprovider']=enabled;
  if(cursor)Object.assign(result,{after:cursor,before:null,last:null});
  return result;
}

function updateIgCookies({cookies,expires},headers,pathname) {
  for(const header of headers.getSetCookie()){
    const [pair,...fields]=header.split(';');
    const equals=pair.indexOf('=');
    if(equals<1)continue;
    const name=pair.slice(0,equals).trim();
    const value=pair.slice(equals+1).trim();
    const attrs=new Map(fields.map(field=>{
      const [key,...parts]=field.trim().split('=');
      return [key.toLowerCase(),parts.join('=')];
    }));
    const domain=attrs.get('domain')?.replace(/^\./,'').toLowerCase();
    const cookiePath=attrs.get('path') || pathname.slice(0,pathname.lastIndexOf('/')) || '/';
    if(!cookies.has(name) || (domain && !['instagram.com','www.instagram.com'].includes(domain)) || cookiePath!=='/' ||
      !/^[a-z\d_.-]+$/i.test(name) || /[^\x21-\x7e]|[;,]/.test(value))continue;
    const maxAge=attrs.get('max-age');
    const deadline=maxAge!==undefined && /^-?\d+$/.test(maxAge) ? Date.now()+Number(maxAge)*1000 :
      Date.parse(attrs.get('expires') || '');
    if(!value || deadline<=Date.now())cookies.delete(name);
    else{
      expires.set(name,deadline);
      cookies.set(name,value);
    }
  }
}

async function readResponse(session,url,options,signal,stage) {
  let response;
  try{
    response=await session.fetcher(url,{...options,purpose:'ig-api',redirect:'manual',signal:AbortSignal.any([signal,AbortSignal.timeout(15000)])});
  }catch{
    signal.throwIfAborted();
    throw new Error('network');
  }
  if(!response.ok){
    await response.body?.cancel().catch(()=>{});
    if(response.status===429)throw new Error('rate-limit');
    if(response.status===403)throw new Error('forbidden');
    if(response.status===401 || (response.status>=300 && response.status<400))throw new Error('access');
    throw new Error(stage);
  }
  if(!response.body)throw new Error(stage);
  let bytes=0;
  const chunks=[];
  for await(const chunk of response.body){
    bytes+=chunk.length;
    if(bytes>16*1024*1024)throw new Error(stage);
    chunks.push(chunk);
  }
  // A response that raced sign-out cannot rotate or restore cookies.
  session.check();
  updateIgCookies(session,response.headers,new URL(url).pathname);
  session.check();
  return Buffer.concat(chunks).toString('utf8');
}

function markDirect(posts) {
  for(const post of posts)for(const media of post.media)if(media.type==='video'){
    media.videoUseTool=false;
    media.directBest=true;
  }
  return posts;
}

const reelsConnection=payload=>payload?.data?.fetch__XDTUserDict?.clips_connection;
const reelMediaConnection=payload=>payload?.data?.xdt_api__v1__feed__reels_media__connection;
const highlightsConnection=payload=>payload?.data?.highlights;

function emptyProof({pages,stop,probe,identity,errors}) {
  const ended=pages>0 && stop==='end' && !probe && !errors.length;
  return {requireEmptyEvidence:true,identityVerified:identity,operationVerified:pages>0,
    paginationVerified:ended,emptyVerified:ended && identity};
}

function checkOwnerHint(user,account,issue) {
  if(!user)return;
  if((user.username && String(user.username).toLowerCase()!==account.handle.toLowerCase()) ||
     ((user.pk!=null || user.id!=null) && account.accountId && !matchesOwner(user,account)))throw Error(issue);
}

function payloadMessage(payload) {
  return [payload?.message,...(Array.isArray(payload?.errors)?payload.errors.map(error=>error?.message):[])].join(' ');
}

function assertPayload(payload) {
  const message=payloadMessage(payload);
  if(payload?.challenge || payload?.checkpoint_url || /login_required|checkpoint_required|challenge_required/i.test(message))throw new Error('access');
  if(/feedback_required|please wait a few minutes|rate limit|too many requests/i.test(message))throw new Error('rate-limit');
}

// A Story can list several types for exactly one progressive URL without
// giving any of them dimensions. Bind the original size to that file only
// when the same resource appears at the highest size in the DASH manifest.
function storyVideoSize(item,variants){
  const {original_width:width,original_height:height,video_dash_manifest:mpd}=item;
  if(![width,height].every(n=>Number.isSafeInteger(n) && n>0 && n<=1000000) ||
     typeof mpd!=='string' || mpd.length>1024*1024 || mpd.includes('<!') ||
     variants.some(v=>v.url!==variants[0].url || v.width>0 && v.width!==width ||
       v.height>0 && v.height!==height))return;
  const source=new URL(variants[0].url);
  let matched=false;
  for(const part of mpd.split(/<Representation\b/).slice(1)){
    const attrs=part.slice(0,part.indexOf('>'));
    const w=attrs.match(/\bwidth=["'](\d+)["']/)?.[1];
    const h=attrs.match(/\bheight=["'](\d+)["']/)?.[1];
    if(!w && !h && !/video\//.test(attrs))continue;
    if(!(w>0 && h>0) || w>width || h>height)return;
    if(+w!==width || +h!==height)continue;
    const raw=part.split('</Representation>')[0].match(/<BaseURL\b[^>]*>\s*([^<]+)<\/BaseURL>/)?.[1];
    if(!raw)continue;
    try{
      const url=new URL(raw.replaceAll('&amp;','&'));
      if(!url.username && !url.password && url.origin===source.origin && url.pathname===source.pathname)matched=true;
    }catch{}
  }
  if(matched)return {width,height};
}

function bestVariant(item) {
  const versions=item?.video_versions;
  const video=Number(item?.media_type)===2 || (Array.isArray(versions) && versions.length>0);
  const choices=video?versions:item?.image_versions2?.candidates;
  if(!Array.isArray(choices))return null;
  const variants=choices.filter(choice=>mediaURL(choice?.url)).sort((a,b)=>(b.width*b.height||0)-(a.width*a.height||0));
  if(!variants.length)return null;
  if(video && !(variants[0].width>0 && variants[0].height>0)){
    const size=storyVideoSize(item,variants);
    if(size)variants[0]={...variants[0],...size};
  }
  const [best]=variants;
  return {variants:video?variants:undefined,hasAudio:item.has_audio,url:best.url,width:best.width,height:best.height,ext:video?'mp4':'jpg',fallback:variants.slice(1).map(choice=>choice.url)};
}

const mediaId=node=>String(node?.pk || String(node?.id||'').split('_')[0]);
const ownerId=user=>user?.pk && user?.id && String(user.pk)!==String(user.id)?'':String(user?.pk || user?.id || '');
function matchesOwner(user,account) {
  return ownerId(user)===account.accountId && (!user?.username ||
    String(user.username).toLowerCase()===account.handle.toLowerCase());
}
function storyRows(reel,account,highlight) {
  const items=Array.isArray(reel?.items)?reel.items:[];
  const rows=[],failed=[];
  const reelId=String(reel.id).split(':').pop();
  for(const [index,item] of items.entries()){
    const id=mediaId(item);
    if(!/^\d+$/.test(id)){failed.push({id:null,index,reason:'invalid-id'});continue;}
    if(!matchesOwner(reel.user,account) || (item.user && !matchesOwner(item.user,account))){
      failed.push({id,index,reason:'identity'});continue;
    }
    const media=bestVariant(item);
    const taken=new Date(publishedAt(item));
    if(!media || !Number.isFinite(+taken)){
      failed.push({id,index,reason:media?'unknown-date':'invalid-media'});continue;
    }
    rows.push([3,media.url,{
      media_id:id,post_id:highlight?reelId:id,
      ...(highlight?{highlight_title:String(reel.title||'')}:{}),
      user:{pk:account.accountId,username:account.handle},date:taken.toISOString(),
      description:item.caption?.text,sourceKind:'web',
      extension:media.ext,width:media.width,height:media.height,num:index+1,count:items.length,
      variants:media.variants,hasAudio:media.hasAudio,_fallback:media.fallback
    }]);
  }
  return {rows,seen:items.length,failed,skippedForeign:0};
}

function relayVariables(variables,params=[]) {
  const result={...variables};
  for(const param of params){
    const key='__relay_internal__pv__'+param+'relayprovider';
    if(!(key in result))result[key]=param!=='PolarisSEOIsCrawler';
  }
  return result;
}

const MAX_BUNDLE_BYTES=8*1024*1024;
const DEFAULT_INTERVAL_MS=2500;

async function waitInterval(baseMs,signal) {
  if(!(baseMs>0))return;
  const jitter=Math.floor(Math.random()*Math.min(1000,Math.max(1,Math.floor(baseMs*0.4))));
  await delay(baseMs+jitter,undefined,{signal});
}

async function scanOpsFromHtml(session,html,signal,targetName) {
  if(!html || !html.includes(bundlePrefix))return;
  const hasTarget=()=>{
    if(!targetName)return false;
    const found=session.ops.get(targetName);
    return Boolean(found?.docId && found?.params!==undefined);
  };
  if(hasTarget())return;
  const hrefs=[...new Set([...html.matchAll(/href="(https:\/\/static\.cdninstagram\.com\/rsrc\.php\/[^"]+\.js[^"]*)"/g)]
    .map(match=>match[1].replace(/&amp;/g,'&')))].slice(0,40).filter(href=>!session.scannedBundles.has(href));
  const opNames=[highlightsTrayOp.name,storiesGalleryOp.name].join('|');
  const docRe=new RegExp(`__d\\("(${opNames})_instagramRelayOperation",\\[\\],\\(function\\([^)]+\\).+?\\bexports="([^"]+)"`,'g');
  const paramRe=new RegExp(`__d\\("(${opNames})(?:\\.graphql|\\$Parameters)",\\[([^\\]]+)\\]`,'g');
  async function scanOne(href) {
    session.scannedBundles.add(href);
    let js='';
    try{
      const response=await session.fetcher(href,{purpose:'ig-static',redirect:'manual',signal:AbortSignal.any([signal,AbortSignal.timeout(10000)])});
      if(!response.ok || !response.body){
        await response.body?.cancel().catch(()=>{});
        if(response.status===429)throw Error('rate-limit');
        return;
      }
      let bytes=0;
      const chunks=[];
      let oversized=false;
      for await(const chunk of response.body){
        bytes+=chunk.length;
        if(bytes>MAX_BUNDLE_BYTES){oversized=true;break;}
        chunks.push(chunk);
      }
      if(oversized){await response.body?.cancel().catch(()=>{});return;}
      js=Buffer.concat(chunks).toString('utf8');
    }catch(error){
      signal.throwIfAborted();
      if(error.message==='rate-limit')throw error;
      return;
    }
    for(const match of js.matchAll(docRe)){
      if(!/^\d{1,32}$/.test(match[2]))continue;
      const current=session.ops.get(match[1])||{};
      session.ops.set(match[1],{...current,docId:match[2]});
    }
    for(const match of js.matchAll(paramRe)){
      const params=[...new Set(match[2].split(',').map(item=>item.trim()).filter(item=>item.endsWith('.relayprovider"')).map(item=>item.slice(1,-15)))];
      const current=session.ops.get(match[1])||{};
      session.ops.set(match[1],{...current,params});
    }
  }
  for(const href of hrefs){
    if(hasTarget())break;
    signal.throwIfAborted();
    session.check();
    await scanOne(href);
  }
}

async function resolveOp(session,account,signal,op,{forceRefresh=false}={}) {
  if(forceRefresh){
    session.ops.delete(op.name);
    session.opCache?.clear?.(op.name);
    session.scannedBundles.clear();
    session.scannedProfile=false;
    session.profileHtml=null;
  }
  const read=()=>{
    const found=session.ops.get(op.name);
    return found?.docId ? {docId:found.docId,params:found.params??op.params,fromCache:false} : null;
  };
  let resolved=read();
  if(resolved)return resolved;
  if(!forceRefresh){
    const cached=session.opCache?.get?.(op.name);
    if(/^\d{1,32}$/.test(cached?.docId || ''))return {docId:cached.docId,params:cached.params??op.params,fromCache:true};
  }
  await scanOpsFromHtml(session,session.home,signal,op.name);
  resolved=read();
  if(resolved){
    session.opCache?.set?.(op.name,{docId:resolved.docId,params:resolved.params});
    return resolved;
  }
  if(session.home.includes(bundlePrefix)){
    if(!session.profileHtml && !session.scannedProfile){
      session.scannedProfile=true;
      try{
        session.profileHtml=await readResponse(session,origin+'/'+account.handle+'/',{headers:{...session.headers(),accept:'text/html,*/*;q=0.8'}},signal,op.name);
      }catch(error){
        signal.throwIfAborted();
        if(['rate-limit','expired','aborted'].includes(error.message))throw error;
      }
    }
    if(session.profileHtml){
      await scanOpsFromHtml(session,session.profileHtml,signal,op.name);
      resolved=read();
      if(resolved){
        session.opCache?.set?.(op.name,{docId:resolved.docId,params:resolved.params});
        return resolved;
      }
    }
  }
  return {docId:op.docId,params:op.params,fromCache:false};
}

async function openSession(account,jar,signal,{fetcher=require('./safeRequest').safeRequest,userAgent,sessionBox,validate,opCache}={}) {
  const handle=account?.handle?.toLowerCase() || '';
  if(sessionBox?.current && sessionBox.jar===jar && sessionBox.handle===handle && sessionBox.current.validate===validate){
    sessionBox.current.check();
    if(opCache)sessionBox.current.opCache=opCache;
    return sessionBox.current;
  }
  if(account && !/^[a-z\d_][a-z\d_.]{0,29}$/i.test(handle))throw new Error(invalid);
  const expires=new Map();
  const snapshot=()=>{
    signal.throwIfAborted();
    validate?.();
    const saved=sessionSnapshot('IG',jar);
    if(!saved.content)throw Error(saved.status==='expired'?'expired':'access');
    return saved.content;
  };
  const cookies=igCookies(snapshot());
  const check=()=>{
    snapshot();
    if([...expires.values()].some(deadline=>deadline<=Date.now()))throw Error('expired');
    if(!cookies.has('sessionid') || !cookies.has('csrftoken'))throw Error('access');
  };
  const headers=()=>{
    check();
    return {accept:'*/*',...(userAgent?{'user-agent':userAgent}:{}),
      cookie:[...cookies].map(([name,value])=>name+'='+value).join('; '),
      'x-csrftoken':cookies.get('csrftoken')};
  };
  const session={cookies,expires,headers,fetcher,jar,handle,check,validate,opCache};
  const home=await readResponse(session,origin+'/',{headers:headers()},signal,bootstrapFailure);
  check();
  const tokens={
    fb_dtsg:home.match(/"DTSGInitialData",\[\],\{[^{}]*"token":"([^"]+)"/)?.[1],
    lsd:home.match(/"LSD",\[\],\{[^{}]*"token":"([^"]+)"/)?.[1],
    av:home.match(/"IG_USER_EIMU"\s*:\s*("?)(0|[1-9]\d*)\1(?=\s*[,}])/)?.[2]
  };
  if(tokens.av==='0')throw new Error('access');
  if(Object.values(tokens).some(value=>!value))throw new Error(bootstrapFailure);
  Object.assign(session,{tokens,home,ops:new Map(),scannedBundles:new Set(),scannedHome:false,scannedProfile:false});
  if(sessionBox)Object.assign(sessionBox,{jar,handle:session.handle,current:session});
  return session;
}

async function graphqlPage(session,account,signal,stage,docId,variables) {
  if(!session.cookies.get('sessionid') || !session.cookies.get('csrftoken'))throw new Error('access');
  const body=new URLSearchParams({...session.tokens,doc_id:docId,
    variables:JSON.stringify(variables),server_timestamps:'true'});
  const raw=await readResponse(session,origin+'/api/graphql',{method:'POST',body,
    headers:{...session.headers(),origin,referer:origin+'/'+account.handle+'/', 'x-fb-lsd':session.tokens.lsd,
      'x-ig-app-id':appId,'x-asbd-id':asbdId,'sec-fetch-dest':'empty','sec-fetch-site':'same-origin'}},signal,stage);
  try{return decode(raw.replace(/^for\s*\(\s*;\s*;\s*\)\s*;\s*/,''));}
  catch{throw new Error(stage);}
}

async function apiGet(session,account,signal,url,stage) {
  if(!session.cookies.get('sessionid') || !session.cookies.get('csrftoken'))throw new Error('access');
  const raw=await readResponse(session,url,{headers:{...session.headers(),'x-ig-app-id':appId,'x-asbd-id':asbdId,
    'x-requested-with':'XMLHttpRequest',referer:account.referer || origin+'/'+account.handle+'/'}},signal,stage);
  try{return decode(raw.replace(/^for\s*\(\s*;\s*;\s*\)\s*;\s*/,''));}
  catch{throw Object.assign(new Error(stage),{invalidDetail:true});}
}

function rowsForNode(node,account) {
  const postId=String(node?.pk || '');
  const ownerId=String(node?.user?.pk || node?.user?.id || '');
  if(node?.user?.id && String(node.user.id)!==ownerId)return [];
  const owner=node?.user?.username;
  if(!/^\d+$/.test(postId) || !/^\d+$/.test(ownerId) || !/^[\w-]+$/.test(node?.code || '') ||
    typeof owner!=='string' || owner.toLowerCase()!==account.handle.toLowerCase() ||
    (account.accountId && account.accountId!==ownerId))return [];
  if(node.carousel_media!==undefined && node.carousel_media!==null && !Array.isArray(node.carousel_media))return [];
  const children=node.carousel_media || [node];
  if(!children.length || children.length>20)return [];
  const taken=new Date(publishedAt(node));
  const base={post_id:postId,post_shortcode:node.code,user:{pk:ownerId,username:owner},
    date:Number.isFinite(+taken)?taken.toISOString():null,
    description:node.caption?.text,sourceKind:'web',
    count:Math.max(children.length,Number(node.carousel_media_count)||0)};
  const rows=[[2,base]];
  for(const [index,child] of children.entries()){
    const mediaId=String(child?.pk || child?.id || '');
    const type=Number(child?.media_type);
    if(!/^\d+$/.test(mediaId) || ![1,2].includes(type))continue;
    const choices=type===2?child.video_versions:child.image_versions2?.candidates;
    if(!Array.isArray(choices))continue;
    const variants=choices.filter(item=>mediaURL(item?.url)).sort((a,b)=>(b.width*b.height||0)-(a.width*a.height||0));
    if(!variants.length)continue;
    const [best]=variants;
    rows.push([3,best.url,{...base,media_id:mediaId,num:index+1,extension:type===2?'mp4':'jpg',variants:type===2?variants:undefined,hasAudio:child.has_audio,
      width:best.width,height:best.height,_fallback:variants.slice(1).map(item=>item.url)}]);
  }
  return rows;
}

function isForeignCollabNode(node,account,hasVerifiedOwnPosts) {
  const postId=String(node?.pk || '');
  const ownerId=String(node?.user?.pk || node?.user?.id || '');
  const owner=node?.user?.username;
  if(!/^\d+$/.test(postId) || !/^\d+$/.test(ownerId) || !/^[\w-]+$/.test(node?.code || '') || typeof owner!=='string')return false;
  const foreignOwner=owner.toLowerCase()!==account.handle.toLowerCase() || (Boolean(account.accountId) && account.accountId!==ownerId);
  if(!foreignOwner || (account.accountId && (account.accountId===ownerId || owner.toLowerCase()===account.handle.toLowerCase())))return false;
  const coauthors=Array.isArray(node.coauthor_producers)?node.coauthor_producers:[];
  const listedCoauthor=coauthors.some(coauthor=>{
    const coId=String(coauthor?.pk || coauthor?.id || '');
    const coName=typeof coauthor?.username==='string'?coauthor.username.toLowerCase():'';
    return (coName && coName===account.handle.toLowerCase()) || (account.accountId && coId===String(account.accountId));
  });
  return listedCoauthor || hasVerifiedOwnPosts;
}

async function instagramWebPosts(account,jar,signal,{probe=false,fetcher=require('./safeRequest').safeRequest,interval=DEFAULT_INTERVAL_MS,userAgent,onScan,onPage,sessionBox,validate,opCache,timelineDates,budget=createWorkBudget()}={}) {
  const range=instagramRange(account,probe);
  let observedOwner;
  const posts=new Map();
  const issues=new Set();
  let cursor,pages=0,stop='end',failed=0,authenticatedEvidence=false;
  const cursors=new Set();
  const seenCollabs=new Set(),failedIds=new Set();
  let identity=false;
  try{
    const session=await openSession(account,jar,signal,{fetcher,userAgent,sessionBox,validate,opCache});
    while(true){
      budget.consume('pages');
      if(pages)await waitInterval(interval,signal);
      const payload=await graphqlPage(session,account,signal,queryFailure,documentId,queryVariables(account.handle,cursor));
      assertPayload(payload);
      // av is the signed-in actor from the session bootstrap, never the
      // owner of the target timeline. Reject a session cleared by the query.
      if(probe)authenticatedEvidence=/^[1-9]\d*$/.test(session.tokens.av) &&
        Boolean(session.cookies.get('sessionid') && session.cookies.get('csrftoken'));
      const onlyLocationErrors=Array.isArray(payload?.errors) && payload.errors.every(error=>{
        const path=error?.path;
        return Array.isArray(path) && path.length===6 && path[0]===timelineField &&
          path[1]==='edges' && Number.isInteger(path[2]) && path[3]==='node' &&
          path[4]==='location' && path[5]==='profile_pic_url';
      });
      if(payload?.errors && !onlyLocationErrors)issues.add(queryFailure);
      const page=payload?.data?.[timelineField];
      if(!Array.isArray(page?.edges))throw new Error(queryFailure);
      const owner=page.user || payload.data.user;
      checkOwnerHint(owner,account,identityFailure);
      identity=Boolean(owner && /^\d+$/.test(ownerId(owner)) &&
        (account.accountId || owner.username?.toLowerCase()===account.handle.toLowerCase()));
      budget.consume('items',page.edges.length);
      if(!page.edges.length && !posts.size && !identity)issues.add(identityFailure);
      if(!page.edges.length && payload.errors?.length)issues.add(queryFailure);
      pages++;
      range?.beginPage();
      const parsedEdges=[];
      const beforeSkipped=range?.skipped;
      for(const edge of page.edges){
        const node=edge?.node;
        if(range){
          const time=publishedAt(node),id=mediaId(node),userId=ownerId(node?.user);
          const own=/^\d+$/.test(userId) && node?.user?.username?.toLowerCase()===account.handle.toLowerCase() &&
            (!account.accountId || userId===account.accountId);
          if(own && /^\d+$/.test(id)){
            if(observedOwner && observedOwner!==userId)throw Error(identityFailure);
            observedOwner=userId;
            range.observe(node,time);
            if(Number.isFinite(time) && node.code)timelineDates?.set(id,{time,userId,code:node.code});
          }
          if(range.skip(id,time)){
            if(!own && !isForeignCollabNode(node,account,!!observedOwner))issues.add(identityFailure);
            continue;
          }
        }
        parsedEdges.push({node,post:normalize(account,'posts',rowsForNode(node,account))[0] || null});
      }
      const hasVerifiedOwnPosts=posts.size>0 || parsedEdges.some(entry=>Boolean(entry.post));
      let fresh=0,freshCollabs=0;
      const pageFresh=[];
      for(const {node,post} of parsedEdges){
        if(!post){
          if(isForeignCollabNode(node,account,hasVerifiedOwnPosts)){
            const collabId=String(node.pk);
            if(!seenCollabs.has(collabId)){seenCollabs.add(collabId);freshCollabs++;}
            continue;
          }
          const id=mediaId(node);
          if(/^\d+$/.test(id))failedIds.add(id);
          else failed++;
          issues.add(identityFailure);
          continue;
        }
        if(!posts.has(post.id)){
          markDirect([post]);
          posts.set(post.id,post);
          pageFresh.push(post);
          fresh++;
        }else{
          markDirect([post]);
          posts.set(post.id,mergePost(posts.get(post.id),post,{observedSequence:pages}));
        }
        if(!post.date || !post.media.length || post.expected>post.media.length){
          failedIds.add(post.id);
          issues.add(invalid);
        }
      }
      if(pageFresh.length && onPage)await onPage(pageFresh);
      if(typeof page.page_info?.has_next_page!=='boolean')throw new Error(queryFailure);
      if(page.page_info.has_next_page && range?.crossed()){stop='date-cutoff';break;}
      if(!fresh && !freshCollabs && beforeSkipped===range?.skipped && (page.edges.length || page.page_info.has_next_page)){
        if(!posts.size && issues.has(identityFailure))throw new Error(identityFailure);
        stop='no-progress';
        throw new Error(pages===1?queryFailure:invalid);
      }
      if(!page.page_info.has_next_page)break;
      if(probe){stop='probe';break;}
      cursor=page.page_info.end_cursor;
      if(typeof cursor!=='string' || !cursor || cursors.has(cursor)){
        stop='invalid-cursor';
        throw new Error(invalid);
      }
      cursors.add(cursor);
    }
  }catch(error){
    signal.throwIfAborted();
    const issue=stopCodes.has(error.message)?error.message:invalid;
    if(stop==='end')stop=issue;
    issues.add(issue);
  }finally{
    onScan?.({pages,posts:posts.size,stop:signal.aborted?'stopped':stop,...range?.summary()});
  }
  const stats=range?.summary();
  if(stats?.unknownDate)issues.add('unknown-date');
  const errors=[...issues];
  return {posts:[...posts.values()],errors,observedOwner,...(probe?{authenticatedEvidence}:{}),coverage:listingCoverage('posts',{
    ...stats,
    ...emptyProof({pages,stop,probe,identity,errors}),pages,stop,errors,resolved:[...posts.keys()].filter(id=>!failedIds.has(id)).length,
    failed:failed+failedIds.size,failedIds:[...failedIds],skippedForeign:seenCollabs.size})};
}

function reelsVariables(userId,cursor) {
  const result={
    after:cursor||'',data:{include_feed_video:true,page_size:12,target_user_id:userId},
    first:12,id:userId
  };
  for(const [provider,enabled] of Object.entries({ShortDramaEnabled:false,ReelsRecoDebugOverlayEnabled:false}))
    result[relayPrefix+provider+'relayprovider']=enabled;
  return result;
}

async function mediaInfo(session,account,signal,id,issue) {
  const info=await apiGet(session,account,signal,origin+'/api/v1/media/'+id+'/info/',issue);
  assertPayload(info);
  const full=info?.items?.[0];
  if(!full || mediaId(full)!==id || !/^\d+$/.test(ownerId(full.user)))throw new Error(issue);
  return {...full,pk:id};
}

async function instagramWebReels(account,jar,signal,{probe=false,fetcher=require('./safeRequest').safeRequest,interval=DEFAULT_INTERVAL_MS,userAgent,
  onScan,onPage,sessionBox,validate,opCache,knownPosts,timelineDates,budget=createWorkBudget()}={}) {
  const range=instagramRange(account,probe);
  const invalidDetails=new Set();
  const posts=new Map(),seenIds=new Set(),failedIds=new Map(),foreignIds=new Set();
  const issue=scopeIssue.reels;
  const issues=new Set(),cursors=new Set();
  let cursor='',pages=0,stop='end',hydrated=0,invalidIdCount=0;
  const usable=post=>post?.date && post.media.length && !(post.expected>post.media.length);
  try{
    if(!/^\d+$/.test(account.accountId||''))throw new Error(issue);
    const session=await openSession(account,jar,signal,{fetcher,userAgent,sessionBox,validate,opCache});
    while(true){
      budget.consume('pages');
      if(pages)await waitInterval(interval,signal);
      const payload=await graphqlPage(session,account,signal,issue,reelsDocumentId,reelsVariables(account.accountId,cursor));
      assertPayload(payload);
      const page=reelsConnection(payload);
      if(!Array.isArray(page?.edges))throw new Error(issue);
      checkOwnerHint(payload.data.fetch__XDTUserDict,account,issue);
      checkOwnerHint(payload.data.user,account,issue);
      checkOwnerHint(page.user,account,issue);
      budget.consume('items',page.edges.length);
      if(payload.errors && (!Array.isArray(payload.errors) || payload.errors.length))issues.add(issue);
      pages++;
      range?.beginPage();
      const before=seenIds.size;
      const pageFresh=[];
      for(const edge of page.edges){
        const node=edge?.node?.media || edge?.node;
        const id=mediaId(node);
        if(!/^\d+$/.test(id)){
          if(!range?.skip(id,publishedAt(node)))invalidIdCount++;
          continue;
        }
        seenIds.add(id);
        const user=node?.user;
        const owner=ownerId(user);
        const known=knownPosts?.get(id);
        const matching=usable(known) && known.id===id && known.accountId===owner &&
          known.account.toLowerCase()===account.handle.toLowerCase() && known.url?.endsWith('/'+node.code+'/');
        const listed=timelineDates?.get(id);
        let time=publishedAt(node);
        if(range && !Number.isFinite(time)){
          if(listed && listed.userId===owner && listed.code===node.code)time=listed.time;
          else if(matching)time=Date.parse(known.date);
        }
        if(!matchesOwner(user,account)){
          if(/^\d+$/.test(owner) && owner!==account.accountId &&
             user?.username?.toLowerCase()!==account.handle.toLowerCase() && !posts.has(id) && !failedIds.has(id)){
            foreignIds.add(id);
          }else{
            foreignIds.delete(id);
            if(!range?.skip(id,time))failedIds.set(id,issue);
            else if(!Number.isFinite(time))issues.add(issue);
          }
          continue;
        }
        if(foreignIds.delete(id)){failedIds.set(id,issue);continue;}
        if(posts.has(id) && !failedIds.has(id))continue;
        if(range){
          if(Number.isFinite(time)){
            range.observe(node,time);
            if(range.skip(id,time))continue;
          }else{
            const hint=reelCreatedAt(node,id);
            if(!Number.isFinite(hint) || hint<range.start){
              range.observe(node,hint);
              range.skip(id,time,hint);
              continue;
            }
          }
        }
        try{
          if(!/^[\w-]+$/.test(node.code||''))throw new Error(issue);
          let post;
          if(matching){
            const [current]=normalize(account,'reels',rowsForNode({...node,pk:id},account));
            post=current?mergePost(known,current,{observedSequence:pages}):{...known,kind:'reel'};
          }else{
            [post]=normalize(account,'reels',rowsForNode({...node,pk:id},account));
            if(!usable(post)){
              if(hydrated++)await waitInterval(Math.min(interval,800),signal);
              const full=await mediaInfo(session,account,signal,id,issue);
              if(!matchesOwner(full.user,account) || full.code!==node.code)throw new Error(issue);
              if(range){
                const detailTime=publishedAt(full);
                if(!Number.isFinite(time))range.observe(node,detailTime);
                if(Number.isFinite(detailTime))time=detailTime;
                if(range.skip(id,time))continue;
              }
              [post]=normalize(account,'reels',rowsForNode(full,account));
            }
          }
          if(!usable(post))throw new Error(issue);
          markDirect([post]);
          posts.set(id,post);
          failedIds.delete(id);
          invalidDetails.delete(id);
          if(!known)pageFresh.push(post);
        }catch(error){
          signal.throwIfAborted();
          if(error.invalidDetail)invalidDetails.add(id);
          if(range && !Number.isFinite(time)){
            range.skip(id,time);
            if(error.message==='network')issues.add('network');
          }else failedIds.set(id,error.message==='network'?'network':issue);
          if(['rate-limit','access','expired','forbidden'].includes(error.message))throw error;
        }
        if(probe && posts.size)break;
      }
      if(pageFresh.length && onPage)await onPage(pageFresh);
      if(typeof page.page_info?.has_next_page!=='boolean')throw new Error(issue);
      if(probe && (posts.size || page.page_info.has_next_page)){stop='probe';break;}
      if(!page.page_info.has_next_page)break;
      if(range?.crossed()){stop='date-cutoff';break;}
      if(before===seenIds.size && !pageFresh.length){stop='no-progress';throw new Error(issue);}
      cursor=page.page_info.end_cursor;
      if(typeof cursor!=='string' || !cursor || cursors.has(cursor)){
        stop='invalid-cursor';throw new Error(issue);
      }
      cursors.add(cursor);
    }
  }catch(error){
    signal.throwIfAborted();
    const kept=['rate-limit','network','expired','aborted'].includes(error.message)?error.message:issue;
    if(stop==='end')stop=kept;
    issues.add(kept);
  }finally{
    onScan?.({pages,posts:posts.size,stop:signal.aborted?'stopped':stop,...range?.summary(),
      ...(invalidDetails.size?{invalidDetails:invalidDetails.size}:{})});
  }
  const stats=range?.summary();
  if(stats?.unknownDate)issues.add('unknown-date');
  if(invalidIdCount || failedIds.size)issues.add(issue);
  for(const error of failedIds.values())issues.add(error);
  const errors=[...issues];
  return {posts:[...posts.values()],errors,coverage:listingCoverage('reels',{
    ...stats,
    ...emptyProof({pages,stop,probe,identity:pages>0,errors}),pages,stop,errors,
    seen:seenIds.size+invalidIdCount,resolved:[...posts.keys()].filter(id=>!failedIds.has(id)).length,
    failed:failedIds.size+invalidIdCount,
    failedIds:[...failedIds.keys()],skippedForeign:foreignIds.size})};
}

async function fetchConnection(session,account,signal,issue,op,{interval,onPage,budget,variables,connection}) {
  const cursors=new Set();
  let cursor=null;
  while(true){
    budget.consume('pages');
    if(cursor)await waitInterval(interval,signal);
    const payload=await graphqlPage(session,account,signal,issue,op.docId,relayVariables(variables(cursor),op.params));
    assertPayload(payload);
    const page=connection(payload);
    if(!Array.isArray(page?.edges))throw new Error(issue);
    checkOwnerHint(page.user,account,issue);
    checkOwnerHint(payload.data.user,account,issue);
    budget.consume('items',page.edges.length);
    await onPage(page.edges,page.page_info?.has_next_page===false);
    if((payload.errors && (!Array.isArray(payload.errors) || payload.errors.length)) ||
       typeof page.page_info?.has_next_page!=='boolean')throw new Error(issue);
    if(!page.page_info.has_next_page)return;
    cursor=page.page_info.end_cursor;
    if(!page.edges.length || typeof cursor!=='string' || !cursor || cursors.has(cursor))throw new Error(issue);
    cursors.add(cursor);
  }
}

async function fetchHighlightsTray(session,account,signal,op,{interval,onPage,budget}) {
  return fetchConnection(session,account,signal,scopeIssue.highlight,op,{interval,onPage,budget,
    variables:after=>({user_id:account.accountId,...(after?{after}:{})}),
    connection:highlightsConnection});
}

async function runWithOpRetry(session,account,signal,opDef,issue,run) {
  let op=await resolveOp(session,account,signal,opDef);
  try{
    return await run(op);
  }catch(error){
    signal.throwIfAborted();
    if(!op.fromCache || error.message!==issue)throw error;
    op=await resolveOp(session,account,signal,opDef,{forceRefresh:true});
    return await run(op);
  }
}

async function readStories(account,jar,signal,options,highlight) {
  const scope=highlight?'highlight':'story',issue=scopeIssue[scope];
  const range=instagramRange(account,options.probe);
  const posts=new Map(),issues=new Set(),failedIds=new Set(),titles=new Map();
  const missingVideoSizes=new Set();
  const budget=options.budget || createWorkBudget();
  const interval=options.interval ?? DEFAULT_INTERVAL_MS;
  let stop='end',seen=0,pages=0,failed=0,hydrated=0,resolved=0;
  try{
    if(!/^\d+$/.test(account.accountId||''))throw new Error(issue);
    const session=await openSession(account,jar,signal,options);
    const readReel=async (reel,lastPage)=>{
      if(!Array.isArray(reel.items)){issues.add(issue);return;}
      const user=reel.user;
      if(!user && !reel.items.length && lastPage && String(reel.reel_id ?? reel.id)===account.accountId)return;
      const wrongOwner=!matchesOwner(user,account) && (user || !reel.items.length);
      if(wrongOwner && !reel.items.length)issues.add(issue);
      const fresh=[];
      for(let item of reel.items){
        budget.consume('items');
        if(range?.skip(mediaId(item),publishedAt(item)))continue;
        seen++;
        if(wrongOwner){issues.add(issue);failed++;continue;}
        const id=mediaId(item),variant=bestVariant(item);
        let limited=false;
        if((!item?.user || matchesOwner(item.user,account)) && /^\d+$/.test(id) && ((!user && !item?.user) || !variant || !(variant.width>0 && variant.height>0) || !Number.isFinite(publishedAt(item)))){
          try{
            if(hydrated++)await waitInterval(Math.min(interval,800),signal);
            const full=await mediaInfo(session,account,signal,id,issue);
            if(!matchesOwner(full.user,account))throw new Error(issue);
            const better=bestVariant(full);
            if(!user && !item?.user)item={...item,user:full.user};
            if(better && (!variant || (better.width>0 && better.height>0)))item={...full,caption:full.caption ?? item.caption,
              taken_at:full.taken_at || full.taken_at_timestamp || item.taken_at || item.taken_at_timestamp};
          }catch(error){
            signal.throwIfAborted();
            limited=error.message==='rate-limit';
            if(error.message==='network')issues.add('network');
          }
        }
        const parsed=storyRows({...reel,user:user || item?.user,items:[item]},account,highlight);
        const [post]=markDirect(normalize(account,scope,parsed.rows));
        if(!post || parsed.failed.length){
          failed++;
          if(/^\d+$/.test(id))failedIds.add(id);
          issues.add(issue);
        }else{
          resolved++;
          for(const media of post.media)if(!media.width || !media.height){
            if(media.type==='video')missingVideoSizes.add(post.id);
            else issues.add(issue);
          }
          const old=posts.get(post.id);
          if(old){
            posts.set(post.id,mergePost(old,post,{observedSequence:resolved}));
          }else{
            posts.set(post.id,post);
            fresh.push(post);
          }
        }
        if(limited)throw new Error('rate-limit');
      }
      if(fresh.length)await options.onPage?.(fresh);
    };
    if(highlight){
      try{
        await runWithOpRetry(session,account,signal,highlightsTrayOp,issue,op=>
          fetchHighlightsTray(session,account,signal,op,{interval,budget,onPage:edges=>{
            pages++;
            for(const edge of edges){
              const id=String(edge?.node?.id||edge?.node?.reel_id||'');
              if(!/^highlight:\d+$/.test(id)){issues.add(issue);continue;}
              checkOwnerHint(edge.node.user,account,issue);
              titles.set(id,edge.node.title);
            }
          }}));
      }catch(error){
        signal.throwIfAborted();
        if(!titles.size || ['rate-limit','network','access','forbidden'].includes(error.message))throw error;
        issues.add(issue);
        stop=issue;
      }
    }
    const ids=highlight?[...titles.keys()]:[account.accountId];
    for(let index=0;index<ids.length;index+=5){
      if(index)await waitInterval(Math.min(interval,1000),signal);
      const batch=ids.slice(index,index+5);
      const returned=new Set();
      await runWithOpRetry(session,account,signal,storiesGalleryOp,issue,op=>
        fetchConnection(session,account,signal,issue,op,{interval,budget,
          variables:after=>({after,initial_reel_id:batch[0],reel_ids:batch,first:Math.max(3,batch.length),last:2}),
          connection:reelMediaConnection,
          onPage:async (edges,lastPage)=>{
            pages++;
            for(const edge of edges){
              const reel=edge?.node,id=String(reel?.id ?? reel?.reel_id ?? '');
              if(!highlight && reel?.reel_id!=null && String(reel.reel_id)!==account.accountId){issues.add(issue);continue;}
              if(!batch.includes(id)){issues.add(issue);continue;}
              returned.add(id);
              await readReel({...reel,id,title:reel.title || titles.get(id)},lastPage);
            }
          }
        }));
      if(highlight && batch.some(id=>!returned.has(id)))issues.add(issue);
    }
  }catch(error){
    signal.throwIfAborted();
    stop=['rate-limit','network','expired','aborted'].includes(error.message)?error.message:issue;
    issues.add(stop);
  }
  const stats=range?.summary();
  if(stats?.unknownDate)issues.add('unknown-date');
  // Missing rendition dimensions do not mean the Stories listing failed.
  // Keep the scope partial and distinguish this case only after a clean end.
  const sizeOnly=!highlight && stop==='end' && !issues.size && !failed && missingVideoSizes.size>0;
  if(missingVideoSizes.size)issues.add(issue);
  const errors=[...issues];
  options.onScan?.({posts:posts.size,pages,stop,...stats,...(sizeOnly?{unverifiedVideoSizes:missingVideoSizes.size}:{})});
  return {posts:[...posts.values()],errors,coverage:listingCoverage(scope,{
    ...stats,...emptyProof({pages,stop,probe:options.probe,identity:pages>0,errors}),stop,errors,
    seen:seen+(stats?.skippedOutside||0)+(stats?.unknownDate||0),pages,failed,resolved,failedIds:[...failedIds]})};
}

function linkedResult(post,errors=[]) {
  if(post && (!post.date || !post.media.length || post.expected>post.media.length ||
      post.media.some(m=>!m.width || !m.height)))errors.push('post-incomplete');
  if(post && !errors.length)post={...post,sourceKind:'detail',contentVerified:true};
  return {post,errors,coverage:listingCoverage('post',{resolved:post?1:0,failed:post?0:1,
    stop:post?'end':'unverified',errors})};
}

function shortcodeId(code) {
  const alphabet='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  if(!/^[\w-]{1,32}$/.test(code))throw new Error(invalid);
  let value=0n;
  for(const char of code)value=value*64n+BigInt(alphabet.indexOf(char));
  return String(value);
}

async function instagramWebLinkedPost(link,jar,signal,{fetcher=require('./safeRequest').safeRequest,userAgent,sessionBox,validate,accounts=[]}={}) {
  try{
    const id=shortcodeId(link.id);
    const session=await openSession(null,jar,signal,{fetcher,userAgent,sessionBox,validate});
    const reel=link.url.includes('/reel/');
    const referer=origin+(reel?'/reel/':'/p/')+link.id+'/';
    const full=await mediaInfo(session,{referer},signal,id,queryFailure);
    const name=full.user?.username;
    if(full.code!==link.id || !/^[a-z\d_][a-z\d_.]{0,29}$/i.test(name||''))throw new Error(identityFailure);
    const account=target('IG',name);
    account.accountId=ownerId(full.user);
    const known=link.account || accounts.find(a=>a.key===account.key || (a.platform==='IG' && a.accountId===account.accountId));
    if(known && (known.handle.toLowerCase()!==account.handle.toLowerCase() ||
      (known.accountId && known.accountId!==account.accountId)))throw new Error(identityFailure);
    const [post]=markDirect(normalize(account,reel?'reels':'posts',rowsForNode(full,account)));
    if(!post?.media.length || (reel && !post.media.some(m=>m.type==='video')))throw new Error(queryFailure);
    return linkedResult({...post,url:referer});
  }catch(error){
    signal.throwIfAborted();
    return linkedResult(null,[stopCodes.has(error.message)?error.message:invalid]);
  }
}

async function instagramWebStory(account,storyId,jar,signal,{fetcher=require('./safeRequest').safeRequest,userAgent,sessionBox,validate}={}) {
  if(!/^\d+$/.test(String(storyId||'')))return linkedResult(null,[invalid]);
  try{
    const session=await openSession(account,jar,signal,{fetcher,userAgent,sessionBox,validate});
    const info=await apiGet(session,account,signal,origin+'/api/v1/media/'+storyId+'/info/',queryFailure);
    assertPayload(info);
    const full=Array.isArray(info?.items)?info.items[0]:null;
    if(!full)throw new Error(queryFailure);
    const owner=full?.user||{};
    const ownerId=String(owner.pk||owner.id||'');
    const ownerName=typeof owner.username==='string'?owner.username:'';
    if(!/^\d+$/.test(ownerId) || ownerName.toLowerCase()!==account.handle.toLowerCase() ||
      (account.accountId && ownerId!==String(account.accountId)))throw new Error(identityFailure);
    const [post]=markDirect(normalize(account,'story',storyRows({id:ownerId,user:owner,items:[full]},{...account,accountId:ownerId},false).rows));
    if(!post || post.id!==String(storyId))throw new Error(queryFailure);
    return linkedResult(post);
  }catch(error){
    signal.throwIfAborted();
    const issue=stopCodes.has(error.message)?error.message:invalid;
    return linkedResult(null,[issue]);
  }
}

async function instagramWebScope(account,jar,signal,options={}) {
  const scope=options.scope;
  if(scope==='reels')return instagramWebReels(account,jar,signal,options);
  if(scope!=='story' && scope!=='highlight')return {posts:[],errors:[invalid],coverage:listingCoverage(scope,{stop:invalid})};
  return readStories(account,jar,signal,options,scope==='highlight');
}

module.exports={instagramWebPosts,instagramWebScope,instagramWebStory,instagramWebLinkedPost,storyRows,shortcodeId};
