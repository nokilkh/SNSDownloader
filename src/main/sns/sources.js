const {sourceText,mergeAltField}=require('./contentMerge');
const {listingCoverage,calendarDay,dayInAccount}=require('./coverage');
const { spawn } = require('node:child_process');
const {ytFlags,resolveExecutable,resolveCommandPath,prepareCommand,buildToolEnvironment,listingURL}=require('./toolPolicy');
const path = require('node:path');

const {recordParser}=require('./records');
const {resolveXRoutes,inspectGalleryDlCapabilities,sha256,classifyRoutes}=require('./galleryRoutes');
const MAX_COMMAND_BUFFER = 1 * 1024 * 1024;
const MIN_X_GALLERY_DL_VERSION = '1.32.22';
const {classifyToolDiagnostic,createDiagnosticCollector}=require('./diagnostics');
const {system32}=require('./windowsAcl');
const galleryDlVersionCache = new Map();
const sites = {
  X: { host:'x.com', aliases:['twitter.com'], login:'https://x.com/i/flow/login', loginCookies:['auth_token','ct0'] },
  IG: { host:'instagram.com', aliases:[], login:'https://www.instagram.com/accounts/login/', loginCookies:['sessionid','csrftoken'] },
  TikTok: { host:'tiktok.com', aliases:[], login:'https://www.tiktok.com/login', loginCookies:['sessionid'] }
};
const {own,mediaURL}=require('./networkPolicy');

function target(platform, input) {
  if (!Object.hasOwn(sites, platform) || typeof input !== 'string') throw new Error('invalid-account');
  let handle = input.trim();
  if (handle.includes('/')) {
    const url = new URL(handle.includes('://') ? handle : 'https://' + handle);
    const site = sites[platform];
    if (url.protocol !== 'https:' || url.username || url.password || url.port ||
        ![site.host,...site.aliases].some(domain => [domain,'www.'+domain,'mobile.'+domain].includes(url.hostname)) ||
        !/^\/[^/]+\/?$/.test(url.pathname)) throw new Error('invalid-account');
    handle = url.pathname.split('/')[1];
  }
  handle = handle.replace(/^@/, '');
  const pattern = platform === 'X' ? /^[a-z0-9_]{1,15}$/i : /^[a-z0-9_][a-z0-9_.]{0,29}$/i;
  if (!pattern.test(handle) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(handle) || handle.endsWith('.')) throw new Error('invalid-account');
  return {platform, handle, key:platform+':'+handle.toLowerCase()};
}

function decode(json) {
  return JSON.parse(json.replace(/"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g, token =>
    /^-?\d{16,}$/.test(token) ? JSON.stringify(token) : token));
}

function routes(account,capabilities) {
  const {platform,handle} = account;
  if (platform === 'X') return [['posts',resolveXRoutes(account,capabilities).primary]];
  if (platform === 'TikTok') return [['posts',`https://www.tiktok.com/@${handle}/posts`]];
  const ig = 'https://www.instagram.com/';
  return [['posts',ig+handle+'/posts/'],['reels',ig+handle+'/reels/'],
    ['story',ig+'stories/'+handle+'/'],['highlight',ig+handle+'/highlights/']];
}

function sourceDate(value) {
  if (!value || !/^\d{4}-\d\d-\d\d/.test(String(value))) return null;
  const day=String(value).slice(0,10);
  if(!Number.isFinite(Date.parse(day)) || new Date(day).toISOString().slice(0,10)!==day)return null;
  const date = String(value).replace(' ', 'T');
  const parsed = new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(date) ? date : date+'Z');
  return Number.isFinite(+parsed) && parsed.getUTCFullYear()>1900 ? parsed.toISOString() : null;
}

const hasId=value=>/^[1-9]\d*$/.test(String(value||''));

