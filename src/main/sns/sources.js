const {sourceText,mergeAltField}=require('./contentMerge');
const {listingCoverage}=require('./coverage');
const { spawn } = require('node:child_process');
const { accessSync, constants: fsConstants, existsSync, readdirSync, realpathSync, statSync } = require('node:fs');
const path = require('node:path');

const {recordParser}=require('./records');
const {resolveXRoutes,inspectGalleryDlCapabilities,sha256,classifyRoutes}=require('./galleryRoutes');
const MAX_COMMAND_BUFFER = 1 * 1024 * 1024;
const MIN_X_GALLERY_DL_VERSION = '1.32.22';
const RATE_LIMIT_PATTERN = /(?:\bHTTP(?:\/[\d.]+)?(?: Error)?\s+429\b|\b429\s+(?:too many requests|client error)\b|\bstatus(?:\s+code)?\s*[:=]?\s*429\b|(?<!\d)429(?=\s+rate[- ]?limit\b)|\brate[- ]?limit(?:ed|ing|s|error)?\b)/i;
const ACCESS_PATTERN = /login|authrequired|authorizationerror|authenticated cookies|could not authenticate|private account|sign in|\bHTTP(?:\/[\d.]+)?(?: Error)?\s+401\b/i;
const galleryDlVersionCache = new Map();
const sites = {
  X: { host:'x.com', aliases:['twitter.com'], login:'https://x.com/i/flow/login', loginCookies:['auth_token','ct0'] },
  IG: { host:'instagram.com', aliases:[], login:'https://www.instagram.com/accounts/login/', loginCookies:['sessionid','csrftoken'] },
  TikTok: { host:'tiktok.com', aliases:[], login:'https://www.tiktok.com/login', loginCookies:['sessionid'] }
};
const own = (host, domain) => host === domain || host.endsWith('.' + domain);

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

function mediaURL(value) {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.port && !url.username && !url.password &&
      (/^v\d+[a-z]*-webapp-prime\.tiktok\.com$/i.test(url.hostname) ||
      ['twimg.com','cdninstagram.com','fbcdn.net','tiktokcdn.com','tiktokcdn-us.com','tiktokcdn-eu.com','tiktokv.com','byteoversea.com','ibytedtos.com','muscdn.com','ttwstatic.com']
        .some(domain => own(url.hostname, domain)));
  } catch { return false; }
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

function normalize(account, scope, rows, posts=new Map(), finish=true) {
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
      platform:account.platform, account:account.handle, accountId, id, date:sourceDate(m.date),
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

function pythonFrameworkBins() {
  if (process.platform !== 'darwin') return [];
  const root = '/Library/Frameworks/Python.framework/Versions';
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && /^\d+\.\d+/.test(entry.name))
      .map(entry => entry.name)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
      .map(version => path.join(root, version, 'bin'))
      .filter(existsSync);
  } catch {
    return [];
  }
}

const activeChildren=new Set();
const childTasks=new Map();

