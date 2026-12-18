const fs = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');

const ytFlags = ['--ignore-config','--no-plugin-dirs','--no-remote-components','--no-cache-dir'];
const packagedWindows = process.platform === 'win32' && Boolean(process.versions.electron && require('electron').app?.isPackaged);
const missing = () => Object.assign(Error('missing-tool'), {code:'ENOENT',toolError:true});
const roots = [process.resourcesPath, path.resolve(__dirname,'../../../resources')].filter(Boolean);

function pluginDirectory() {
  return roots.map(root=>path.join(root,'tiktok-plugins')).find(dir=>{
    const file = path.join(dir,'sns','yt_dlp_plugins','extractor','sns_tiktok.py');
    try { return fs.lstatSync(file).isFile() && fs.realpathSync(file)===path.join(fs.realpathSync(dir),'sns','yt_dlp_plugins','extractor','sns_tiktok.py'); }
    catch { return false; }
  });
}

function galleryWheel() {
  const archive = roots.map(root=>path.join(root,'tools','macos','gallery_dl-1.32.21-py3-none-any.whl')).find(fs.existsSync);
  if (!archive || archive.includes(path.delimiter) || !fs.lstatSync(archive).isFile() ||
      createHash('sha256').update(fs.readFileSync(archive)).digest('hex') !==
      'f3f3e62bf3863cae6e1635045748c50fc51d52c111ca64b068d618e9334e8811') throw missing();
  return archive;
}

function commandSearchDirs({platform=process.platform,env=process.env,packaged=packagedWindows,
  resourcesPath=process.resourcesPath}={}) {
  const windows=platform==='win32';
  const api=windows ? path.win32 : path.posix;
  const bundled=windows && packaged && resourcesPath ? api.join(resourcesPath,'tools','windows') : null;
  let dirs;
  if(windows && packaged) dirs=[bundled];
  else if(platform==='darwin') {
    dirs=['/opt/homebrew/bin','/usr/local/bin','/usr/bin','/bin'];
    const root='/Library/Frameworks/Python.framework/Versions';
    try{
      for(const version of fs.readdirSync(root).sort().reverse()){
        if(/^\d+\.\d+$/.test(version))dirs.push(path.join(root,version,'bin'));
      }
    }catch{}
  }else dirs=String(env.PATH || env.Path || '').split(api.delimiter);
  return {bundled,dirs:[...new Set(dirs.filter(dir=>dir && api.isAbsolute(dir) &&
    (!windows || /^(?:[A-Za-z]:[\\/]|\\\\[^\\]+\\[^\\]+)/.test(dir))))]};
}

function buildToolEnvironment(tool,{env=process.env,platform=process.platform,dirs,environment}={}) {
  const windows=platform==='win32';
  const api=windows ? path.win32 : path.posix;
  dirs ||= commandSearchDirs({platform,env}).dirs;
  const result={PATH:dirs.filter(dir=>api.isAbsolute(dir) && !dir.includes(api.delimiter)).join(api.delimiter),
    PYTHONDONTWRITEBYTECODE:'1',PYTHONNOUSERSITE:'1',PYTHONSAFEPATH:'1',PYTHONUTF8:'1'};
  for(const key of ['LANG','LC_ALL','LC_CTYPE','TZ'])if(env[key])result[key]=env[key];
  for(const key of ['TMPDIR','TEMP','TMP',...(windows?['SystemRoot','WINDIR']:[])]) {
    if(env[key] && api.isAbsolute(env[key]))result[key]=env[key];
  }
  if(windows)result.NoDefaultCurrentDirectoryInExePath='1';
  if(platform==='darwin' && api.basename(tool)==='gallery-dl' && environment?.useGalleryWheel===true){
    result.PYTHONPATH=galleryWheel();
  }
  return result;
}

function executableFile(file, {platform=process.platform,bundled}={}) {
  try {
    const real=fs.realpathSync(file);
    const stat=fs.statSync(real);
    if(!stat.isFile() || !stat.size)return null;
    if(bundled && (fs.lstatSync(file).isSymbolicLink() || path.dirname(real)!==fs.realpathSync(bundled) ||
       fs.lstatSync(bundled).isSymbolicLink()))return null;
    if(platform!=='win32')fs.accessSync(real,fs.constants.X_OK);
    return {path:file,stamp:[file,real,stat.dev,stat.ino,stat.ctimeMs,stat.mtimeMs,stat.size].join('\0')};
  } catch { return null; }
}

function resolveExecutable(name, options={}) {
  const {platform=process.platform,packaged=packagedWindows}=options;
  const {dirs,bundled}=commandSearchDirs(options);
  const api=platform==='win32'?path.win32:path.posix;
  if(api.isAbsolute(name)) {
    if(platform==='win32' && packaged && (!bundled || api.dirname(name)!==bundled))return null;
    return executableFile(name,{platform,bundled});
  }
  if(!/^[\w-]+(?:\.exe)?$/i.test(name))return null;
  const filename=platform==='win32' && !/\.exe$/i.test(name)?name+'.exe':name;
  for(const dir of dirs) {
    const found=executableFile(api.join(dir,filename),{platform,bundled});
    if(found)return found;
  }
  return null;
}