function normalize(account, scope, rows, posts=new Map(), finish=true, outside) {
  for (const row of rows) {
    if (!Array.isArray(row) || ![2,3].includes(row[0])) continue;
    const m = row.at(-1);
    if (!m || typeof m !== 'object') continue;
    const x = account.platform === 'X';
    const ig = account.platform === 'IG';
    const story = ig && ['story','highlight'].includes(scope);
    if (story && row[0] !== 3) continue;
    if (x && (hasId(m.retweet_id) || hasId(m.quote_id) ||
        m.author?.name?.toLowerCase() !== account.handle.toLowerCase() ||
        (m.user?.id && String(m.user.id) !== String(m.author?.id)))) continue;
    const author = x ? m.author : ig ? m.user : m.author;
    const handle = x ? author?.name : ig ? (author?.username || m.username) : author?.uniqueId;
    if (handle && handle.toLowerCase() !== account.handle.toLowerCase()) continue;
    const accountId = String(author?.id || author?.pk || m.user_id || '');
    const id = String((x ? m.tweet_id : ig ? (story ? m.media_id : m.post_id) : m.id) || '');
    if (!/^\d+$/.test(id) || !/^\d+$/.test(accountId)) continue;
    const date=sourceDate(m.date) || posts.get(id)?.date;
    const excluded=!ig && date && (!account.accountId || account.accountId===accountId) &&
      !dayInAccount(calendarDay(Date.parse(date)),account);
    if(excluded && !x){
      outside?.add(id);
      continue;
    }
    if (row[0] === 3 && /^(audio|preview|cover|avatar)$/i.test(m.type || '')) continue;
    const shortcode = m.post_shortcode || m.shortcode;
    const kind = x ? (hasId(m.reply_id) ? 'reply':'post') : story ? 'story' : scope === 'reels' ? 'reel' : 'post';
    const url = x ? `https://x.com/${account.handle}/status/${id}` :
      ig ? (story ? `https://www.instagram.com/stories/${account.handle}/${id}/` : /^[\w-]+$/.test(shortcode || '') ? `https://www.instagram.com/p/${shortcode}/` : null) :
        `https://www.tiktok.com/@${account.handle}/${m.post_type === 'image' ? 'photo':'video'}/${id}`;
    const sourceKind=m.sourceKind || 'listing';
    const value=x?m.content:ig?m.description:m.desc;
    const field=sourceText(value,{sourceKind,confirmedEmpty:m.textState!=='unknown' &&
      m.contentVerified!==false && (value==='' || m.textState==='empty')});
    const post = posts.get(id) || {
      platform:account.platform, account:account.handle, accountId, id, date:date||null,
      ...(x && author.date ? {accountCreated:sourceDate(author.date)} : {}),
      ...field,sourceKind,contentVerified:m.contentVerified!==false && !['playlist','fallback','embed'].includes(sourceKind),kind,url,
      parent:x && hasId(m.reply_id) ? String(m.reply_id):null, media:[], memberships:[],
      expected:!story && Number(m.count) > 0 ? Number(m.count) : 0
    };
    if (!post.date) post.date=sourceDate(m.date);
    if(post.textState==='unknown' && field.textState!=='unknown')Object.assign(post,field);
    if(!story && Number.isSafeInteger(Number(m.count)))post.expected=Math.max(post.expected,Number(m.count));
    if(x && ([m.pinned,m.is_pinned,m.isPinned].some(v=>v===true || v===1 || v==='true') ||
      String(author.pinned_tweet_id||'')===id || [author.pinned_tweet_ids_str,author.pinned_tweet_ids]
        .some(ids=>Array.isArray(ids) && ids.some(value=>String(value)===id))))post.pinned=true;
    posts.set(id,post);
    // X still needs the ordered, dated tail (including pins) to assess the
    // timeline boundary and count the full UTC search window.
    if(excluded || (!ig && !date && (account.since || account.until)))continue;
    if (scope === 'highlight') post.memberships.push({id:String(m.post_id),title:String(m.highlight_title || '')});
    if (row[0] !== 3) continue;
    const ext = String(m.extension || '').toLowerCase();
    const type = /^(mp4|webm|mkv|mov|m4v)$/.test(ext) || /^(video|animated_gif)$/.test(m.type) || String(row[1]).startsWith('ytdl:') ? 'video' : 'image';
    const order = Number(m.num) || 0;
    const alt = x && type === 'image' && typeof m.description === 'string' && m.description.length ? m.description : undefined;
    let urls = [row[1],m.video_url,...(Array.isArray(m._fallback) ? m._fallback : [])].filter(mediaURL);
    if (x && type === 'image' && urls[0]) {
      const original = new URL(urls[0]);
      const sizes = ['orig','4096x4096','large','medium','small'];
      urls = sizes.map(size => {
        original.searchParams.set('name',size);
        return original.href;
      });
    }
    const mediaId = String(m.media_id || m.file_id || (x && urls[0] ? new URL(urls[0]).pathname.split('/').at(-1) : '') || order);
    const videoUseTool = type === 'video' && Boolean(url);
    const width = Number(m.width_original || m.width) || 0;
    const height = Number(m.height_original || m.height) || 0;
    const directBest = Boolean(x && type === 'video' && width > 0 && height > 0 && urls[0] && new URL(urls[0]).pathname.toLowerCase().endsWith('.mp4'));
    const media = { id:mediaId, order,type,ext,alt, altState:alt ? 'present' : x && type === 'image' ? 'unknown' : 'na',
      urls:[...new Set(urls)], postUrl:url, videoUseTool, ...(directBest ? {directBest:true} : {}),
      width, height };
    if(type==='video'){
      const variants=(Array.isArray(m.variants)?m.variants:[]).map((v,i)=>({
        urls:(Array.isArray(v.urls)?v.urls:[v.url]).filter(mediaURL),
        width:Number(v.width)||0,height:Number(v.height)||0,fps:Number(v.fps)||0,
        ...(/^[1-9]\d*$/.test(String(v.filesize)) && Number.isSafeInteger(+v.filesize)?{filesize:+v.filesize}:{}),
        ...(account.platform==='TikTok' && typeof v.toolFormatId==='string' &&
          /^(?:bytevc1|h264|h265)_\d{2,4}p_[1-9]\d{0,9}$/.test(v.toolFormatId)?{toolFormatId:v.toolFormatId}:{}),
        bitrate:Number(v.bitrate)||0,sourceVariantId:String(v.sourceVariantId??v.id??i)
      })).filter(v=>v.urls.length).sort((a,b)=>b.width*b.height-a.width*a.height || b.fps-a.fps || b.bitrate-a.bitrate);
      const top=variants[0];
      const hasAudio=m.hasAudio??m.has_audio;
      Object.assign(media,{variants,expectedAudio:m.type==='animated_gif' || hasAudio===false || m.acodec==='none'?'none':
        hasAudio===true || m.audioCodec || m.acodec?'required':'unknown',
        hasAudio,codec:m.codec||m.vcodec,audioCodec:m.audioCodec||m.acodec,duration:Number(m.duration)||0,
        fps:top?.fps || Number(m.fps||m.frame_rate)||0,bitrate:top?.bitrate||Number(m.bitrate)||0,
        sourceVariantId:top?.sourceVariantId??m.sourceVariantId,variantVerified:Boolean(top?.width && top?.height)});
      if(top){
        media.width=top.width||width;media.height=top.height||height;
        media.urls=[...new Set([...variants.flatMap(v=>v.urls),...media.urls])];
      }
    }
    const existing=post.media.find(item=>item.id===media.id);
    if(!existing)post.media.push(media);
    else Object.assign(existing,mergeAltField(existing,media,{platform:account.platform}));
  }
  if(!finish)return;
  return [...posts.values()].map(post => {
    if(!post.media.length && !post.text && !post.expected)post.contentMissing=true;
    post.media.sort((a,b)=>a.order-b.order);
    if (post.media.filter(item=>item.type==='video').length>1) {
      for (const item of post.media) item.videoUseTool=false;
    }
    return post;
  });
}