function killProcessTree(child) {
  if (!child.pid || child.exitCode!=null || child.signalCode!=null) return;
  const force=()=>{
    try { child.kill('SIGKILL'); } catch {}
  };
  if (process.platform === 'win32') {
    return new Promise(resolve=>{
      try{
        const killer=spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        killer.on('error',force);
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
  onStdout,stderrLimit=256*1024,format,maxRecordBytes,onRecord } = {}) {
  const parser=onRecord && recordParser({format,maxRecordBytes,onRecord,decode});
  const cookieIndex=args.indexOf('--cookies');
  const cookieFile=cookieIndex<0?null:args[cookieIndex+1];
  const redact=value=>cookieFile?value.replaceAll(cookieFile,'[redacted]'):value;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      err.code = 'ABORT_ERR';
      err.killReason = 'abort';
      reject(err);
      return;
    }
    const child = spawn(exe, args, {
      env,
      windowsHide: true,
      shell: false,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const stdoutChunks = [];
    let diagnostic=Buffer.alloc(0),rateLimited=false,stderrTruncated=false;
    let stdoutBytes = 0;

    let spawnError,termination,resolveClosed;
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
          else if(onStdout)await onStdout(chunk);
          else if((stdoutBytes+=chunk.length)>maxBuffer)terminate('maxBuffer');
          else stdoutChunks.push(chunk);
        }
        if(parser && !killed)await parser.end();
      }catch{
        terminate('invalid-output');
      }
    })();
    child.stderr.on('data',chunk=>{
      const data=Buffer.concat([diagnostic,chunk]);
      rateLimited ||= RATE_LIMIT_PATTERN.test(data.subarray(Math.max(0,diagnostic.length-128)).toString());
      stderrTruncated ||= data.length>stderrLimit;
      diagnostic=data.subarray(Math.max(0,data.length-stderrLimit));
    });

    child.on('error', error => { spawnError=error; });
    child.once('close', async (code, exitSignal) => {
      cleanup();
      activeChildren.delete(child);
      await reading;
      await termination;
      childTasks.delete(child);
      resolveClosed();
      if(spawnError && (!killReason || killReason==='invalid-output')){
        spawnError.toolError=true;
        if(cookieFile)delete spawnError.spawnargs;
        reject(spawnError);
        return;
      }
      const stdout = redact(Buffer.concat(stdoutChunks).toString('utf8'));
      const stderr = redact(diagnostic.toString('utf8'));
      if(killReason==='invalid-output'){
        reject(Object.assign(Error('Invalid extractor output'),{code:rateLimited?'rate-limit':'extractor',killReason,stderr}));
        return;
      }
      if (killReason === 'abort') {
        const err = Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR', killReason: 'abort', killed: true, stdout, stderr });
        reject(err);
        return;
      }
      if (killReason === 'maxBuffer') {
        const err = Object.assign(new Error('Command stdout/stderr maxBuffer exceeded'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', killReason: 'maxBuffer', killed: true, stdout, stderr });
        reject(err);
        return;
      }
      if (killReason === 'timeout') {
        const err = Object.assign(new Error(`Command timed out: ${exe}`), { name: 'TimeoutError', code: 'ETIMEDOUT', killReason: 'timeout', killed: true, stdout, stderr });
        reject(err);
        return;
      }
      if (code === 0 && !killed) {
        resolve({ stdout, stderr,rateLimited,stderrTruncated });
        return;
      }
      const err = Object.assign(new Error(`Command failed: ${exe}`), {
        code: rateLimited?'rate-limit':code ?? exitSignal ?? 1,
        signal: exitSignal,
        killed,
        stdout,
        stderr
      });
      reject(err);
    });
  });
}

function commandSearchDirs() {
  const key = Object.keys(process.env).find(k => k.toUpperCase() === 'PATH') || 'PATH';
  const bundled = process.platform === 'win32' && process.resourcesPath ? path.join(process.resourcesPath, 'tools', 'windows') : null;
  const pathEntries = String(process.env[key] || '').split(path.delimiter).filter(Boolean);
  return {
    key,
    bundled,
    dirs: [
      bundled,
      ...pathEntries,
      '/opt/homebrew/bin',
      '/usr/local/bin',
      process.env.HOME && path.join(process.env.HOME, '.local', 'bin'),
      ...pythonFrameworkBins()
    ].filter(Boolean)
  };
}

function resolveExecutable(name) {
  const { dirs } = commandSearchDirs();
  const candidates = process.platform === 'win32'
    ? (name.toLowerCase().endsWith('.exe') ? [name] : [name + '.exe', name])
    : [name];
  for (const dir of dirs) {
    for (const file of candidates) {
      const full = path.join(dir, file);
      try {
        const st = statSync(full);
        if (!st.isFile()) continue;
        if (process.platform !== 'win32') accessSync(full, fsConstants.X_OK);
        let real = full;
        try { real = realpathSync(full); } catch {}
        return { path: full, stamp: `${full}\0${real}\0${st.ino}:${st.mtimeMs}:${st.size}` };
      } catch {}
    }
  }
  return null;
}

