const {randomUUID}=require('node:crypto');
const {setTimeout:delay}=require('node:timers/promises');
const {sites,own}=require('./sources');
const {sessionSnapshot}=require('./login');

const {origins,prepareRemoteNetwork}=require('./networkPolicy');

function windowSecurityPreferences({packaged,purpose}) {
  if(!['main','verify','login','list'].includes(purpose))throw Error('invalid-window');
  return {devTools:packaged===false,contextIsolation:true,sandbox:true,nodeIntegration:false,
    webSecurity:true,allowRunningInsecureContent:false,webviewTag:false};
}

function guardDevTools(web,packaged) {
  if(!packaged)return;
  web.on('before-input-event',(event,input)=>{
    const key=input.key?.toLowerCase();
    if(key==='f12' || ((input.control && input.shift || input.meta && input.alt) &&
       ['i','j','c'].includes(key)))event.preventDefault();
  });
  web.on('devtools-opened',()=>web.closeDevTools());
}

const cleanups=new Set();

function allowedURL(value,allowedOrigins) {
  try{
    const url=new URL(value);
    return url.protocol==='https:' && !url.username && !url.password && !url.port &&
      allowedOrigins.includes(url.origin);
  }catch{return false;}
}

function hardenRemoteContents(web,{platform,allowedOrigins,allowInitialBlank=false,packaged}) {
  const session=web.session;
  let loadingBlank=false;
  const revokeNetwork=prepareRemoteNetwork(session,{platform,allowBlank:()=>loadingBlank});
  guardDevTools(web,packaged);
  const deny=event=>event.preventDefault();
  const guard=(event,details)=>{
    const url=event.url ?? (typeof details==='string'?details:details?.url);
    if(!allowedURL(url,allowedOrigins))deny(event);
  };
  const events=['will-navigate','will-redirect','will-frame-navigate'];
  for(const event of events)web.on(event,guard);
  web.on('will-attach-webview',deny);
  web.on('will-prevent-unload',deny);
  web.setWindowOpenHandler(()=>({action:'deny'}));
  session.setPermissionRequestHandler((_web,_permission,callback)=>callback(false));
  session.setPermissionCheckHandler(()=>false);
  session.on('will-download',deny);
  // Electron's navigation events do not cover programmatic loadURL calls.
  // Only the first main-process load can request a blank document.
  let initial=allowInitialBlank,disposed;
  async function load(url){
    const blank=initial && url==='about:blank';
    initial=false;
    if(disposed || (!blank && !allowedURL(url,allowedOrigins)))return Promise.reject(Error('invalid-url'));
    loadingBlank=blank;
    try{return await web.loadURL(url);}
    finally{loadingBlank=false;}
  }
  function dispose(){
    if(disposed)return disposed;
    revokeNetwork();
    for(const event of events)web.removeListener(event,guard);
    web.removeListener('will-attach-webview',deny);
    web.removeListener('will-prevent-unload',deny);
    session.removeListener('will-download',deny);
    disposed=Promise.allSettled(['closeAllConnections','clearStorageData','clearCache'].map(
      method=>Promise.resolve().then(()=>session[method]?.())
    ));
    cleanups.add(disposed);
    disposed.then(()=>cleanups.delete(disposed));
    return disposed;
  }
  return {load,dispose};
}

function createRemoteWindow(platform,{parent,visible=false,purpose,title,packaged=require('electron').app?.isPackaged ?? true,BrowserWindow=require('electron').BrowserWindow}={}) {
  if(!Object.hasOwn(origins,platform))throw Error('invalid-account');
  const win=new BrowserWindow({parent,title,show:visible,width:purpose==='verify'?1440:940,height:760,
    webPreferences:{partition:'sns-'+purpose+'-'+randomUUID(),...windowSecurityPreferences({packaged,purpose}),
      backgroundThrottling:visible}});
  try {
    const policy=hardenRemoteContents(win.webContents,{
      packaged,platform,allowedOrigins:origins[platform],allowInitialBlank:purpose==='list'
    });
    win.once('closed',policy.dispose);
    return {win,...policy};
  }catch(error){
    win.destroy();
    throw error;
  }
}