const activeChildren=new Set();
const childTasks=new Map();

function killProcessTree(child) {
  if (!child.pid || child.exitCode!=null || child.signalCode!=null) return;
  let forced=false;
  const force=()=>{
    if(forced)return;
    forced=true;
    try { child.kill('SIGKILL'); } catch {}
  };
  if (process.platform === 'win32') {
    return new Promise(resolve=>{
      try{
        const killer=spawn(path.win32.join(system32(),'taskkill.exe'),['/pid',String(child.pid),'/T','/F'],
          {env:buildToolEnvironment('taskkill'),windowsHide:true,shell:false,stdio:['ignore','ignore','ignore'],timeout:5000,killSignal:'SIGKILL'});
        killer.once('error',force);
        killer.once('close',code=>{if(code!==0)force();resolve();});
      }catch{force();resolve();}
    });
  }
  try {
    process.kill(-child.pid, 'SIGTERM');
    const timer=setTimeout(()=>{
      if(activeChildren.has(child))try{process.kill(-child.pid,'SIGKILL');}catch{}
    },2000);
    timer.unref();
    child.once('close',()=>clearTimeout(timer));
  } catch { force(); }
}

async function stopChildren(){
  for(const task of childTasks.values())task.abort();
  await Promise.allSettled([...childTasks.values()].map(task=>task.closed));
}