function resolveCommandPath(name,{platform=process.platform,bundled,pathApi=path,resolveExecutable:lookup=resolveExecutable}={}){
  if(pathApi.isAbsolute(name))return name;
  if(/[\\/]/.test(name))throw Error('invalid-tool-path');
  const resolved=lookup(name);
  if(resolved)return resolved.path;
  if(platform==='win32' && bundled)return pathApi.join(bundled,/\.exe$/i.test(name)?name:name+'.exe');
  return name;
}

function command(name,args,signal,timeout=120000,environment,stream={}){
  const {key,bundled,dirs}=commandSearchDirs();
  const exe=resolveCommandPath(name,{bundled});
  const env={...process.env,...environment,[key]:dirs.join(path.delimiter)};
  return runFileStream(exe,args,{signal,timeout,env,...stream});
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
  const { stdout } = await runner(resolved ? resolved.path : 'gallery-dl', ['--version'], signal, 10000);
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
    if(error.name==='AbortError')throw error;
    return {version,x:classifyRoutes()};
  }
  if(key && result.x.repliesIncluded){
    if(await sha256(resolved.path)!==digest)return {version,x:classifyRoutes()};
    capabilityCache.clear();
    capabilityCache.set(key,result);
  }
  return result;
}

function structuredStdoutIssue(stdout) {
  if (typeof stdout !== 'string') return null;
  const trimmed = stdout.trim();
  if (!trimmed.startsWith('[')) return null;
  let rows;
  try { rows = decode(trimmed); } catch { return null; }
  if (!Array.isArray(rows)) return null;
  const issues = rows
    .filter(row => Array.isArray(row) && row[0] === -1 && row[1] && typeof row[1] === 'object')
    .map(row => toolIssue({ error: row[1].error, message: row[1].message }));
  if (!issues.length) return null;
  return ['outdated-tool','missing-tool','rate-limit','access','forbidden','profile-unverified','storage','network']
    .find(issue => issues.includes(issue)) || issues[0];
}

