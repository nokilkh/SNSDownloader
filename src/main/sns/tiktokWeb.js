const {createRemoteWindow,installSnapshot}=require('./remoteWindow');
const {setTimeout:delay}=require('node:timers/promises');
const {normalize,mediaURL,decode,command,toolIssue}=require('./sources');
const {listingCoverage}=require('./coverage');
const path=require('node:path');
const {existsSync}=require('node:fs');

const secUidPattern=/^MS4wLjABAAAA[\w-]+$/;

async function runCreatorQuery(account,pluginDir,signal,{probe=false,id,secUid,runner=command}={}){
  const args=['--ignore-config','--no-plugin-dirs','--plugin-dirs',pluginDir,'--use-extractors','sns:tiktok',
    '--no-cache-dir','--flat-playlist','--lazy-playlist','--no-progress','--no-warnings','--socket-timeout','12',
    '--extractor-retries',probe?'3':'5','--retries','0','--print','%(sns_item)j'];
  if(probe)args.push('--playlist-items','1:3');
  const extra=[];
  if(id && /^\d+$/.test(id))extra.push('post_id='+id);
  if(secUid && secUidPattern.test(secUid))extra.push('sec_uid='+secUid);
  if(extra.length)args.push('--extractor-args','snsaccount:'+extra.join(';'));
  let issue;
  const posts=[];
  let end=false,cutoff=false,incomplete=false,observedSecUid;
  const onRecord=item=>{
    try{
      if(item?.cutoff===true){
        cutoff=true;
        incomplete=true;
        return;
      }
      if(item?.emptyPage===true && item.last===true){
        end=true;
        return;
      }
      const batch=accountPage(account,{itemList:[item],statusCode:0,hasMore:!item.last});
      posts.push(...batch.posts);
      if(!observedSecUid && batch.secUid)observedSecUid=batch.secUid;
      incomplete ||= batch.incomplete;
      end=item.last===true;
    }catch{incomplete=true;}
  }
  try{
    const result=await runner('yt-dlp',[...args,'--','https://www.tiktok.com/@'+account.handle],signal,
      probe?45000:480000,{PYTHONDONTWRITEBYTECODE:'1'},{format:'jsonl',onRecord});
    if(result?.rateLimited)issue='rate-limit';
    else if(result?.stderrTruncated)issue='extractor';
  }catch(error){
    signal.throwIfAborted();
    issue=toolIssue(error);
  }
  const errors=issue?[issue]:[];
  if(incomplete || (!end && !probe && !id))errors.push('photos-unverified');
  if(id && !posts.some(p=>p.id===id) && !errors.length)errors.push('unverified');
  const stop=cutoff?'cutoff':id && posts.some(p=>p.id===id)?'target':end?'end':probe?'probe':'unverified';
  return {posts,errors,secUid:observedSecUid,cutoff,coverage:listingCoverage('posts',{
    resolved:posts.length,failed:Number(incomplete),errors,stop,reachedEnd:end && !cutoff})};
}

async function creatorPosts(account,signal,{probe=false,id,runner}={}){
  const pluginDir=[process.resourcesPath,path.resolve(__dirname,'../../../resources')].filter(Boolean)
    .map(root=>path.join(root,'tiktok-plugins')).find(dir=>existsSync(path.join(dir,'sns','yt_dlp_plugins','extractor','sns_tiktok.py')));
  if(!pluginDir)return {posts:[],errors:['missing-tool']};
  const cached=secUidPattern.test(account.secUid || '') ? account.secUid : null;
  if(cached){
    const fast=await runCreatorQuery(account,pluginDir,signal,{probe,id,runner,secUid:cached});
    if(fast.posts.length || fast.errors.includes('rate-limit') || fast.cutoff || fast.coverage.state==='empty')return fast;
  }
  return runCreatorQuery(account,pluginDir,signal,{probe,id,runner});
}