function runFile(exe,args,options){
  return runFileStream(exe,args,options);
}
function runFileStream(exe, args, { signal, timeout = 120000, env, maxBuffer = MAX_COMMAND_BUFFER,
  onStdout,stderrLimit=256*1024,format,maxRecordBytes,maxTotalBytes,maxRecords,budget,onRecord } = {}) {
  const parser=onRecord && recordParser({format,maxRecordBytes,maxTotalBytes,maxRecords,budget,onRecord,decode});
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      err.code = 'ABORT_ERR';
      err.killReason = 'abort';
      reject(err);
      return;
    }
    let child;
    try{child=spawn(exe,args,{
      env:env ?? buildToolEnvironment(exe),
      windowsHide: true,
      shell: false,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe']
    });}catch{
      reject(Object.assign(Error('spawn'),{code:'spawn',toolError:true}));
      return;
    }
    const stdoutChunks = [];
    const diagnostic=createDiagnosticCollector({stderrLimit});
    let stdoutBytes = 0;

    let spawnError,termination,resolveClosed,outputLimited=false;
    const closed=new Promise(resolve=>{resolveClosed=resolve;});
    let killed = false;
    let killReason = null;
    let timer = null;

    const cleanup = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      signal?.removeEventListener('abort', onAbort);
    };
    const terminate = (reason) => {
      if (killed) return;
      killed = true;
      killReason = reason;
      termination=killProcessTree(child);
    };
    const onAbort = () => terminate('abort');
    activeChildren.add(child);
    childTasks.set(child,{closed,abort:onAbort});
    signal?.addEventListener('abort', onAbort, { once: true });
    if (timeout > 0) {
      timer = setTimeout(() => terminate('timeout'), timeout);
    }

    const reading=(async()=>{
      try{
        for await(const chunk of child.stdout){
          if(killed)continue;
          if(parser)await parser.write(chunk);
          else if(onStdout){
            if((stdoutBytes+=chunk.length)>(maxTotalBytes ?? require('./workBudget').limits.output))terminate('maxBuffer');
            else await onStdout(chunk);
          }
          else if((stdoutBytes+=chunk.length)>maxBuffer)terminate('maxBuffer');
          else stdoutChunks.push(chunk);
        }
        if(parser && !killed)await parser.end();
      }catch(error){
        outputLimited=error.message==='work-limit';
        terminate('invalid-output');
      }
    })();
    child.stderr.on('data',diagnostic.write);
    child.stderr.on('error',()=>terminate('invalid-output'));

    child.on('error', error => { spawnError=error; });
    child.once('close', async (code, exitSignal) => {
      cleanup();
      activeChildren.delete(child);
      await reading;
      await termination;
      childTasks.delete(child);
      resolveClosed();
      if(spawnError && (!killReason || killReason==='invalid-output')){
        const code=spawnError.code==='ENOENT'?'ENOENT':'spawn';
        reject(Object.assign(Error('spawn'),{code,toolError:true}));
        return;
      }
      const stdout=Buffer.concat(stdoutChunks).toString('utf8');
      const summary=diagnostic.result();
      if(code===0 && !killed && !exitSignal){
        resolve({stdout,...summary});
        return;
      }
      const reason=killReason || (exitSignal?'signal':'nonzero-exit');
      // Extract structured errors while stdout is still private. Only share
      // the classification, including when a timeout follows an earlier 429.
      const structured=toolIssue({stdout});
      const issue=summary.rateLimited || structured==='rate-limit'?'rate-limit':
        structured!=='extractor'?structured:diagnostic.issue();
      const err=Object.assign(Error(reason),summary,{killReason,killed});
      if(issue && issue!=='extractor')err.diagnosticCode=issue;
      if(reason==='abort')Object.assign(err,{name:'AbortError',code:'ABORT_ERR'});
      else if(reason==='maxBuffer')err.code='ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
      else if(reason==='timeout')Object.assign(err,{name:'TimeoutError',code:'ETIMEDOUT'});
      else if(reason==='invalid-output')err.code=issue==='rate-limit'?'rate-limit':outputLimited?'unverified':'extractor';
      else err.code=issue==='rate-limit'?'rate-limit':code ?? 'signal';
      reject(err);
    });
  });
}