function toolIssue(error) {
  const structuredError = typeof error?.error === 'string' ? error.error : '';
  const details = [structuredError, error?.stderr || error?.message || error].filter(Boolean).join(' ').slice(-16000);
  if (error?.code === 'ENOENT') return 'missing-tool';
  if (['tool-capability-unverified','access','rate-limit','network','forbidden','missing-tool','outdated-tool','storage','unverified'].includes(error?.code)) return error.code;
  if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || error?.killReason === 'maxBuffer') return 'extractor';
  if (error?.status===429 || error?.statusCode===429) return 'rate-limit';
  if (['media-invalid','media-unverified','archive-inconsistent','archive-conflict','quality-upgrade-failed','content-unverified'].includes(error?.code)) return error.code;
  if (error?.code === 'invalid-media') return 'media-invalid';
  if (error?.code === 'incomplete-media') return 'network';
  if (/^(?:RateLimitError)$/i.test(structuredError)) return 'rate-limit';
  if (/^(?:AuthRequired|AuthorizationError)$/i.test(structuredError)) return 'access';
  const stdoutIssue = structuredStdoutIssue(error?.stdout);
  if (stdoutIssue && ['outdated-tool','missing-tool','rate-limit','access','forbidden','profile-unverified','storage'].includes(stdoutIssue)) {
    return stdoutIssue;
  }
  if (RATE_LIMIT_PATTERN.test(details)) return 'rate-limit';
  if (ACCESS_PATTERN.test(details)) return 'access';
  if (/\b403 Forbidden\b|\bHTTP(?:\/[\d.]+)?(?: Error)?\s+403\b/i.test(details)) return 'forbidden';
  if (/^NotFoundError Requested user could not be found\b|^KeyError ['"]username['"]$/i.test(details)) return 'profile-unverified';
  if (/no space|enospc/i.test(details)) return 'storage';
  if (stdoutIssue === 'network') return 'network';
  if (error?.name === 'TimeoutError' || error?.killReason === 'timeout' || error?.code === 'ETIMEDOUT') return 'network';
  if (/network|connection|timeout|timed out|permission|resolve host|operation not permitted/i.test(details)) return 'network';
  return 'extractor';
}

function buildEnumerateArgs(account, url, cookieFile, probe=false) {
  const args = ['--config-ignore','--no-download','--no-colors','--http-timeout',probe?'8':'20','-R',probe?'0':'1',
    '-o','extractor.twitter.text-tweets=true','-o','extractor.twitter.replies=true',
    '-o','extractor.twitter.retweets=false','-o','extractor.twitter.quoted=false',
    '-o','extractor.twitter.articles=false','-o','extractor.tiktok.audio=false',
    '-o','output.private=true','-J'];
  if (account.platform==='X') {
    args.push('-o','extractor.twitter.ratelimit=abort');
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

async function enumerate(account, scope, url, cookieFile, signal, probe=false,runner=command) {
  if (account.platform === 'X') await ensureXGalleryDlVersion(signal,runner);
  const args = buildEnumerateArgs(account, url, cookieFile, probe);
  let environment;
  if (process.platform==='darwin' && account.platform==='TikTok' && /^https:\/\/www\.tiktok\.com\/@[^/]+\/photo\/\d+$/.test(url)) {
    const name='gallery_dl-1.32.21-py3-none-any.whl';
    const roots=[process.resourcesPath,path.resolve(__dirname,'../../../resources')].filter(Boolean);
    const archive=roots.map(root=>path.join(root,'tools','macos',name)).find(existsSync);
    if (archive) environment={PYTHONPATH:[archive,process.env.PYTHONPATH].filter(Boolean).join(path.delimiter)};
  }
  function invalidRow(row){
    if(!Array.isArray(row))return true;
    if(![2,3].includes(row[0]))return false;
    const m=row.at(-1);
    if(account.platform!=='X')return false;
    if(hasId(m?.retweet_id) || hasId(m?.quote_id) ||
      (m?.author?.name && m.author.name.toLowerCase()!==account.handle.toLowerCase()))return false;
    return !/^\d+$/.test(m?.tweet_id||'') || !/^\d+$/.test(m?.author?.id||'') ||
      !m?.author?.name || (m.user?.id && String(m.user.id)!==String(m.author.id));
  }
  const issues=new Set(),collected=new Map();
  let unresolved=0,seen=false;
  const onRecord=row=>{
    if(row[0]===-1)issues.add(toolIssue(row[1]));
    if([2,3,6].includes(row[0]))seen=true;
    if(invalidRow(row))unresolved++;
    normalize(account,scope,[row],collected,false);
  };
  try {
    const {stderr,rateLimited,stderrTruncated}=await runner('gallery-dl',[...args,'--',url],signal,probe?25000:480000,environment,{format:'array',onRecord});
    if(stderrTruncated && !rateLimited)issues.add('extractor');
    if(rateLimited || RATE_LIMIT_PATTERN.test(stderr))issues.add('rate-limit');
    else if(/\b(error|critical)\b|login required|authenticated cookies/i.test(stderr))issues.add(toolIssue({stderr}));
  }catch(error){
    if(error.toolError || error.name==='AbortError' || error.code==='ENOENT' || (!seen && error.name==='TimeoutError'))throw error;
    const issue=toolIssue(error);
    if(!issues.size || issue!=='extractor')issues.add(issue);
  }
  const posts=normalize(account,scope,[],collected);
  if(!posts.length && seen)issues.add('unverified');
  const search=account.platform==='X' && url.startsWith('https://x.com/search?');
  const linked=/\/(status|photo|video)\/\d+\/?$/.test(url);
  if(unresolved)issues.add('listing-incomplete');
  const errors=[...issues];
  const stop=probe?'probe':errors.length?'unverified':search || linked?'end':'timeline';
  return {posts,errors:[...new Set(errors)],coverage:listingCoverage(scope,{
    stop,resolved:posts.length,failed:unresolved,errors})};
}

function tiktokPlaylist(account, stdout) {
  const rows = stdout.trim().split(/\r?\n/).filter(Boolean).flatMap(line => {
    const item = decode(line);
    const date = new Date(Number(item.timestamp)*1000);
    if (typeof item.uploader !== 'string' || item.uploader.toLowerCase() !== account.handle.toLowerCase() ||
        !/^\d+$/.test(String(item.id)) || !/^\d+$/.test(String(item.uploader_id)) ||
        !item.timestamp || !Number.isFinite(+date) || !(Number(item.duration)>0)) return [];
    const videoUrl = 'https://www.tiktok.com/@'+item.uploader+'/video/'+item.id;
    if (typeof item.url !== 'string' || item.url.split('?')[0].toLowerCase() !== videoUrl.toLowerCase()) return [];
    return [[3,'ytdl:'+videoUrl,{
      id:item.id, author:{id:item.uploader_id,uniqueId:item.uploader},
      date:date.toISOString(), desc:item.description, sourceKind:'playlist', type:'video', extension:'mp4', num:0
    }]];
  });
  return {posts:normalize(account,'posts',rows).map(post=>({...post,fromPublicPlaylist:true})),errors:['photos-unverified']};
}

async function findTikTokAlbum(post,signal) {
  const account=target('TikTok',post.account);
  if (!/^\d+$/.test(post.id)) return null;
  const url='https://www.tiktok.com/@'+account.handle+'/photo/'+post.id;
  try {
    const result=await enumerate(account,'posts',url,null,signal,true);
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

async function publicFallback(account, signal, probe=false) {
  if (account.platform === 'X') {
    const routes=resolveXRoutes(account,await ensureXGalleryDlCapabilities(signal));
    const result=await enumerate(account,'posts',routes.fallback,null,signal,probe);
    result.errors.push('replies-unverified');
    return result;
  }
  const args = ['--ignore-config','--flat-playlist','--no-progress','--no-warnings','--socket-timeout','12','--retries','0','--dump-json'];
  if (probe) args.push('--playlist-items','1:3');
  const result={posts:[],errors:['photos-unverified']};
  try{
    const {stderr,rateLimited,stderrTruncated}=await command('yt-dlp',[...args,'--','https://www.tiktok.com/@'+account.handle],signal,probe?25000:480000,{},{
      format:'jsonl',onRecord:item=>result.posts.push(...tiktokPlaylist(account,JSON.stringify(item)).posts)
    });
    if(stderrTruncated && !rateLimited)result.errors.push('extractor');
    if(rateLimited || /\berror\b/i.test(stderr))result.errors.push(rateLimited?'rate-limit':toolIssue({stderr}));
  }catch(error){
    signal?.throwIfAborted();
    if(!result.posts.length)throw error;
    result.errors.push(toolIssue(error));
  }
  return result;
}

module.exports = {
  resolveCommandPath,resolveExecutable,resolveXRoutes,ensureXGalleryDlCapabilities,runFileStream,runFile, stopChildren, activeChildren, MIN_X_GALLERY_DL_VERSION, sites, own, target, routes, decode, normalize, command,
  parseVersion, versionAtLeast, galleryDlVersion, ensureXGalleryDlVersion, resetGalleryDlVersionCache,
  toolIssue, buildEnumerateArgs, enumerate, mediaURL, tiktokPlaylist, publicFallback, findTikTokAlbum
};