function accountPage(account,page) {
  if(page.statusCode!==0 || !Array.isArray(page.itemList) || typeof page.hasMore!=='boolean')throw Error('unverified');
  const posts=[];
  let incomplete=false, secUid;
  for(const item of page.itemList){
    if(typeof item?.author?.uniqueId!=='string' || item.author.uniqueId.toLowerCase()!==account.handle.toLowerCase() ||
      (account.accountId && String(item.author.id)!==account.accountId) || !(Number(item.createTime)>0) ||
      !Number.isFinite(+new Date(Number(item.createTime)*1000)) || !/^\d+$/.test(item.author.id) || !/^\d+$/.test(item.id)){
      incomplete=true;
      continue;
    }
    if(!secUid && secUidPattern.test(item.author.secUid || ''))secUid=item.author.secUid;
    const images=item.imagePost?.images;
    if((item.imagePost && !Array.isArray(images)) || (item.video?.bitrateInfo && !Array.isArray(item.video.bitrateInfo))){
      incomplete=true;continue;
    }
    const variants=(item.video?.bitrateInfo || []).filter(v=>Array.isArray(v?.PlayAddr?.UrlList) && v.PlayAddr.UrlList.some(mediaURL))
      .sort((a,b)=>b.PlayAddr.Height*b.PlayAddr.Width-a.PlayAddr.Height*a.PlayAddr.Width || b.Bitrate-a.Bitrate);
    const base={id:item.id,author:item.author,desc:item.desc,sourceKind:'web',date:new Date(Number(item.createTime)*1000).toISOString(),
      count:images?.length || 1,post_type:images?'image':'video'};
    const rows=[];
    if(images){
      for(const [index,img] of images.entries()){
        const urls=Array.isArray(img?.imageURL?.urlList)?img.imageURL.urlList.filter(mediaURL):[];
        if(urls.length)rows.push([3,urls[0],{...base,num:index+1,extension:'jpg',width:img.imageWidth,height:img.imageHeight,_fallback:urls.slice(1)}]);
      }
    }else{
      const addr=variants[0]?.PlayAddr;
      const urls=variants.flatMap(v=>v.PlayAddr.UrlList).concat(item.video?.playAddr || []).filter(mediaURL);
      if(urls.length)rows.push([3,urls[0],{...base,num:0,extension:'mp4',variants:variants.map((v,i)=>({
        urls:v.PlayAddr.UrlList,width:v.PlayAddr.Width,height:v.PlayAddr.Height,bitrate:v.Bitrate,
        fps:v.FPS||v.Fps||v.PlayAddr.Fps,sourceVariantId:v.GearName||v.PlayAddr.Uri||i
      })),duration:item.video.duration,hasAudio:item.video.hasAudio,codec:item.video.codecType,
      fps:item.video.fps,bitrate:item.video.bitrate,width:addr?.Width || item.video.width,height:addr?.Height || item.video.height,_fallback:urls.slice(1)}]);
    }
    if(rows.length!==base.count || !rows.length)incomplete=true;
    const [post]=normalize(account,'posts',[[2,base],...rows]);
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
    return context?.isLogin!==false && viewer?.isCurrentUser!==false &&
      (context?.isLogin===true || viewer?.isCurrentUser===true) &&
      typeof viewer?.uniqueId==='string' && /^[\w.]{1,30}$/.test(viewer.uniqueId) &&
      typeof viewer.secUid==='string' && secUidPattern.test(viewer.secUid);
  }catch{return false;}
}

async function checkTikTokViewer(session,signal){
  const url='https://www.tiktok.com/foryou';
  const response=await session.fetch(url,{credentials:'include',redirect:'manual',cache:'no-store',
    signal:AbortSignal.any([signal,AbortSignal.timeout(12000)])});
  if(response.status!==200 || response.url!==url){
    await response.body?.cancel().catch(()=>{});
    const issue=classifyListingResponse(response.status);
    return {issue:issue && issue!=='photos-unverified'?issue:'unverified'};
  }
  return {authenticatedEvidence:tikTokViewerEvidence(await response.text())};
}