async function command(name,args,signal,timeout=120000,environment,stream={}){
  signal?.throwIfAborted();
  const prepared=await prepareCommand(name,args,environment);
  return runFileStream(prepared.exe,prepared.args,{...stream,signal,timeout,env:prepared.env});
}

function parseVersion(text) {
  const match = /(?:^|\s|v)(\d+)\.(\d+)(?:\.(\d+))?/.exec(String(text || '').trim());
  return match ? [Number(match[1]), Number(match[2]), Number(match[3] || 0)] : null;
}

function versionAtLeast(version, minimum = MIN_X_GALLERY_DL_VERSION) {
  const current = Array.isArray(version) ? version : parseVersion(version);
  const targetVersion = Array.isArray(minimum) ? minimum : parseVersion(minimum);
  if (!current || !targetVersion) return false;
  for (let i = 0; i < 3; i++) {
    if ((current[i] || 0) !== (targetVersion[i] || 0)) return (current[i] || 0) > (targetVersion[i] || 0);
  }
  return true;
}

function resetGalleryDlVersionCache() {
  galleryDlVersionCache.clear();
  capabilityCache.clear();
}

async function galleryDlVersion(signal, runner = command) {
  const resolved = runner === command ? resolveExecutable('gallery-dl') : runner.resolve?.();
  const cacheKey = resolved ? resolved.stamp+':'+await sha256(resolved.path) : null;
  if (cacheKey && galleryDlVersionCache.has(cacheKey)) return galleryDlVersionCache.get(cacheKey);
  const {stdout,rateLimited,stderrTruncated}=await runner(resolved ? resolved.path : 'gallery-dl',
    ['--config-ignore','--version'],signal,10000);
  if(rateLimited || stderrTruncated)throw Object.assign(Error('unverified'),{rateLimited,code:'unverified'});
  const parsed = parseVersion(stdout);
  const version = parsed ? parsed.join('.') : null;
  if (cacheKey && version && versionAtLeast(parsed, MIN_X_GALLERY_DL_VERSION)) {
    galleryDlVersionCache.clear();
    galleryDlVersionCache.set(cacheKey, version);
  }
  return version;
}