function resolveCommandPath(name,{platform=process.platform,bundled,pathApi=path,
  packaged=packagedWindows,resolveExecutable:lookup=resolveExecutable}={}) {
  if(platform==='win32' && packaged){
    const base=pathApi.basename(name).toLowerCase().replace(/\.exe$/,'');
    if(!bundled || !/^(?:yt-dlp|gallery-dl|ffmpeg|ffprobe|deno)$/.test(base))throw missing();
    const file=pathApi.join(bundled,base+'.exe');
    if(name!==file && name!==base && name!==base+'.exe')throw missing();
    const resolved=lookup(file);
    if(!resolved || resolved.path!==file)throw missing();
    return file;
  }
  if(pathApi.isAbsolute(name))return name;
  if(/[\\/]/.test(name))throw Error('invalid-tool-path');
  const resolved=lookup(name);
  if(resolved)return resolved.path;
  if(platform==='win32' && bundled)return pathApi.join(bundled,/\.exe$/i.test(name)?name:name+'.exe');
  throw missing();
}

// The digest table is generated inside the ASAR source tree only after the
// Windows preparation checks pass. No table or no matching entry means no run.
const verified = new Map();
async function verifyBundled(file,bundled,hashes) {
  const entry=executableFile(file,{bundled});
  const expected=hashes?.[path.basename(file)];
  if(!entry || !/^[a-f0-9]{64}$/.test(expected || ''))throw missing();
  if(verified.get(entry.stamp)===expected)return;
  if(await require('./galleryRoutes').sha256(file)!==expected ||
    executableFile(file,{bundled})?.stamp!==entry.stamp)throw missing();
  verified.set(entry.stamp,expected);
}

async function prepareCommand(name,args,environment) {
  const {dirs,bundled}=commandSearchDirs();
  const exe=resolveCommandPath(name,{bundled});
  if(!executableFile(exe,{bundled}))throw missing();
  const tool=path.basename(exe).replace(/\.exe$/i,'');
  if(tool==='yt-dlp'){
    const plugins=args.indexOf('--plugin-dirs');
    if(!ytFlags.every(flag=>args.includes(flag)) ||
      args.some(arg=>/^--(?:exec|external-downloader|downloader|config-locations|remote-components|plugin-dirs=)/.test(arg)) ||
      (plugins!==-1 && (plugins!==args.lastIndexOf('--plugin-dirs') || !args[plugins+1] ||
        args[plugins+1]!==pluginDirectory() || args[args.indexOf('--use-extractors')+1]!=='sns:tiktok')))throw Error('invalid-tool');
  }
  if(packagedWindows) {
    let hashes;
    try { hashes=require('./windows-tool-hashes.json'); } catch { throw missing(); }
    await verifyBundled(exe,bundled,hashes);
    if(tool==='yt-dlp') {
      for(const helper of ['ffmpeg.exe','ffprobe.exe','deno.exe'])await verifyBundled(path.join(bundled,helper),bundled,hashes);
      args=['--ffmpeg-location',bundled,'--js-runtimes','deno:'+path.join(bundled,'deno.exe'),...args];
    }
  }
  return {exe,args,env:buildToolEnvironment(exe,{dirs,environment})};
}

function canonicalPostURL(post,value,credentials) {
  const invalid=()=>Object.assign(Error('invalid-post-link'),{code:'unverified'});
  let link;
  try { link=require('./postLink').postLink(value); } catch { throw invalid(); }
  if(!post || post.platform!==link.platform || (credentials && credentials.platform!==link.platform))throw invalid();
  if(link.platform==='IG' && link.kind!=='story'){
    if(post.kind==='story' || require('./instagramWeb').shortcodeId(link.id)!==String(post.id))throw invalid();
  }else if(link.id!==String(post.id) || link.account.handle.toLowerCase()!==post.account?.toLowerCase() ||
    (link.kind==='story' && post.kind!=='story'))throw invalid();
  if(post.url){
    let original;
    try{original=require('./postLink').postLink(post.url);}catch{throw invalid();}
    if(original.platform!==link.platform || original.id!==link.id || original.kind!==link.kind)throw invalid();
    // IG's listing can use /p/ for a Reel. Either path identifies the same shortcode.
    if(link.platform==='IG' && link.kind!=='story')return original.url;
    if(original.url.toLowerCase()!==link.url.toLowerCase())throw invalid();
  }
  return link.url;
}

function listingURL(account,scope,value) {
  const {target,routes}=require('./sources');
  const {platform,handle}=target(account.platform,account.handle);
  if(handle!==account.handle)throw Error('invalid-account');
  if(routes(account).some(([s,url])=>s===scope && value===url))return value;
  if(scope==='posts' && platform==='X'){
    if(['tweets','posts','with_replies'].some(route=>value==='https://x.com/'+handle+'/'+route))return value;
    const query=new URL(value).searchParams.get('q');
    const dates=/^from:\w+ since:(\d{4}-\d\d-\d\d) until:(\d{4}-\d\d-\d\d)$/.exec(query);
    if(dates && dates[1]<dates[2] && value===require('./xHistory').dateSearchUrl(handle,dates[1],dates[2]))return value;
  }
  const link=require('./postLink').postLink(value);
  if(scope!=='posts' || link.platform!==platform || link.account?.handle.toLowerCase()!==handle.toLowerCase())throw Error('invalid-account');
  return link.url;
}

module.exports={ytFlags,commandSearchDirs,buildToolEnvironment,resolveExecutable,resolveCommandPath,
  prepareCommand,verifyBundled,pluginDirectory,canonicalPostURL,listingURL};