async function webPosts(account,jar,signal,{probe=false,id,BrowserWindow}={}) {
  const {win,load,dispose}=createRemoteWindow('TikTok',{purpose:'list',BrowserWindow});
  const wc=win.webContents, dbg=wc.debugger;
  const posts=new Map(), pending=new Map();
  const visited=new Set();
  const issues=new Set();
  let cursor='0',end=false,partial=false,pages=0,last=Date.now(),onMessage,reading=Promise.resolve();
  let authenticatedEvidence=false;
  const timers=new AbortController();
  const timed=async(task,ms)=>{
    const timer=new AbortController();
    try{return await Promise.race([task,delay(ms,false,{signal:AbortSignal.any([signal,timer.signal,timers.signal]),ref:false})]);}
    finally{timer.abort();}
  };
  const destroy=()=>{
    try{if(onMessage)dbg.removeListener('message',onMessage);}catch{}
    timers.abort();
    try{if(dbg.isAttached())dbg.detach();}catch{}
    if(!win.isDestroyed())win.destroy();
  };
  signal.addEventListener('abort',destroy,{once:true});
  try{
    signal.throwIfAborted();
    await installSnapshot(wc.session,'TikTok',jar,signal);
    if(probe && jar){
      const viewer=await checkTikTokViewer(wc.session,signal);
      if(!viewer.authenticatedEvidence){
        const issue=viewer.issue || 'unverified';
        return {posts:[],errors:[issue],authenticatedEvidence:false,
          coverage:listingCoverage('posts',{stop:issue,errors:[issue],resolved:0})};
      }
      authenticatedEvidence=viewer.authenticatedEvidence;
    }
    await load('about:blank');
    dbg.attach('1.3');
    onMessage=(_event,method,p)=>{
      if(method==='Network.responseReceived'){
        let u;
        try{u=new URL(p.response.url);}catch{return;}
        if(u.origin!=='https://www.tiktok.com' || u.pathname!=='/api/post/item_list/')return;
        const error=classifyListingResponse(p.response.status);
        if(error)issues.add(error);
        else pending.set(p.requestId,u.searchParams.get('cursor') || '0');
        return;
      }
      if(!pending.has(p.requestId))return;
      if(method==='Network.loadingFailed'){issues.add('network');pending.delete(p.requestId);return;}
      if(method!=='Network.loadingFinished')return;
      const start=pending.get(p.requestId);pending.delete(p.requestId);
      reading=reading.then(async()=>{
        if(end || signal.aborted)return;
        if(start!==cursor){issues.add('photos-unverified');return;}
        const r=await dbg.sendCommand('Network.getResponseBody',{requestId:p.requestId});
        const body=r.base64Encoded?Buffer.from(r.body,'base64').toString():r.body;
        const issue=classifyListingResponse(200,body);
        if(issue){issues.add(issue);return;}
        const page=decode(body);
        const batch=accountPage(account,page);
        for(const post of batch.posts)posts.set(post.id,post);
        pages++;partial ||= batch.incomplete;last=Date.now();
        end=page.hasMore===false;
        visited.add(start);
        if(!end && (!page.cursor || visited.has(String(page.cursor))))issues.add('photos-unverified');
        cursor=String(page.cursor);
      }).catch(()=>issues.add('photos-unverified'));
    };
    dbg.on('message',onMessage);
    await dbg.sendCommand('Network.enable');
    const loaded=await timed(load('https://www.tiktok.com/@'+account.handle).then(()=>true),15000);
    if(!loaded && !issues.size && !end)issues.add('network');
    const deadline=Date.now()+(probe?15000:180000);
    while(!end && !issues.size && !(id && posts.has(id)) && !(probe && pages) && Date.now()<deadline && Date.now()-last<20000){
      signal.throwIfAborted();
      await timed(wc.executeJavaScript('window.scrollTo(0,document.documentElement.scrollHeight)').catch(()=>{}),1000);
      await delay(500,undefined,{signal});
    }
    await reading;
    if(!end && !issues.size && !(id && posts.has(id)) && !(probe && pages))issues.add('network');
  }catch{signal.throwIfAborted();issues.add('network');}
  finally{
    signal.removeEventListener('abort',destroy);
    if(!win.isDestroyed())destroy();
    else if(onMessage)dbg.removeListener('message',onMessage);
    await dispose();
    await reading;
  }
  signal.throwIfAborted();
  if(partial || (id && !posts.has(id) && !issues.size))issues.add('photos-unverified');
  const errors=[...issues];
  const stop=errors[0] || (end?'end':probe?'probe':'target');
  return {posts:[...posts.values()],errors,...(probe?{authenticatedEvidence}:{}),coverage:listingCoverage('posts',{
    pages,stop,errors,resolved:posts.size,failed:Number(partial),reachedEnd:end})};
}
module.exports={tikTokViewerEvidence,accountPage,webPosts,creatorPosts,classifyListingResponse};