async function ensureXGalleryDlVersion(signal, runner = command) {
  const version = await galleryDlVersion(signal, runner);
  if (!version || !versionAtLeast(version, MIN_X_GALLERY_DL_VERSION)) {
    throw Object.assign(
      new Error(`gallery-dl ${MIN_X_GALLERY_DL_VERSION} or newer is required for X`),
      { code: 'outdated-tool', version }
    );
  }
  return version;
}

const capabilityCache=new Map();
async function ensureXGalleryDlCapabilities(signal,runner=command){
  const version=await ensureXGalleryDlVersion(signal,runner);
  const resolved=runner===command?resolveExecutable('gallery-dl'):runner.resolve?.();
  const digest=resolved && await sha256(resolved.path);
  const key=resolved && [resolved.stamp,version,digest].join(':');
  if(key && capabilityCache.has(key))return capabilityCache.get(key);
  let result;
  try{
    result=await inspectGalleryDlCapabilities(resolved?.path || 'gallery-dl',{signal,runner,version});
  }catch(error){
    signal?.throwIfAborted();
    if(error.name==='AbortError' || toolIssue(error)==='rate-limit')throw error;
    return {version,x:classifyRoutes()};
  }
  if(key && result.x.repliesIncluded){
    if(await sha256(resolved.path)!==digest)return {version,x:classifyRoutes()};
    capabilityCache.clear();
    capabilityCache.set(key,result);
  }
  return result;
}

const toolIssue=classifyToolDiagnostic;

function buildEnumerateArgs(account, url, cookieFile, probe=false) {
  const args = ['--config-ignore','--no-download','--no-colors','--http-timeout',probe?'8':'20','-R',probe?'0':'1',
    '-o','extractor.twitter.text-tweets=true','-o','extractor.twitter.replies=true',
    '-o','extractor.twitter.retweets=false','-o','extractor.twitter.quoted=false',
    '-o','extractor.twitter.articles=false','-o','extractor.tiktok.audio=false',
    '-o','output.private=true','-J'];
  if (account.platform==='X') {
    args.push('-o','extractor.twitter.ratelimit=abort');
  }
  if(!probe && account.platform==='IG' && account.since && /\/(?:posts|reels)\/$/.test(url)){
    // gallery-dl supplies UTC dates. Only interpolate a normalized date, never user input.
    const start=new Date(account.since+'T00:00:00+08:00').toISOString().slice(0,19).replace('T',' ');
    args.push('--post-filter',"not date or str(date) >= '"+start+"' or pinned or abort()");
  }
  if (cookieFile) args.push('-o','extractor.cookies-update=false','--cookies',cookieFile);
  if (probe) {
    args.push('--post-range','1-3');
    if (account.platform==='X') {
      args.push(
        '-o','extractor.twitter.retries-api=0',
        '-o','extractor.twitter.showreplies=false',
        '-o','extractor.twitter.showmore=false',
        '-o','extractor.twitter.limit=10'
      );
    }
  }
  return args;
}