async function installSnapshot(session,platform,jar,signal,validate) {
  if(!jar)return;
  const check=()=>{
    signal.throwIfAborted();
    validate?.();
    const snapshot=sessionSnapshot(platform,jar);
    if(!snapshot.content)throw Object.assign(Error(snapshot.status),{code:snapshot.status});
    return snapshot.content;
  };
  for(const line of check().split('\n')){
    check();
    const [domain,subs,cookiePath,secure,expiry,name,value]=line.replace(/^#HttpOnly_/,'').split('\t');
    const host=domain.replace(/^\./,'');
    if(!name || !/^[\w.-]+$/.test(host) || !own(host,sites[platform].host) ||
       !cookiePath.startsWith('/') || (Number(expiry)>0 && Number(expiry)<=Date.now()/1000))continue;
    await session.cookies.set({url:'https://'+host+cookiePath,...(subs==='TRUE'?{domain}:{}),
      path:cookiePath,name,value,secure:secure==='TRUE',httpOnly:line.startsWith('#HttpOnly_'),
      ...(Number(expiry)?{expirationDate:Number(expiry)}:{})});
  }
  check();
}

// The target profile and the viewer are different identities. Look for the
// signed-in navigation's own profile AND matching account switcher, without
// returning any viewer data to the main process or asking for a browser login.
function xViewerPresent(){
  if(location.origin!=='https://x.com')return false;
  const profile=document.querySelector('header a[data-testid="AppTabBar_Profile_Link"]');
  const switcher=document.querySelector('header [data-testid="SideNav_AccountSwitcher_Button"]');
  const handle=profile?.getAttribute('href')?.match(/^\/(\w{1,15})$/)?.[1];
  const matches=(control,name)=>[...control.querySelectorAll('span, div')].some(
    node=>node.textContent.trim().toLowerCase()==='@'+name.toLowerCase());
  if(profile || switcher)return Boolean(handle && switcher && matches(switcher,handle));
  // The newer sidebar has no header or test IDs. Keep the account control
  // and the profile link in the same signed-in navigation, outside the feed.
  for(const nav of document.querySelectorAll('nav')){
    const sidebar=nav.parentElement?.parentElement;
    if(!sidebar || nav.closest('main,article') || sidebar.querySelector('main,article'))continue;
    const routes=[...nav.querySelectorAll('a[href]')].map(a=>a.getAttribute('href'));
    if(!['/home','/notifications','/i/chat'].every(url=>routes.includes(url)))continue;
    const controls=[...sidebar.querySelectorAll('button[aria-haspopup]')];
    for(const url of routes){
      const name=url?.match(/^\/(\w{1,15})$/)?.[1];
      if(!name || /^(home|explore|notifications|messages|settings|bookmarks|compose|help|jobs|grok|search)$/i.test(name))continue;
      if(controls.some(control=>matches(control,name)))return true;
    }
  }
  return false;
}

async function verifyXViewer(account,jar,signal,{BrowserWindow,validate}={}) {
  const {win,load,dispose}=createRemoteWindow('X',{purpose:'verify',BrowserWindow});
  const timeout=AbortSignal.timeout(15000);
  const stop=AbortSignal.any([signal,timeout]);
  const close=()=>{if(!win.isDestroyed())win.destroy();};
  stop.addEventListener('abort',close,{once:true});
  try {
    stop.throwIfAborted();
    const web=win.webContents;
    await installSnapshot(web.session,'X',jar,stop,validate);
    await load('https://x.com/'+account.handle);
    const code='('+xViewerPresent.toString()+')()';
    for(let i=0;i<20;i++){
      stop.throwIfAborted();
      if(await web.executeJavaScriptInIsolatedWorld(1001,[{code}])===true)return true;
      await delay(250,null,{signal:stop});
    }
    return false;
  }catch{
    stop.throwIfAborted();
    throw Object.assign(Error('network'),{code:'network'});
  }finally{
    stop.removeEventListener('abort',close);
    close();
    await dispose();
  }
}

async function drainRemoteSessions(){
  while(cleanups.size)await Promise.allSettled([...cleanups]);
}
module.exports={windowSecurityPreferences,guardDevTools,createRemoteWindow,hardenRemoteContents,installSnapshot,verifyXViewer,drainRemoteSessions};