async function enumerate(account, scope, url, cookieFile, signal, probe=false,runner=command,budget) {
  url=listingURL(account,scope,url);
  if (account.platform === 'X') await ensureXGalleryDlVersion(signal,runner);
  const args = buildEnumerateArgs(account, url, cookieFile, probe);
  let environment;
  if (process.platform==='darwin' && account.platform==='TikTok' && /^https:\/\/www\.tiktok\.com\/@[^/]+\/photo\/\d+$/.test(url)) {
    environment={useGalleryWheel:true};
  }
  function invalidRow(row){
    if(!Array.isArray(row))return true;
    if(![2,3].includes(row[0]))return false;
    const m=row.at(-1);
    if(account.platform!=='X')return false;
    if(hasId(m?.retweet_id) || hasId(m?.quote_id) ||
      (m?.author?.name && m.author.name.toLowerCase()!==account.handle.toLowerCase()))return false;
    if(!/^\d+$/.test(m?.author?.id||'') || !m?.author?.name ||
       (m.user?.id && String(m.user.id)!==String(m.author.id)))return true;
    if(/^\d+$/.test(m.tweet_id||''))return false;
    const date=sourceDate(m.date);
    if(date && (!requested.accountId || requested.accountId===String(m.author.id)) &&
       !dayInAccount(calendarDay(Date.parse(date)),requested)){
      skippedRows++;
      return false;
    }
    return true;
  }
  const issues=new Set(),collected=new Map(),outside=new Set();
  const requested=probe?{...account,since:null,until:null}:account;
  let unresolved=0,seen=false,truncated=false,skippedRows=0;
  const onRecord=row=>{
    if(row[0]===-1)issues.add(toolIssue(row[1]));
    if([2,3,6].includes(row[0]))seen=true;
    if(invalidRow(row))unresolved++;
    normalize(requested,scope,[row],collected,false,outside);
  };
  try {
    const {stderr,rateLimited,stderrTruncated,diagnosticCode}=await runner('gallery-dl',[...args,'--',url],signal,probe?25000:480000,environment,{format:'array',onRecord,budget});
    if(stderrTruncated){truncated=true;issues.add('extractor');}
    if(rateLimited || toolIssue({stderr})==='rate-limit')issues.add('rate-limit');
    else if(diagnosticCode)issues.add(diagnosticCode);
    else if(/\b(error|critical)\b|login required|authenticated cookies/i.test(stderr))issues.add(toolIssue({stderr}));
  }catch(error){
    if(error.toolError || error.name==='AbortError' || error.code==='ENOENT' || (!seen && error.name==='TimeoutError'))throw error;
    if(error.stderrTruncated){truncated=true;issues.add('extractor');}
    const issue=toolIssue(error);
    if(!issues.size || issue!=='extractor')issues.add(issue);
  }
  const posts=normalize(account,scope,[],collected);
  if(!posts.length && seen && !outside.size && !skippedRows)issues.add('unverified');
  const search=account.platform==='X' && url.startsWith('https://x.com/search?');
  const linked=/\/(status|photo|video)\/\d+\/?$/.test(url);
  if(unresolved)issues.add('listing-incomplete');
  const errors=[...issues];
  const stop=probe?'probe':errors.length?'unverified':search || linked?'end':'timeline';
  return {posts,errors:[...new Set(errors)],...(truncated?{stderrTruncated:true}:{}),coverage:listingCoverage(scope,{
    stop,resolved:posts.length,failed:unresolved,skippedOutside:outside.size+skippedRows,errors})};
}

function tiktokPlaylist(account, stdout, unknown=new Set()) {
  const rows = stdout.trim().split(/\r?\n/).filter(Boolean).flatMap(line => {
    const item = decode(line);
    const date = new Date(Number(item.timestamp)*1000);
    if (typeof item.uploader !== 'string' || item.uploader.toLowerCase() !== account.handle.toLowerCase() ||
        !/^\d+$/.test(String(item.id)) || !/^\d+$/.test(String(item.uploader_id)) ||
        (account.accountId && String(item.uploader_id)!==account.accountId))return [];
    if(!(Number(item.timestamp)>0) || !Number.isFinite(+date)){
      unknown.add(String(item.id));
      return [];
    }
    if(!dayInAccount(calendarDay(+date),account) || !(Number(item.duration)>0))return [];
    const videoUrl = 'https://www.tiktok.com/@'+item.uploader+'/video/'+item.id;
    if (typeof item.url !== 'string' || item.url.split('?')[0].toLowerCase() !== videoUrl.toLowerCase()) return [];
    return [[3,'ytdl:'+videoUrl,{
      id:item.id, author:{id:item.uploader_id,uniqueId:item.uploader},
      date:date.toISOString(), desc:item.description, sourceKind:'playlist', type:'video', extension:'mp4', num:0
    }]];
  });
  return {posts:normalize(account,'posts',rows).map(post=>({...post,fromPublicPlaylist:true})),
    unknownDate:unknown.size,errors:unknown.size?['photos-unverified','unknown-date']:['photos-unverified']};
}

async function findTikTokAlbum(post,signal,{gate}={}) {
  const account=target('TikTok',post.account);
  if (!/^\d+$/.test(post.id)) return null;
  const url='https://www.tiktok.com/@'+account.handle+'/photo/'+post.id;
  try {
    const result=await enumerate(account,'posts',url,null,signal,true);
    if(result.stderrTruncated && gate)gate.stderrTruncated=true;
    if(result.errors.includes('rate-limit'))throw Object.assign(Error('rate-limit'),{code:'rate-limit'});
    return result.posts.find(candidate=>candidate.id===post.id && candidate.accountId===post.accountId &&
      candidate.url===url && candidate.media.some(media=>media.type==='image') &&
      candidate.media.every(media=>media.type==='image')) || null;
  } catch(error) {
    signal.throwIfAborted();
    if(toolIssue(error)==='rate-limit')throw error;
    return null;
  }
}

async function publicFallback(account, signal, probe=false,budget) {
  if (account.platform === 'X') {
    const routes=resolveXRoutes(account,await ensureXGalleryDlCapabilities(signal));
    const result=await enumerate(account,'posts',routes.fallback,null,signal,probe,undefined,budget);
    result.errors.push('replies-unverified');
    return result;
  }
  if(account.platform!=='TikTok' || target('TikTok',account.handle).handle!==account.handle)throw Error('invalid-account');
  const args = [...ytFlags,'--flat-playlist','--no-progress','--no-warnings','--socket-timeout','12','--retries','0','--dump-json'];
  if (probe) args.push('--playlist-items','1:3');
  const result={posts:[],errors:['photos-unverified']};
  const unknown=new Set(),requested=probe?{...account,since:null,until:null}:account;
  try{
    const {stderr,rateLimited,stderrTruncated,diagnosticCode}=await command('yt-dlp',[...args,'--','https://www.tiktok.com/@'+account.handle],signal,probe?25000:480000,{},{
      format:'jsonl',budget,onRecord:item=>result.posts.push(...tiktokPlaylist(requested,JSON.stringify(item),unknown).posts)
    });
    if(stderrTruncated){result.stderrTruncated=true;result.errors.push('extractor');}
    if(rateLimited || diagnosticCode || /\berror\b/i.test(stderr))result.errors.push(rateLimited?'rate-limit':diagnosticCode || toolIssue({stderr}));
  }catch(error){
    signal?.throwIfAborted();
    if(!result.posts.length)throw error;
    if(error.stderrTruncated){result.stderrTruncated=true;result.errors.push('extractor');}
    result.errors.push(toolIssue(error));
  }
  if(unknown.size){
    result.unknownDate=unknown.size;
    result.errors.push('unknown-date');
  }
  return result;
}

module.exports = {
  resolveCommandPath,resolveExecutable,resolveXRoutes,ensureXGalleryDlCapabilities,runFileStream,runFile, stopChildren, activeChildren, MIN_X_GALLERY_DL_VERSION, sites, own, target, routes, decode, normalize, command,
  parseVersion, versionAtLeast, galleryDlVersion, ensureXGalleryDlVersion, resetGalleryDlVersionCache,
  toolIssue, buildEnumerateArgs, enumerate, mediaURL, tiktokPlaylist, publicFallback, findTikTokAlbum
};
