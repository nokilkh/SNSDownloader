const {app,BrowserWindow,ipcMain,dialog,protocol,safeStorage,shell,Menu,clipboard}=require('electron');
if(!app.requestSingleInstanceLock()){
  app.quit();
  return;
}
const Store=require('electron-store');
const fs=require('node:fs/promises');
const path=require('node:path');
const {createWorkBudget}=require('./workBudget');
const {createOperationCoordinator,createResultWriter}=require('./operations');
const {safeErrorCode,safeDiagnostic}=require('./diagnostics');
const {createAuthTemp}=require('./authTemp');
const {createCredentialProvider,validateAndReplaceLogin,commitCredential,writeOperationState}=require('./credentials');
const {windowSecurityPreferences,guardDevTools,createRemoteWindow,verifyXViewer,drainRemoteSessions}=require('./remoteWindow');
const {invalidateRetryCache,buildRetryPlan,retrySnapshot,retryState}=require('./retry');
const {openVerifiedFile,readBoundedFile,assertUnchanged,hashHandle,mediaResponse}=require('./safeFile');
const {exportArchive,saveMediaCopy}=require('./exportArchive');
const {createHash}=require('node:crypto');
const {sites,own,target,routes,resolveXRoutes,ensureXGalleryDlCapabilities,enumerate,stopChildren,toolIssue,publicFallback,findTikTokAlbum}=require('./sources');
const {MAX_COOKIE_FILE_BYTES,importCookieSnapshot,pastedXSnapshot,loginSnapshot,sessionSnapshot,combineAccessEvidence,shouldTrySavedLogin,checkAccountAccess}=require('./login');
const {mergePost,postSignature:serializePost}=require('./contentMerge');
const postSignature=post=>createHash('sha256').update(serializePost(post)).digest('hex');
const {archive,scan,transfer,verified,inspectSavedRecord,fileName,validateArchiveTarget,trashPostFolders}=require('./archive');
const {mapLimit,createSemaphore,archivePages,replacePostStats}=require('./concurrency');
const {sourceURL}=require('./recordSchema');
const {postLink,readLinkedPost}=require('./postLink');
const {scanHistory,dateSearchUrl,runXWithCooldown,getCooldownMs}=require('./xHistory');
const {journalKey,rootDigest,resolveCoverageIntent,planCoverageInvalidation,recoverCoverageInvalidations,calendarDay,dayMs,rangeContains,subtractRange,dayInAccount,subtractPendingDays,readCoverage,listingCoverage,qualityOnly}=require('./coverage');
const {createCounts:rollup,finalizeAccountResult,isCoverageComplete,assessTimelineBoundary}=require('./backupResult');
const {instagramWebPosts,instagramWebScope}=require('./instagramWeb');

protocol.registerSchemesAsPrivileged([{scheme:'sns-media',privileges:{standard:true,secure:true,stream:true}}]);
const store=new Store({name:'sns-settings'});
const loginWindows=new Map();
const loginStates=new Map();
const loginProbes=new Map(),loginGeneration=new Map(),loginAccess=new Map();
const credentialEpoch=new Map();
const {createLibraryIndex,deleteBatches}=require('./library');
let libraryIndex;
let mediaPaths=new Map();
let exportPaths=new Map();
let coveragePending=store.get(journalKey);
let interrupted=store.get('operationV1')?.version===1,markerActive=false;
const operations=createOperationCoordinator({
  onBegin(kind){
    writeOperationState(store,{operationV1:{version:1,kind}});
    markerActive=true;
    interrupted=false;
  },
  hasPending:()=>markerActive || Boolean(coveragePending)
});
const {beginOperation,isCurrentOperation,requestStop,getOperationState,assertIdle:busy}=operations;
const retryCache=new Map(),background=new Set();
let indexController=new AbortController();
let librarySequence=0,rootGen=0,indexSequence=0;
function track(task){
  background.add(task);
  const done=()=>background.delete(task);
  task.then(done,done);
  return task;
}
function finish(run){
  if(!isCurrentOperation(run.id))return;
  if(job===run)job=null;
  // Release worker completion even when the final write must be retried.
  operations.finishOperation(run.id);
  // If a batch did not return, retry-save must first inspect the interrupted intent.
  if(!coveragePending?.prepared){
    try{saveOutstanding();}catch{/* The active marker blocks new work until retry-save. */}
  }
  emit();
}
let window, job;
const stableKey=(kind,value)=>createHash('sha256').update(kind+':'+value).digest('hex').slice(0,32);
const accounts=()=>store.get('accounts',[]);
const {isLanguage,labels,createTranslator}=require("../../renderer/sns/uiText");
let lastLanguage='zh-Hant';
function langCode(){
  try{
    const value=store.get('lang','zh-Hant');
    lastLanguage=isLanguage(value)?value:'zh-Hant';
  }catch{/* Keep the exit and retry prompts readable during a storage failure. */}
  return lastLanguage;
}
const pick=table=>table[langCode()]||table['zh-Hant'];
const rootPath=()=>store.get('root',path.join(app.getPath('downloads'),'SNSDownloader'));
const libraryPath=()=>store.get('library',rootPath());
const emit=()=>{
  if(window && !window.isDestroyed()) window.webContents.send('sns:change');
};
const credentialKey=platform=>'credentials.'+platform;
const accountKey=post=>[post.platform,post.accountId,post.id].join(':');
const storageCodes=new Set(['ENOSPC','EACCES','EROFS','ENODEV','EIO','ENOTDIR','ESTALE','ENOENT']);

const OP_CACHE_TTL_MS=24*60*60*1000;
const {setResult,flushResults}=createResultWriter(operations,{
  accounts,write:rows=>writeOperationState(store,{accounts:rows}),emit
});
let recoveryTask;
function saveOutstanding(){
  if(operations.current)throw Error('busy');
  flushResults();
  if(coveragePending?.prepared){
    return recoveryTask??=resolveCoverageIntent(coveragePending,libraryPath(),rootPath()).then(result=>{
      coveragePending=result;
      writeOperationState(store,{[journalKey]:result});
      saveOutstanding();
    }).catch(()=>{throw Error('storage');}).finally(()=>{recoveryTask=null;emit();});
  }
  if(coveragePending)commitInvalidations();
  if(markerActive){
    writeOperationState(store,{operationV1:null});
    markerActive=false;
  }
}

function commitInvalidations(){
  try{
    // Leave the durable intent in place until every related write has succeeded.
    recoverCoverageInvalidations(store,{journal:coveragePending,
      save:(key,value)=>key===journalKey?writeOperationState(store,{[key]:value}):store.set(key,value)});
    coveragePending=null;
  }catch{throw Error('storage');}
}

async function deletionCoverage(root){
  const real=await fs.realpath(root);
  const {dev,ino,birthtimeMs}=await fs.stat(real);
  const activeRoot=await fs.realpath(rootPath()).catch(()=>null)===real;
  const context={root:{real,dev,ino,birthtimeMs},activeRoot,accounts:accounts()};
  return {
    beforeBatch(targets){
      const changes=planCoverageInvalidation(targets,context);
      if(changes.length!==targets.filter(t=>t.platform==='X').length)throw Error('archive-changed');
      if(!changes.length)return;
      const intent={version:1,prepared:rootDigest(context.root),changes};
      writeOperationState(store,{[journalKey]:intent});
      coveragePending=intent;
      return intent;
    },
    afterBatch(intent,{deleted,missing}){
      const removed=new Set([...deleted,...missing]);
      if(removed.size)libraryIndex?.remove(removed);
      if(!intent)return;
      const changes=intent.changes.filter(item=>removed.has(item.exportId)).map(({location,...rest})=>rest);
      coveragePending={version:1,changes};
      invalidateRetryCache(retryCache,context.accounts,changes);
      writeOperationState(store,{[journalKey]:coveragePending});
      commitInvalidations();
    }
  };
}

function createIgOpCache() {
  return {
    get(name) {
      const entry=store.get('igOpCache',{})[name];
      if(!entry?.docId || !Number.isFinite(entry.savedAt) || Date.now()-entry.savedAt>OP_CACHE_TTL_MS)return null;
      return {docId:entry.docId,params:entry.params};
    },
    set(name,value) {
      if(!value?.docId)return;
      const cache={...store.get('igOpCache',{}),[name]:{docId:value.docId,params:value.params,savedAt:Date.now()}};
      store.set('igOpCache',cache);
    },
    clear(name) {
      const cache={...store.get('igOpCache',{})};
      if(Object.hasOwn(cache,name)){delete cache[name];store.set('igOpCache',cache);}
    }
  };
}

async function configuredRoot() {
  const requested=rootPath();
  if(!store.has('root')) await fs.mkdir(requested,{recursive:true});
  const real=await fs.realpath(requested);
  const stat=await fs.stat(real);
  await fs.access(real,require('node:fs').constants.W_OK);
  return {real,dev:stat.dev,ino:stat.ino};
}

async function ensureRoot(root) {
  const stat=await fs.stat(root.real);
  if(stat.dev!==root.dev || stat.ino!==root.ino) throw new Error('storage');
  const space=await fs.statfs(root.real);
  if(space.bavail<=0) throw new Error('storage');
}

const tempRoot=path.join(app.getPath('temp'),'sns-downloader-'+stableKey('temp',app.getPath('userData')));
const authTemp=createAuthTemp(process.platform==='win32'?tempRoot+'-v2':tempRoot,{legacyNamespace:tempRoot});
function providerFor(platform,content,signal,run){
  if(!content)return null;
  const epoch=credentialEpoch.get(platform);
  const probeGeneration=loginGeneration.get(platform);
  return createCredentialProvider(()=>content,{platform,signal,registry:authTemp,
    validateSession:(site,value,now)=>{
      const session=sessionSnapshot(site,value,now);
      if(session.status==='expired'){
        loginAccess.delete(site);
        loginStates.set(site,'expired');
      }
      return session;
    },
    isCurrent:()=>!operations.quitting && credentialEpoch.get(platform)===epoch &&
      (run?isCurrentOperation(run.id):loginGeneration.get(platform)===probeGeneration)});
}

function secret(platform) {
  const blob=store.get(credentialKey(platform));
  if(!blob)return {status:'anonymous'};
  if(safeStorage.isEncryptionAvailable() && safeStorage.getSelectedStorageBackend?.()!=='basic_text'){
    try{
      const session=sessionSnapshot(platform,safeStorage.decryptString(Buffer.from(blob,'base64')));
      if(session.content)return session;
      loginStates.set(platform,session.status);
      loginAccess.delete(platform);
      return session;
    }catch{}
  }
  loginStates.set(platform,'capture-failed');
  loginAccess.delete(platform);
  return {status:'capture-failed'};
}

function encryptLogin(content) {
  if(!safeStorage.isEncryptionAvailable() || safeStorage.getSelectedStorageBackend?.()==='basic_text') {
    throw new Error('no-encryption');
  }
  return safeStorage.encryptString(content).toString('base64');
}

function loginStatus(platform) {
  return loginStates.get(platform) || (store.has(credentialKey(platform))?'saved':'anonymous');
}

function setLoginStatus(platform,status) {
  loginStates.set(platform,status);
  emit();
}

// Only a committed replacement or clear invalidates credentials held by a run.
function revokeCredentials(platform){
  credentialEpoch.set(platform,(credentialEpoch.get(platform)||0)+1);
  if(platform==='IG' && job?.igSession){
    job.igSession.current?.cookies.clear();
    delete job.igSession.current;
    delete job.igSession.jar;
    delete job.igSession;
  }
}

function invalidateProbe(platform){
  loginProbes.get(platform)?.abort();
  loginProbes.delete(platform);
  loginAccess.delete(platform);
  if(['checking','waiting'].includes(loginStates.get(platform)))loginStates.delete(platform);
  const generation=(loginGeneration.get(platform)||0)+1;
  loginGeneration.set(platform,generation);
  return generation;
}

async function checkPublicAccess(account,signal){
  return checkAccountAccess(account,
    ()=>require('./tiktokWeb').creatorPosts(account,signal,{probe:true}),
    ()=>publicFallback(account,signal,true),{accessMode:'public'});
}

async function checkAuthenticatedAccess(account,content,signal,evidence){
  const credentials=providerFor(account.platform,content,signal);
  if(account.platform==='X')evidence.capabilities=await ensureXGalleryDlCapabilities(signal);
  return checkAccountAccess(account,async(scope,url)=>{
    const result=await enumerateSignedIn(account,scope,url,credentials,signal,true);
    signal.throwIfAborted();
    if(result.posts.length && !result.errors.length){
      const matches=result.posts.every(post=>post.platform===account.platform &&
        post.account?.toLowerCase()===account.handle.toLowerCase() &&
        (!account.accountId || post.accountId===account.accountId));
      evidence.downloadAccessVerified=matches;
      if(matches)evidence.authenticatedEvidence=account.platform==='X'
        ? await verifyXViewer(account,credentials.validate(),signal,{validate:credentials.validate}) : result.authenticatedEvidence===true;
    }
    return result;
  },null,evidence);
}

async function probeAccess(platform,content,signal,savedStatus) {
  signal.throwIfAborted();
  const account=accounts().find(row=>row.platform===platform);
  if(!account)return combineAccessEvidence(null,'no-target');
  const publicStatus=platform==='TikTok'?await checkPublicAccess(account,signal):null;
  signal.throwIfAborted();
  if(['rate-limit','network','missing-tool','outdated-tool','aborted'].includes(publicStatus))
    return combineAccessEvidence(publicStatus,'unverified');
  const session=sessionSnapshot(platform,content);
  if(!session.content)return combineAccessEvidence(publicStatus,content?session.status:savedStatus || session.status);
  const evidence={accessMode:'authenticated',sessionValid:true,authenticatedEvidence:false,downloadAccessVerified:false};
  const status=await checkAuthenticatedAccess(account,session.content,signal,evidence);
  signal.throwIfAborted();
  if(!sessionSnapshot(platform,session.content).content)return combineAccessEvidence(publicStatus,'expired');
  if(!accounts().some(row=>row.key===account.key && row.handle===account.handle &&
      row.accountId===account.accountId))return combineAccessEvidence(publicStatus,'no-target');
  return combineAccessEvidence(publicStatus,status,evidence);
}

async function enumerateSignedIn(account,scope,url,credentials,signal,probe=false,onScan,sessionBox,knownPosts,extra={}) {
  const {validate}=credentials;
  const content=validate();
  const list=()=>credentials.withReadOnlyFile(file=>enumerate(account,scope,url,file,signal,probe,undefined,extra.budget));
  if(account.platform==='TikTok' && scope==='posts'){
    const result=await require('./tiktokWeb').webPosts(account,content,signal,{probe,validate,budget:extra.budget,
      credentials:probe?credentials:undefined});
    if(result.posts.length || result.errors.length!==1 || !result.errors.includes('tiktok-empty-body'))return result;
    try{
      const other=await list();
      return {...other,errors:[...new Set([...result.errors,...other.errors])]};
    }catch(error){
      signal.throwIfAborted();
      return {...result,errors:[...result.errors,toolIssue(error)]};
    }
  }
  if(account.platform==='IG' && scope!=='posts')return instagramWebScope(account,content,signal,{
    scope,probe,onScan,onPage:extra.onPage,budget:extra.budget,sessionBox,validate,opCache:extra.opCache,knownPosts,
    timelineDates:extra.timelineDates,userAgent:app.userAgentFallback
  });
  if(account.platform!=='IG')return list();
  const web=await instagramWebPosts(account,content,signal,{
    probe,onScan,onPage:extra.onPage,budget:extra.budget,sessionBox,validate,opCache:extra.opCache,
    timelineDates:extra.timelineDates,userAgent:app.userAgentFallback
  });
  if((account.since && !probe) || extra.budget?.limited || web.posts.length || web.errors.includes('rate-limit') ||
    !web.errors.some(issue=>issue.startsWith('ig-web-')))return web;
  try{
    const fallback=await list();
    if(fallback.posts.length)return {...fallback,errors:[...new Set([...web.errors,...fallback.errors])]};
    return {posts:[],errors:[...new Set([...web.errors,...fallback.errors])]};
  }catch(error){
    signal.throwIfAborted();
    return {posts:[],errors:[...new Set([...web.errors,toolIssue(error)])]};
  }
}

function candidateStatus(result,previous){
  const status=result.status;
  if(['public-access','no-target','no-encryption','credential-save-failed','expired','rate-limit','network',
    'timeout','missing-tool','outdated-tool','videos-access','videos-empty-body'].includes(status))return status;
  return previous?'candidate-rejected':'candidate-unverified';
}

function runLoginCheck(platform,content,{candidate=false,readSnapshot,savedStatus}={}){
  if(operations.quitting)throw Error('busy');
  const generation=invalidateProbe(platform);
  const controller=new AbortController();
  loginProbes.set(platform,controller);
  const {signal}=controller;
  const current=()=>!operations.quitting && !signal.aborted && loginGeneration.get(platform)===generation;
  const readExisting=()=>store.get(credentialKey(platform));
  const previous=readExisting();
  setLoginStatus(platform,'checking');
  return track((async()=>{
    let access;
    const verifyAccess=async(...args)=>{
      access=await probeAccess(...args,savedStatus);
      if(current() && readSnapshot && access.status==='authenticated-access' && await readSnapshot()!==content)
        access=combineAccessEvidence(null,'unverified');
      return access;
    };
    try{
      const result=candidate ? await validateAndReplaceLogin(platform,content,{
        signal,verifyAccess,readExisting,generation:current,encrypt:encryptLogin,
        commit:(blob,expected)=>{
          commitCredential(store,platform,blob,expected);
          revokeCredentials(platform);
        }
      }) : await verifyAccess(platform,content,signal);
      if(!current())return {accepted:false,status:'aborted'};
      if(!result.accepted && readExisting()!==previous){
        loginStates.delete(platform);
        emit();
        return {accepted:false,status:'aborted'};
      }
      const status=candidate && !result.accepted?candidateStatus(result,previous):result.status;
      if(access)loginAccess.set(platform,{publicAccess:access.publicAccess,authenticatedAccess:access.authenticatedAccess});
      setLoginStatus(platform,status);
      return {status,accepted:result.accepted===true};
    }catch{
      if(current())setLoginStatus(platform,'unverified');
      return {accepted:false,status:current()?'unverified':'aborted'};
    }finally{
      if(loginProbes.get(platform)===controller)loginProbes.delete(platform);
    }
  })());
}

async function readCookieFile(file) {
  const {handle,snapshot}=await openVerifiedFile(file,{io:fs,maxBytes:MAX_COOKIE_FILE_BYTES});
  try{
    const data=await readBoundedFile(handle,{snapshot,maxBytes:MAX_COOKIE_FILE_BYTES});
    return data.toString('utf8');
  }finally{await handle.close();}
}

async function importInstagramLogin() {
  const platform='IG';
  if(!window || window.isDestroyed())create();
  const parent=window;
  const siteName='Instagram';
  const formats='Netscape TXT';
  const title=pick({
    'zh-Hant':`匯入 ${siteName} Cookie`,
    en:`Import ${siteName} Cookie`,
    ja:`${siteName} の Cookie を読み込む`
  });
  let generation;
  try {
    busy();
    generation=invalidateProbe(platform);
    emit();
    const {canceled,filePaths}=await dialog.showOpenDialog(parent,{
      title,properties:['openFile'],filters:[
        {name:formats,extensions:['txt']},
        {name:pick({'zh-Hant':'所有檔案',en:'All Files',ja:'すべてのファイル'}),extensions:['*']}
      ]
    });
    if(canceled || !filePaths[0] || parent.isDestroyed() || operations.quitting || generation!==loginGeneration.get(platform))return;
    const source=await readCookieFile(filePaths[0]).catch(()=>{throw new Error('invalid-cookie-file');});
    if(parent.isDestroyed() || operations.quitting || generation!==loginGeneration.get(platform))return;
    const content=importCookieSnapshot(source,platform);
    busy();
    const check=runLoginCheck(platform,content,{candidate:true});
    generation=loginGeneration.get(platform);
    const result=await check;
    if(result.accepted)loginWindows.get(platform)?.win.destroy();
    else if(result.status!=='aborted')throw Error(result.status);
  } catch(error) {
    if(parent.isDestroyed() || operations.quitting || (generation && generation!==loginGeneration.get(platform)))return;
    const messages={
      'no-target':pick({
        'zh-Hant':'請先新增此平台的備份帳戶，再驗證登入資料。',
        en:'Add a backup account for this platform before verifying sign-in.',
        ja:'このサービスのバックアップ対象を追加してからログイン情報を確認してください。'
      }),
      'credential-save-failed':pick({
        'zh-Hant':'未能儲存新的登入資料，原有登入資料已保留。',
        en:'New login data could not be saved. Existing login data was kept.',
        ja:'新しいログイン情報を保存できなかったため、既存のログイン情報を保持しました。'
      }),
      'busy':pick({
        'zh-Hant':'請等待目前的備份完成後，再匯入登入資料。',
        en:'Wait for the current backup to finish before importing login data.',
        ja:'バックアップの終了後にもう一度お試しください。'
      }),
      'no-encryption':pick({
        'zh-Hant':'系統加密暫時不可用。',
        en:'System encryption is currently unavailable.',
        ja:'システムの暗号化を利用できません。'
      }),
      'missing-session':pick({
        'zh-Hant':`檔案缺少有效的 ${siteName} 登入資料。請在瀏覽器重新登入，再匯出檔案。`,
        en:`The file does not contain valid ${siteName} login data. Sign in again in your browser and export the file.`,
        ja:`${siteName} にログインし直し、有効な Cookie ファイルを選んでください。`
      }),
      'invalid-cookie-file':pick({
        'zh-Hant':`請選擇可讀取、1 MB 或以下的 ${formats} 檔案。`,
        en:`Choose a readable ${formats} file that is 1 MB or smaller.`,
        ja:`読み取れる 1 MB 以下の ${formats} ファイルを選んでください。`
      })
    };
    const message=(Object.hasOwn(messages,error.message) && messages[error.message]) ||
      (store.has(credentialKey(platform))?pick({
        'zh-Hant':'未能確認新的登入資料，原有登入資料已保留。',
        en:'The new sign-in could not be verified. Existing login data was kept.',
        ja:'新しいログイン情報を確認できなかったため、既存のログイン情報を保持しました。'
      }):pick({
        'zh-Hant':'未能確認登入資料，請稍後再試。',
        en:'Sign-in could not be verified. Try again later.',
        ja:'ログイン情報を確認できませんでした。時間をおいて再試行してください。'
      }));
    await dialog.showMessageBox(parent,{type:'warning',title,message});
  }
}

function setupMenu() {
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(process.platform==='darwin'?[{role:'appMenu'}]:[]),
    {label:pick({'zh-Hant':'檔案',en:'File',ja:'ファイル'}),submenu:[
      {label:pick({'zh-Hant':'匯入登入資料',en:'Import Login',ja:'ログイン情報を読み込む'}),submenu:[
        {label:'Instagram Cookie…',click:importInstagramLogin}
      ]},
      {label:pick({'zh-Hant':'備份已複製的貼文連結…',en:'Back Up Copied Post Link…',ja:'コピーした投稿リンクをバックアップ…'}),click:backupCopiedPost},
      {type:'separator'},
      {role:process.platform==='darwin'?'close':'quit'}
    ]},
    {role:'editMenu'},app.isPackaged ? {
      label:pick({'zh-Hant':'顯示方式',en:'View',ja:'表示'}),
      submenu:['resetZoom','zoomIn','zoomOut','togglefullscreen'].map(role=>({role}))
    } : {role:'viewMenu'},{role:'windowMenu'}
  ]));
}

async function openLogin(platform) {
  if(!Object.hasOwn(sites,platform)) throw new Error('invalid-account');
  if(platform==='X')throw new Error('manual-login');
  if(operations.quitting)throw Error("busy");
  const existing=loginWindows.get(platform);
  if(existing && !existing.win.isDestroyed()){
    existing.win.focus();
    return existing.recheck();
  }
  const site=sites[platform];
  const {win:login,load}=createRemoteWindow(platform,{parent:window,visible:true,purpose:'login',
    title:pick({'zh-Hant':platform+' 登入',en:platform+' Sign In',ja:platform+' ログイン'})});
  const web=login.webContents;
  const cookies=web.session.cookies;
  let generation=invalidateProbe(platform),timer,closed=false;
  const current=()=>!closed && !operations.quitting && generation===loginGeneration.get(platform);
  const readSnapshot=async()=>loginSnapshot(await cookies.get({domain:site.host}),platform);
  async function check(epoch){
    if(!current() || epoch!==generation)return;
    try{
      const snapshot=await readSnapshot();
      if(!current() || epoch!==generation || !snapshot)return;
      const task=runLoginCheck(platform,snapshot,{candidate:true,readSnapshot});
      generation=loginGeneration.get(platform);
      const result=await task;
      if(current() && result.accepted)login.destroy();
      return result;
    }catch{
      if(current() && epoch===generation)setLoginStatus(platform,'capture-failed');
    }
  }
  const recheck=()=>{
    clearTimeout(timer);
    generation=invalidateProbe(platform);
    setLoginStatus(platform,'waiting');
    return track(check(generation));
  };
  loginWindows.set(platform,{win:login,recheck});
  const queueCheck=()=>{
    if(!current() || loginStatus(platform)==='checking')return;
    clearTimeout(timer);
    const epoch=generation;
    timer=setTimeout(()=>track(check(epoch)),1800);
  };
  const onCookieChanged=(_event,cookie)=>{
    if(closed || operations.quitting || !own(cookie.domain.replace(/^\./,''),site.host))return;
    if(!current() && loginProbes.has(platform))return;
    // Cancel immediately. Waiting for the debounce would let an obsolete
    // snapshot commit while the new login was still being assembled.
    generation=invalidateProbe(platform);
    setLoginStatus(platform,'waiting');
    queueCheck();
  };
  cookies.on('changed',onCookieChanged);
  web.on('did-finish-load',queueCheck);
  function cancel(){
    if(closed)return;
    if(current()){
      if(['waiting','checking'].includes(loginStatus(platform)))invalidateProbe(platform);
      else loginGeneration.set(platform,generation+1);
      emit();
    }
    closed=true;
    clearTimeout(timer);
  }
  login.once('close',cancel);
  login.once('closed',()=>{
    clearTimeout(timer);
    cookies.removeListener('changed',onCookieChanged);
    web.removeListener('did-finish-load',queueCheck);
    login.removeListener('close',cancel);
    if(loginWindows.get(platform)?.win===login)loginWindows.delete(platform);
    cancel();
  });
  setLoginStatus(platform,'waiting');
  load(site.login).catch(error=>{
    if(current() && error.code!=='ERR_ABORTED' && loginStatus(platform)==='waiting')setLoginStatus(platform,'page-failed');
  });
}

const archiveMessages={
  'media-invalid':{'zh-Hant':'媒體檔案不完整，請重新下載。',
    en:'The media file is incomplete. Download it again.',ja:'メディアファイルが不完全です。再ダウンロードしてください。'},
  'media-unverified':{'zh-Hant':'未能確認媒體檔案是否完整。',
    en:'Media file integrity could not be verified.',ja:'メディアファイルの完全性を確認できませんでした。'},
  ...Object.fromEntries(['audio-unverified','video-quality-unverified'].map(key=>{
    const ui=require('../../renderer/sns/uiText');
    return [key,Object.fromEntries(['zh-Hant','en','ja'].map(lang=>[lang,ui.createTranslator(lang).tr(ui.labels[key])]))];
  })),
  'quality-upgrade-failed':{'zh-Hant':'未能取得更高畫質，已保留原有檔案。',
    en:'Higher quality could not be retrieved. The existing file was kept.',ja:'より高画質のファイルを取得できなかったため、既存のファイルを保持しました。'},
  'archive-inconsistent':{'zh-Hant':'存檔資料尚未同步，請重新執行更新。',
    en:'Archive files are out of sync. Run the update again.',ja:'保存データが同期されていません。もう一度更新してください。'},
  'archive-conflict':{'zh-Hant':'存檔位置有同名或身份不符的資料夾，已保留原有內容。',
    en:'A conflicting archive folder was found. Existing content was kept.',ja:'保存先に競合するフォルダーがあります。既存の内容は保持されました。'},
  'content-unverified':{'zh-Hant':'部分貼文內容未能核對，已保留原有文字。',
    en:'Some post content could not be verified. Existing text was kept.',ja:'投稿内容の一部を確認できなかったため、既存のテキストを保持しました。'}
};

function remapArchivePaths(before,after) {
  if(!before || before===after)return;
  librarySequence++;
  for(const [key,target] of exportPaths)if(target.folder===before)exportPaths.delete(key);
  // A moved folder needs a new metadata and directory snapshot from the next scan.
  for(const [key,{snapshot}] of mediaPaths)if(snapshot.folder===before)mediaPaths.delete(key);
}

function backupFolder(root,index,post) {
  const sameAccount=[...index.values()].find(p=>p.platform===post.platform && p.accountId===post.accountId);
  if(sameAccount)return path.relative(root.real,sameAccount.folder).split(path.sep)[1];
  const conflict=[...index.values()].some(p=>p.platform===post.platform &&
    path.relative(root.real,p.folder).split(path.sep)[1]?.toLowerCase()===post.account.toLowerCase());
  return conflict?post.account+'__'+post.accountId:post.account;
}

async function backupCopiedPost() {
  if(operations.quitting)return;
  if(!window || window.isDestroyed())create();
  try {busy();await backupPost(clipboard.readText());}
  catch(error){
    const message=error.message==='busy-deleting'?pick({
      'zh-Hant':'請等待刪除操作完成後再試。',en:'Wait for the deletion to finish and try again.',
      ja:'削除が完了してからもう一度お試しください。'
    }):error.message==='busy'
      ? pick({
        'zh-Hant':'請等待目前的備份完成後，再試一次。',
        en:'Wait for the current backup to finish, then try again.',
        ja:'現在のバックアップが終わってからお試しください。'
      })
      : pick({
        'zh-Hant':'請先複製一個 X、Instagram 或 TikTok 的貼文連結。',
        en:'Copy an X, Instagram, or TikTok post link first.',
        ja:'X、Instagram、TikTok の投稿リンクをコピーしてください。'
      });
    if(!window.isDestroyed())await dialog.showMessageBox(window,{type:'warning',
      title:pick({'zh-Hant':'備份貼文連結',en:'Back Up Post Link',ja:'投稿リンクのバックアップ'}),message});
  }
}

async function backupPost(value) {
  busy();
  let link;
  try {
    if(typeof value!=='string' || value.length>2048)throw new Error('invalid-post-link');
    link=postLink(value);
  } catch {throw new Error('invalid-post-link');}
  const parent=window;
  const title=pick({'zh-Hant':'備份貼文連結',en:'Back Up Post Link',ja:'投稿リンクのバックアップ'});
  const showResult=(type,message)=>parent.isDestroyed()?undefined:dialog.showMessageBox(parent,{type,title,message});
  const run=beginOperation('backing-up',{phase:'preparing',paused:false,active:null,single:true});
  indexSequence++;
  const signal=run.controller.signal;
  job=run;emit();
  let notification;
  try {
    const root=await configuredRoot();
    await ensureRoot(root);
    const index=new Map((await scan(root.real,{signal,omitVersions:true,platforms:[link.platform]})).map(post=>[accountKey(post),post]));
    await waitUntilRunning(run);
    run.phase='reading';emit();
    let credentials;
    const source=await readLinkedPost(link,signal,null,{
      accounts:accounts(),userAgent:app.userAgentFallback,
      getLogin:()=>{
        const session=secret(link.platform);
        credentials=providerFor(link.platform,session.content,signal,run);
        return credentials?.validate();
      },
      validate:()=>credentials?.validate(),
      withJar:(_content,fn)=>credentials.withReadOnlyFile(fn)
    });
    const {post}=source;
    if(!post){
      const code=['rate-limit','network','access','forbidden','outdated-tool','missing-tool'].find(v=>source.errors.includes(v)) || 'unverified';
      throw Object.assign(new Error(code),{code});
    }
    signal.throwIfAborted();
    if(!isCurrentOperation(run.id))return;
    if(source.secUid && link.platform==='TikTok'){
      store.set('accounts',accounts().map(row=>row.key===link.account.key?{...row,secUid:source.secUid}:row));
    }
    await waitUntilRunning(run);
    await ensureRoot(root);
    run.phase='saving';emit();
    const directLimiter=createSemaphore(6);
    const toolLimiter=createSemaphore(2);
    const gate={limited:source.errors.includes('rate-limit')};
    run.activePosts.set(accountKey(post),post);
    const result=await archive(post,{
      root:root.real,rootIdentity:root,toolLimiter,previous:index.get(accountKey(post)),accountFolder:backupFolder(root,index,post),signal,
      transfer:(media,file)=>transfer(media,file,signal,credentials,{post,directLimiter,toolLimiter,gate})
    });
    if(!isCurrentOperation(run.id))return;
    remapArchivePaths(index.get(accountKey(post))?.folder,result.record.folder);
    const downloaded=result.record.media.filter(media=>media.file && media.integrity==='verified').length;
    const errors=new Set([...source.errors,...result.errors]);
    const partial=errors.size || !isCoverageComplete(source.coverage) || result.counts.failed || result.counts.limited;
    const specific=errors.has('quality-upgrade-failed')?'quality-upgrade-failed':
      Object.keys(archiveMessages).find(key=>errors.has(key));
    const warning=errors.has('rate-limit')?pick({
      'zh-Hant':'平台暫時限制請求，請稍後再試。',en:'Requests are temporarily limited. Try again later.',ja:'リクエストが制限されています。時間をおいて再試行してください。'
    }):specific?pick(archiveMessages[specific]):errors.has('network')?pick({
      'zh-Hant':'請檢查網絡連線。',en:'Check your network connection.',ja:'接続を確認してください。'
    }):errors.has('access') || errors.has('forbidden')?pick({
      'zh-Hant':'請核對平台登入狀態。',en:'Check your login status.',ja:'ログイン状態を確認してください。'
    }):pick({
      'zh-Hant':'此篇貼文仍有未能取得或核對的內容。',en:'Some content in this post could not be retrieved or verified.',ja:'この投稿には取得または確認できなかった内容があります。'
    });
    notification=[
      partial?'warning':'info',
      pick({
        'zh-Hant':'已保存 '+downloaded+' 個媒體檔案，跳過 '+result.counts.skipped+' 個。'+(partial?' '+warning:''),
        en:'Saved '+downloaded+' media file'+(downloaded===1?'':'s')+', skipped '+result.counts.skipped+'.'+(partial?' '+warning:''),
        ja:'保存済みのファイル '+downloaded+' 件、スキップ '+result.counts.skipped+' 件。'+(partial?' '+warning:'')
      })
    ];
  }catch(error) {
    if(!signal.aborted){
      const issue=!error.toolError && (storageCodes.has(error.code)||error.message==='storage')?'storage':toolIssue(error);
      const reason=archiveMessages[issue]?pick(archiveMessages[issue]):{
        access:pick({
          'zh-Hant':'平台要求登入，請核對平台登入狀態。',
          en:'Sign-in is required. Check your login status for this platform.',
          ja:'ログイン情報を確認してください。'
        }),
        'rate-limit':pick({
          'zh-Hant':'平台暫時限制讀取，請稍後再試。',
          en:'The platform temporarily limited requests. Try again later.',
          ja:'時間をおいて再試行してください。'
        }),
        network:pick({
          'zh-Hant':'請檢查網絡連線。',
          en:'Check your network connection.',
          ja:'接続を確認してください。'
        }),
        'missing-tool':pick({
          'zh-Hant':'請檢查下載工具。',
          en:'Check your download tools.',
          ja:'ダウンロードツールを確認してください。'
        }),
        'outdated-tool':pick({
          'zh-Hant':'gallery-dl 版本過舊，請更新至 1.32.22 或以上版本後再試。',
          en:'gallery-dl is outdated. Update to version 1.32.22 or newer and try again.',
          ja:'gallery-dl のバージョンが古いため、1.32.22 以降に更新してから再度お試しください。'
        }),
        storage:pick({
          'zh-Hant':'請檢查儲存位置。',
          en:'Check your storage location.',
          ja:'保存先を確認してください。'
        })
      }[issue] || (link.kind==='story'
        ? pick({
          'zh-Hant':'未能取得此篇 Story 的資料，可能已過期或沒有存取權限。',
          en:'Could not retrieve this Story. It may have expired or you may not have access.',
          ja:'このストーリーズを取得できませんでした。期限切れか、アクセス権がない可能性があります。'
        })
        : pick({
          'zh-Hant':'公開頁面未能提供此篇貼文的資料。',
          en:'The public page did not provide data for this post.',
          ja:'公開ページから取得できませんでした。'
        }));
      notification=['warning',pick({
        'zh-Hant':'未能備份此篇貼文。',
        en:'Could not back up this post. ',
        ja:'バックアップできませんでした。'
      })+reason];
    }
  }finally{
    run.activePosts.clear();
    finish(run);
    if(!operations.quitting)refreshRetryIndex();
  }
  if(notification && !operations.quitting)return showResult(...notification);
}

function issueSource(post) {
  return sourceURL(post);
}

async function updateAccount(account,run,root,index) {
  const signal=run.controller.signal;
  const current=()=>isCurrentOperation(run.id) && !run.terminal.has(account.key);
  const reportResult=(result,options)=>setResult(account,result,{...options,runId:run.id});
  const hasDateRange=Boolean(account.since || account.until);
  const since=account.since ? Date.parse(account.since+'T00:00:00+08:00') : -Infinity;
  const end=account.until ? Date.parse(account.until+'T00:00:00+08:00')+86400000 : Infinity;
  function inDateRange(date) {
    if(!hasDateRange)return true;
    const time=Date.parse(date);
    return time>=since && time<end;
  }
  let activePhase='reading', activeTasks=0, waitingTasks=0;
  function syncWorkerPhase() {
    if(!current() || !run.acceptingProgress)return;
    const isPaused=run.paused && (activeTasks===0 ? waitingTasks>0 : waitingTasks>=activeTasks);
    const next=isPaused ? 'paused' : activePhase;
    if(run.phases.get(account.key)!==next){
      run.phases.set(account.key,next);
      run.phase=next;
      emit();
    }
  }
  function setAccountPhase(phase) {
    if(phase!=='paused')activePhase=phase;
    syncWorkerPhase();
  }
  async function waitAccountRunning() {
    if(!run.paused){
      run.controller.signal.throwIfAborted();
      return;
    }
    waitingTasks++;
    syncWorkerPhase();
    try{
      while(run.paused && !run.controller.signal.aborted){
        await new Promise(resolve=>setTimeout(resolve,120));
      }
      run.controller.signal.throwIfAborted();
    }finally{
      waitingTasks--;
      syncWorkerPhase();
    }
  }
  function setAccountCooldown(until) {
    if(!run.cooldowns)run.cooldowns=new Map();
    run.cooldowns.set(account.key,{accountKey:account.key,handle:account.handle,platform:account.platform,until});
    setAccountPhase('cooldown');
  }
  function clearAccountCooldown() {
    run.cooldowns?.delete(account.key);
  }
  function exitAccountCooldown(nextState='pending') {
    clearAccountCooldown();
    if(status.xHistory?.state==='cooldown'){
      const {until:_until,...rest}=status.xHistory;
      status.xHistory=nextState ? {...rest,state:nextState} : rest;
      reportResult(status);
    }
  }
  const previous=account.result || {};
  const counts=rollup(),reasons=new Set(),posts=new Map(),postStats=new Map(),postIssues=new Map();
  let observedSequence=0;
  const savedSignatures=new Map(),verifiedSet=new Set(),folderCache=new Map();
  const scopes={},gate={};
  function observeListing(result){
    // onPage can propagate a media 429 back through the listing adapter.
    if(!gate.limited && result.errors.includes('rate-limit'))gate.listingLimited=gate.limited=true;
    if(result.stderrTruncated)reasons.add('extractor');
    return result;
  }
  const status={attempt:new Date().toISOString(),success:previous.success,phase:'running',
    coverageVersion:1,counts,reasons:[],postIssues:[],unlinkedItems:0};
  reportResult(status);
  let observedAccountId=account.accountId,savedContent=false,retryPlan;
  const saved=[...index.values()].filter(p=>p.platform===account.platform && (!run.retry || observedAccountId) &&
    (observedAccountId?p.accountId===observedAccountId:p.account?.toLowerCase()===account.handle.toLowerCase()));
  const verifiedDays=[],known=new Map(),pending=new Map();
  const today=calendarDay(Date.now());
  const dayInRange=day=>(!run.retry && day==null) || dayInAccount(day,account);
  let coverage;
  function loadCoverage(){
    coverage=readCoverage(store,root,{...account,result:previous},observedAccountId,{verifiedDays:verifiedDays
      .filter(p=>p.accountId===observedAccountId).map(p=>p.day),today});
    pending.clear();
    for(const item of coverage.value.pending)pending.set(item.key,item);
    for(const [key,summary] of known){
      if(index.get(key)?.accountId!==observedAccountId)continue;
      if(summary.pending)pending.set(key,summary.pending);
      else pending.delete(key);
    }
  }
  function persistCoverage(verifiedRange,listingRange){
    if(!current() || !coverage?.key)return;
    const next={...coverage.value,pending:[...pending.values()],updatedAt:new Date().toISOString()};
    if(run.retry){
      const prior=store.get(coverage.key);
      if(prior?.version===1 && prior.accountId===observedAccountId)next.xHistory=prior.xHistory;
    }else next.xHistory={...next.xHistory,complete:subtractPendingDays(next.xHistory.complete,next.pending.filter(p=>!qualityOnly(p)))};
    if(!run.retry){
      next.listingRange=listingRange||null;
      next.scopes={...scopes};
      if(next.reopened){
        next.reopened=next.reopened.filter(day=>day==null?!verifiedRange:
          !next.xHistory.complete.some(([start,end])=>start<=day && day<end));
        if(!next.reopened.length)delete next.reopened;
      }
    }
    if(verifiedRange)next.verifiedRange=verifiedRange;
    try{store.set(coverage.key,next);}
    catch{throw new Error('storage');}
    coverage.value=next;
  }
  function setPostIssue(key,post,failed,limited){
    if(!failed && !limited){postIssues.delete(key);return;}
    const [platform,id,postId]=key.split(':');
    const fallback=platform==='X' && id===observedAccountId && /^\d+$/.test(postId)?
      'https://x.com/'+account.handle+'/status/'+postId:null;
    const item=pending.get(key);
    const savedVideoOnly=!failed && limited>0 && item?.issues.length===1 && item.issues[0]==='video-quality-unverified' &&
      item.mediaIds.length===limited && item.mediaIds.every(mediaId=>post?.media?.some(m=>m.id===mediaId &&
        m.type==='video' && m.file && m.integrity==='verified' && !m.error && !m.upgradeError));
    postIssues.set(key,{url:(post && issueSource(post)) || fallback,failed,limited,...(savedVideoOnly?{savedVideoOnly:true}:{})});
  }
  function applyPending(){
    for(const [key,item] of pending){
      if(!dayInRange(item.day) || postStats.has(key))continue;
      if(account.platform!=='IG' && hasDateRange && item.day==null){
        undated.add(key);
        reasons.add('unknown-date');
        continue;
      }
      const summary=known.get(key);
      const retained=index.get(key);
      savedContent ||= Boolean(retained?.text || retained?.media.some(m=>m.file && m.integrity==='verified'));
      const failed=summary?.failed || 0,limited=summary?.limited || (failed?0:1);
      replacePostStats(key,{...rollup(),failed,limited},postStats,counts);
      setPostIssue(key,index.get(key),failed,limited);
    }
  }
  async function inspectSaved(){
    const folders=new Set([account.handle.toLowerCase(),...saved.map(p=>path.relative(root.real,p.folder).split(path.sep)[1].toLowerCase())]);
    if(observedAccountId)folders.add(account.handle.toLowerCase()+'__'+observedAccountId);
    for(const issue of run.archiveIssues){
      if(issue.platform===account.platform && folders.has(issue.accountFolder.toLowerCase()))reasons.add(issue.code);
    }
    await mapLimit(saved,8,async post=>{
      signal.throwIfAborted();
      if((run.retry || post.date) && !inDateRange(post.date))return;
      const key=accountKey(post);
      const summary=await inspectSavedRecord(post,{root,signal,retry:run.retry,verifiedSet,toolLimiter:run.toolLimiter});
      known.set(key,summary);
      if(!summary.pending && post.date && (post.text || post.media.length))verifiedDays.push({accountId:post.accountId,day:calendarDay(Date.parse(post.date))});
    },{signal});
    loadCoverage();
    if(run.retry)retryPlan=await buildRetryPlan(account,saved,pending.values(),{signal,verify:p=>known.get(accountKey(p))});
  }
  function resolveAccountFolder(post) {
    const id=post.accountId;
    if(!folderCache.has(id))folderCache.set(id,backupFolder(root,index,post));
    return folderCache.get(id);
  }
  const transferOpts={directLimiter:run.directLimiter,toolLimiter:run.toolLimiter,gate};
  const undatedIgPosts=new Set(),undated=new Set();
  function acceptPost(post,batchIssues){
    if(run.retry && !retryPlan.posts.has(accountKey(post)))return false;
    // Anonymous gallery listings can also return posts with no usable date.
    if(account.platform==='IG' && account.since && !inDateRange(post.date)){
      if(!Number.isFinite(Date.parse(post.date))){
        undatedIgPosts.add(accountKey(post));
        status.igUnknownDate=undatedIgPosts.size;
        batchIssues.add('unknown-date');
      }
      return false;
    }
    if(post.platform!==account.platform || !/^\d+$/.test(post.accountId||'') || (observedAccountId && observedAccountId!==post.accountId)){
      batchIssues.add('identity');
      setPostIssue(accountKey(post),post,0,1);
      return false;
    }
    if(!observedAccountId){
      account.accountId=observedAccountId=post.accountId;
      loadCoverage();
    }
    if(!post.date || !Number.isFinite(Date.parse(post.date))){
      batchIssues.add('unknown-date');
      if(account.platform==='IG')setPostIssue(accountKey(post),post,0,1);
      else undated.add(accountKey(post));
      return false;
    }
    return inDateRange(post.date);
  }

  async function archiveEntry(key,post,credentials,batchIssues) {
    activeTasks++;
    try{
      await waitAccountRunning();
      const entry=retryPlan?.posts.get(key);
      if(!current() || (run.retry && !entry))return;
      run.activePosts.set(key,post);
      await ensureRoot(root);
      setAccountPhase('saving');
      const prior=index.get(key);
      const priorAlbum=post.fromPublicPlaylist && prior?.url?.includes('/photo/');
      const suspectAlbum=post.fromPublicPlaylist && prior?.media.some(media=>media.type==='video' && !media.file && media.error);
      const album=!gate.limited && (priorAlbum || suspectAlbum) ? await findTikTokAlbum(post,signal,{gate}) : null;
      if((priorAlbum && !album) || (album && (accountKey(album)!==key || !inDateRange(album.date)))){
        batchIssues.add('unavailable');
        setPostIssue(key,prior,0,1);
        return;
      }
      const candidate=album || post;
      const repair=entry && retrySnapshot(candidate,prior,entry);
      if(entry && !repair)return;
      let result=await archive(repair?.post || candidate,{
        root:root.real,rootIdentity:root,toolLimiter:run.toolLimiter,previous:prior,accountFolder:resolveAccountFolder(post),
        retry:run.retry,signal,allowedMedia:repair?.allowed,refreshContent:entry?.refreshContent,
        verifiedSet,mediaConcurrency:4,
        transfer:async(media,file)=>{
          if(repair && !repair.allowed.has(media.id))throw Error('unavailable');
          return transfer(media,file,signal,album?null:credentials,{...transferOpts,post:repair?.post || candidate});
        }
      });
      if(!run.retry && !gate.limited && post.fromPublicPlaylist && !album && !suspectAlbum && result.counts.failed){
        const detected=await findTikTokAlbum(post,signal,{gate});
        if(detected && accountKey(detected)===key && inDateRange(detected.date)){
          const initial=result;
          result=await archive(detected,{
            root:root.real,rootIdentity:root,toolLimiter:run.toolLimiter,previous:initial.record,signal,verifiedSet,mediaConcurrency:4,
            transfer:(media,file)=>transfer(media,file,signal,null,{...transferOpts,post:detected})
          });
          result.counts.added=initial.counts.added;
          if(initial.errors.includes('extractor'))batchIssues.add('extractor');
        }
      }
      if(!current())return;
      // An admitted album slot now has a stable media ID, including when
      // its first transfer hit a rate limit and must resume after cooldown.
      if(repair)for(const id of repair.allowed)entry.mediaIds.add(id);
      for(const issue of result.errors){
        if(issue==='rate-limit')gate.limited=true;
        batchIssues.add(issue);
      }
      if(result.pending){
        const stable=qualityOnly(result.pending) && result.pending.mediaIds.every(id=>
          result.record.media.some(m=>m.id===id && m.videoEvidence && !m.upgradeError));
        if(stable)savedSignatures.set(key,postSignature(post));
        else savedSignatures.delete(key);
        pending.set(key,result.pending);
      }else{
        pending.delete(key);
        savedSignatures.set(key,postSignature(post));
      }
      remapArchivePaths(prior?.folder,result.record.folder);
      const {versions,...latest}=result.record;
      index.set(key,{...latest,versionCount:versions?.length||0});
      savedContent ||= Boolean(result.record.text || result.record.media.some(media=>media.file));
      const prev=postStats.get(key);
      const next={...result.counts,
        added:Math.max(prev?.added||0,result.counts.added),
        skipped:prev?.skipped ?? result.counts.skipped,
        versions:(prev?.versions||0)+result.counts.versions,
        upgraded:(prev?.upgraded||0)+result.counts.upgraded};
      replacePostStats(key,next,postStats,counts);
      setPostIssue(key,result.record,next.failed,next.limited);
      reportResult({...status,counts:{...counts}},{immediate:false});
    }catch(error){
      if(toolIssue(error)!=='rate-limit'){
        if(!signal.aborted && run.activePosts.has(key)){
          setPostIssue(key,post,1,0);
          replacePostStats(key,{...rollup(),...postStats.get(key),failed:1},postStats,counts);
        }
        throw error;
      }
      gate.limited=true;
      batchIssues.add('rate-limit');
    }finally{
      run.activePosts.delete(key);
      activeTasks--;
      syncWorkerPhase();
    }
  }

  async function saveBatch(listed,credentials){
    signal.throwIfAborted();
    if(!current())throw Error('stale-operation');
    const issues=new Set(),batch=new Map();
    for(const post of listed){
      if(!acceptPost(post,issues))continue;
      const key=accountKey(post);
      if(post!==posts.get(key))posts.set(key,mergePost(posts.get(key),post,{observedSequence:++observedSequence}));
      const merged=posts.get(key);
      if(savedSignatures.get(key)!==postSignature(merged))batch.set(key,merged);
    }
    const mediaIssues=new Set();
    await archivePages([...batch],([key,post])=>archiveEntry(key,post,credentials,mediaIssues),{signal});
    const keys=[...batch.keys()];
    const resolvedKeys=keys.filter(key=>savedSignatures.has(key) && !pending.has(key));
    if(gate.stderrTruncated)mediaIssues.add('extractor');
    // Only a media rate limit participates in the X listing cooldown.
    // Other transfer diagnostics belong to the account and pending files.
    for(const issue of mediaIssues){
      if(account.platform==='X' && issue!=='rate-limit')reasons.add(issue);
      else issues.add(issue);
    }
    return {errors:[...issues],pending:keys.map(key=>pending.get(key)).filter(Boolean),
      resolvedKeys,saved:keys.filter(key=>postStats.has(key)).length,verified:resolvedKeys.length};
  }

  async function updateX(credentials,login){
    const budget=createWorkBudget();
    let unidentified=0;
    const failedIds=new Set(),listingIssues=new Set();
    function listingIssue(issue){
      listingIssues.add(issue);
      reasons.add(issue);
    }
    const xRoutes=resolveXRoutes(account,await ensureXGalleryDlCapabilities(signal));
    if(!xRoutes.verified)listingIssue('tool-capability-unverified');
    const fixed=Boolean(login && account.until);
    const interval=getCooldownMs();
    function report(progress){
      if(progress.state==='cooldown'){
        const until=new Date(Date.now()+interval).toISOString();
        status.xHistory={...progress,until};
        setAccountCooldown(until);
      }else{
        status.xHistory=progress;
        if(progress.state==='searching')setAccountPhase('reading');
      }
      reportResult(status);
    }
    const controls={signal,waitUntilRunning:waitAccountRunning,ensureStorage:()=>ensureRoot(root),
      wait:()=>require('node:timers/promises').setTimeout(interval,undefined,{signal}),
      onResume:()=>{gate.listingLimited=gate.limited=false;exitAccountCooldown('pending');}};
    const read=async(url,provider,detail=false)=>{
      setAccountPhase('reading');
      if(budget.limited)return {posts:[],errors:['unverified']};
      const list=file=>enumerate(account,'posts',url,file,signal,false,undefined,budget);
      try{
        const result=await (provider?provider.withReadOnlyFile(list):list(null));
        if(!detail){
          const proof=result.coverage;
          const ids=proof?.failedIds||[];
          for(const id of ids)failedIds.add(id);
          unidentified+=Math.max(0,(proof?.failed||0)-ids.length);
          for(const post of result.posts)if(!Number.isFinite(Date.parse(post.date)))undated.add(accountKey(post));
        }
        return observeListing(result);
      }
      catch(error){signal.throwIfAborted();return {posts:[],errors:[toolIssue(error)]};}
    };
    const lookup=(url,keys)=>runXWithCooldown({...controls,
      onCooldown:()=>report({state:'cooldown'}),
      read:()=>read(url,credentials,true),
      save:listed=>saveBatch(listed.filter(post=>keys.has(accountKey(post))),credentials)
    });
    if(run.retry){
      // A point lookup proves nothing about the rest of a timeline. Only
      // unresolved IDs with a known HK day may fall back to date search.
      const byDay=new Map();
      for(const [key,entry] of retryPlan.posts){
        const id=key.split(':')[2];
        const result=await lookup('https://x.com/'+account.handle+'/status/'+id,new Set([key]));
        if(result.errors.some(code=>['network','missing-tool','outdated-tool','rate-limit','storage','expired','aborted'].includes(code))){
          for(const issue of result.errors)reasons.add(issue);
          return;
        }
        if(result.batch.saved || !credentials || !retryPlan.days.has(entry.day)){
          for(const issue of result.errors)reasons.add(issue);
          continue;
        }
        if(!byDay.has(entry.day))byDay.set(entry.day,new Set());
        byDay.get(entry.day).add(key);
      }
      const iso=day=>new Date(day*dayMs).toISOString().slice(0,10);
      for(const [day,keys] of byDay){
        const result=await lookup(dateSearchUrl(account.handle,iso(day-1),iso(day+1)),keys);
        for(const issue of result.errors)reasons.add(issue);
        if(result.errors.length)break;
      }
      return;
    }
    let boundary,needsHistory=true;
    if(!fixed){
      const timeline=await runXWithCooldown({...controls,
        onCooldown:()=>report({state:'cooldown'}),
        read:async()=>{
          const result=await read(xRoutes.primary,credentials);
          if((!result.posts.length || result.errors.includes('access')) &&
            !result.errors.some(issue=>['rate-limit','network','missing-tool','outdated-tool','storage','expired','aborted'].includes(issue))){
            const other=await read(xRoutes.fallback,null);
            if(other.posts.length)result.errors.push('replies-unverified');
            result.posts.push(...other.posts);
            result.errors.push(...other.errors);
          }
          return result;
        },
        save:listed=>saveBatch(listed,credentials)
      });
      for(const issue of timeline.errors)listingIssue(issue);
      boundary=assessTimelineBoundary(timeline.posts,{sinceMs:since,untilMs:end,expectedAccountId:observedAccountId,
        coverage:timeline.coverage});
      needsHistory=coverage.value.reopened?.some(dayInRange) || !account.since || !boundary.verified || listingIssues.size>0 ||
        [...pending.values()].some(p=>dayInRange(p.day) && !qualityOnly(p));
      if(!needsHistory)report({state:'searched'});
    }
    if(needsHistory){
      if(!login || ['tool-capability-unverified','network','rate-limit','missing-tool','outdated-tool','storage','expired','aborted'].some(code=>listingIssues.has(code))){
        report({state:login?'pending':'login'});
        if(!login)listingIssue('access');
        if(boundary?.hasOrderingIssue)listingIssue('listing-order-unverified');
        listingIssue('x-date-unverified');
      }else{
        let createdDay,matched=false;
        function observe(post){
          if(post.accountId!==observedAccountId)return;
          const time=Date.parse(post.accountCreated);
          if(time<=Date.parse(post.date))createdDay=calendarDay(time);
        }
        for(const post of posts.values())observe(post);
        const history=coverage.value.xHistory;
        const outstanding=[...pending.values()].filter(item=>dayInRange(item.day));
        // A manual fixed-range refresh checks for edits. While repairing a
        // partial window, keep the other verified days sealed.
        const reopened=(coverage.value.reopened||[]).filter(dayInRange);
        const refresh=fixed && !outstanding.length && !reopened.length;
        const ranges=refresh?[]:history.complete;
        // A closed search can still have saved videos awaiting better format
        // evidence. Refresh those posts directly without reopening the day.
        for(const item of outstanding){
          if(!qualityOnly(item) || posts.has(item.key) || !ranges.some(([a,b])=>a<=item.day && item.day<b))continue;
          const id=item.key.split(':')[2];
          const url=new URL('/'+account.handle+'/status/'+id,xRoutes.primary).href;
          const result=await lookup(url,new Set([item.key]));
          for(const issue of result.errors)reasons.add(issue);
          if(result.errors.length)break;
        }
        const issues=await scanHistory({...controls,ranges,reopened,searchedRanges:history.searched,pending:outstanding,report,
          floor:account.since?Date.parse(account.since)/dayMs:undefined,
          until:fixed?Date.parse(account.until)/dayMs+1:undefined,
          accountFloor:()=>!fixed && createdDay!==undefined?createdDay:-Infinity,
          search:(from,until)=>read(dateSearchUrl(account.handle,from,until),credentials),
          save:async listed=>{
            const batch=await saveBatch(listed,credentials);
            for(const post of listed){
              observe(post);
              if(post.accountId===observedAccountId)matched=true;
            }
            return batch;
          },
          commitCoverage:({searchedRanges,completeRanges})=>{
            signal.throwIfAborted();
            const preserved=refresh?subtractRange(history.complete,Date.parse(account.since)/dayMs,Date.parse(account.until)/dayMs+1):[];
            coverage.value.xHistory={searched:searchedRanges,complete:[...completeRanges,...preserved]};
            persistCoverage();
          }
        });
        for(const issue of issues)listingIssue(issue);
        if(issues.includes('history-pending')){
          savedContent ||= outstanding.some(item=>{
            const record=index.get(item.key);
            return record && (record.text || record.media.some(m=>m.file && !m.error));
          });
        }
        const knownRange=outstanding.some(item=>qualityOnly(item) && ranges.some(([a,b])=>a<=item.day && item.day<b));
        if(issues.length || !observedAccountId || (fixed && !matched && !knownRange && !reopened.length)){
          listingIssue('x-date-unverified');
          if(!issues.length && fixed && !matched){
            coverage.value.xHistory.complete=subtractRange(coverage.value.xHistory.complete,
              Date.parse(account.since)/dayMs,Date.parse(account.until)/dayMs+1);
            report({state:'pending'});
          }
        }
      }
    }
    if(!fixed && !posts.size && !['history-pending','x-date-unverified'].some(issue=>reasons.has(issue))){
      listingIssue('unverified-empty');
    }
    if(undated.size)listingIssue('unknown-date');
    scopes.posts=listingCoverage('posts',{stop:listingIssues.size?'unverified':'end',resolved:posts.size,
      failed:unidentified+failedIds.size,failedIds:[...failedIds],unknownDate:undated.size,errors:[...listingIssues]});
  }

  async function retryTikTok(credentials,login){
    const {creatorPosts,webPosts}=require('./tiktokWeb');
    for(const key of retryPlan.posts.keys()){
      await waitAccountRunning();
      const id=key.split(':')[2];
      const kind=index.get(key)?.url?.endsWith('/photo/'+id)?'photo':'video';
      const url='https://www.tiktok.com/@'+account.handle+'/'+kind+'/'+id;
      const budget=createWorkBudget();
      const reads=[()=>creatorPosts(account,signal,{id,budget}),()=>enumerate(account,'posts',url,null,signal,false,undefined,budget)];
      if(login)reads.push(()=>webPosts(account,credentials.validate(),signal,{id,budget,validate:credentials.validate}));
      let errors=[];
      for(const read of reads){
        signal.throwIfAborted();
        setAccountPhase('reading');
        let listing;
        try{listing=await read();}
        catch(error){
          signal.throwIfAborted();
          if(!error.toolError && storageCodes.has(error.code))throw error;
          listing={posts:[],errors:[toolIssue(error)]};
        }
        observeListing(listing);
        const batch=await saveBatch(listing.posts.filter(p=>accountKey(p)===key),credentials);
        errors=[...listing.errors,...batch.errors];
        if(budget.limited || batch.saved || gate.limited || errors.some(issue=>['rate-limit','network','storage'].includes(issue)))break;
      }
      for(const issue of errors)reasons.add(issue);
      if(gate.limited || errors.includes('rate-limit'))break;
    }
  }

  const scopeComplete=value=>(account.platform!=='TikTok' || value?.stop==='end' && value.reachedEnd===true) &&
    isCoverageComplete(value,{requireEmptyEvidence:account.platform!=='X'});
  function fallbackCoverage(first,other){
    if(!first || scopeComplete(other) || account.platform!=='TikTok')return other;
    if(!other)return first;
    // Two incomplete attempts can describe the same items. Only stable IDs
    // prove distinct failures. Keep the larger anonymous count once.
    const failedIds=[...new Set([...(first.failedIds||[]),...(other.failedIds||[])])];
    const anonymous=proof=>Math.max(0,(proof.failed||0)-(proof.failedIds?.length||0));
    const failed=failedIds.length+Math.max(anonymous(first),anonymous(other));
    const unknownDate=Math.max(first.unknownDate||0,other.unknownDate||0);
    return {...other,failedIds,failed,unknownDate};
  }
  async function updateOther(credentials,login){
    const ig=account.platform==='IG';
    if(run.retry && !ig)return retryTikTok(credentials,login);
    const opCache=ig?createIgOpCache():undefined;
    const sessionBox=run.igSession || (run.igSession={});
    const savedPages=new Map();
    let archiveError,closing=false,pipeline=Promise.resolve();
    const timelineDates=ig && account.since?new Map():undefined;
    // Reuse dates already in the scan. Do not read historical detail pages
    // solely to date the sparse items on a Reels boundary page. Current
    // timeline dates overwrite these entries before Reels are inspected.
    if(timelineDates && observedAccountId)for(const item of saved){
      const time=Date.parse(item.date);
      if(!(time<since) || item.kind==='story' || item.accountId!==observedAccountId ||
        item.account.toLowerCase()!==account.handle.toLowerCase())continue;
      const code=sourceURL(item)?.match(/\/(?:p|reel)\/([\w-]+)\/$/)?.[1];
      if(code)timelineDates.set(item.id,{time,userId:item.accountId,code});
    }
    const extra={opCache,timelineDates,
      onPage:page=>{
        if(closing || !current() || signal.aborted)return Promise.resolve();
        const task=pipeline.then(async()=>{
          if(archiveError)throw archiveError;
          const batch=await saveBatch(page,credentials);
          for(const issue of batch.errors)reasons.add(issue);
          for(const post of page)savedPages.set(accountKey(post),postSignature(post));
          if(gate.limited)throw new Error('rate-limit');
        });
        pipeline=task.catch(error=>{archiveError ||= error;});
        return task;
      }};
    const safeRead=async fn=>{
      try{return observeListing(await fn());}
      catch(error){
        signal.throwIfAborted();
        if(!error.toolError && (storageCodes.has(error.code) || error.message==='storage'))throw error;
        return observeListing({posts:[],errors:[toolIssue(error)],stderrTruncated:error.stderrTruncated});
      }
    };
    try{
      for(const [scope,url] of routes(account)){
        if(run.retry){
          const storyScope=['story','highlight'].includes(scope);
          const relevant=[...retryPlan.posts.keys()].some(key=>{
            const prior=index.get(key);
            return !savedSignatures.has(key) && (!prior || (prior.kind==='story')===storyScope);
          });
          if(!relevant)continue;
        }
        await waitAccountRunning();
        setAccountPhase('reading');
        const budget=createWorkBudget();
        const signed=async()=>{
          const known=scope==='reels'?new Map([...posts.values()].map(post=>[post.id,post])):undefined;
          return enumerateSignedIn(account,scope,url,credentials,signal,false,scan=>{
            if(scope==='posts')status.igScan=scan;
            else status.igScopes={...status.igScopes,[scope]:scan};
          },sessionBox,known,{...extra,budget});
        };
        let result;
        if(ig && login){
          result=await safeRead(signed);
          // An all-old first page can still establish the owner for the other IG tabs.
          if(!observedAccountId && scope==='posts' && result.observedOwner && !result.errors.length){
            account.accountId=observedAccountId=result.observedOwner;
            loadCoverage();
          }
        }else{
          if(!ig){
            result=await safeRead(()=>require('./tiktokWeb').creatorPosts(account,signal,{budget}));
            if(current() && !signal.aborted && result.secUid && result.secUid!==account.secUid){
              account.secUid=result.secUid;
              flushResults();
              store.set('accounts',accounts().map(row=>row.key===account.key?{...row,secUid:result.secUid}:row));
            }
          }
          if(!result || (!budget.limited && !result.posts.length && !result.coverage?.unknownDate && !scopeComplete(result.coverage) &&
            !result.errors.some(code=>['rate-limit','network'].includes(code)))){
            const other=await safeRead(()=>enumerate(account,scope,url,null,signal,false,undefined,budget));
            if(result){
              other.errors=[...new Set([...result.errors,...other.errors])];
              other.coverage=fallbackCoverage(result.coverage,other.coverage);
            }
            result=other;
          }
          if(login && !budget.limited && !scopeComplete(result.coverage) && shouldTrySavedLogin(result)){
            const auth=await safeRead(signed);
            if(scopeComplete(auth.coverage) && !auth.errors.length)result=auth;
            else result={posts:[...result.posts,...auth.posts],errors:[...new Set([...result.errors,...auth.errors])],
              coverage:fallbackCoverage(result.coverage,auth.coverage)};
          }
          if(!ig && !budget.limited && !result.coverage?.unknownDate && !scopeComplete(result.coverage) && (!result.posts.length || result.errors.includes('access')) &&
             !result.errors.some(code=>['rate-limit','network','missing-tool','outdated-tool','forbidden'].includes(code))){
            const fallback=await safeRead(()=>publicFallback(account,signal,false,budget));
            result.posts.push(...fallback.posts);
            result.errors.push(...fallback.errors);
            if(fallback.unknownDate)status.unknownDate=fallback.unknownDate;
          }
        }
        if(budget.limited && !result.errors.length)result.errors.push('unverified');
        await pipeline;
        if(archiveError)throw archiveError;
        const remaining=result.posts.filter(post=>savedPages.get(accountKey(post))!==postSignature(post));
        const batch=await saveBatch(remaining,credentials);
        for(const issue of [...result.errors,...batch.errors])reasons.add(issue);
        if(reasons.has('expired') || reasons.has('aborted'))break;
        if(run.retry){
          if(gate.limited || reasons.has('rate-limit'))break;
          continue;
        }
        const proof=result.coverage;
        if(!ig && !observedAccountId && result.observedOwner && !result.errors.length){
          account.accountId=observedAccountId=result.observedOwner;
          loadCoverage();
        }
        const onlyOutside=proof?.skippedOutside>0 && proof.resolved===0 &&
          (ig?proof.rangeStart===account.since:hasDateRange && proof.reachedEnd);
        scopes[scope]=proof?.scope===scope && (result.posts.length || proof.state!=='verified' || onlyOutside) &&
          (proof.state!=='empty' || (!result.posts.length && scopeComplete(proof))) ?
          proof : listingCoverage(scope,{resolved:result.posts.length,stop:'unverified'});
        if(!scopeComplete(scopes[scope]) && !result.errors.length){
          reasons.add(({reels:'reels-unverified',story:'stories-unverified',highlight:'highlights-unverified'})[scope] ||
            (ig?'listing-incomplete':'photos-unverified'));
        }
        if(gate.limited || reasons.has('rate-limit'))break;
      }
    }finally{
      closing=true;
      await pipeline;
      if(archiveError)throw archiveError;
    }
  }

  let stopped=false,fatalError=false,reusable=false;
  try{
    await inspectSaved();
    const listingRange=account.platform!=='IG' && coverage.value.listingRange;
    const priorRange=listingRange || coverage.value.verifiedRange;
    reusable=Boolean(coverage.key && priorRange && !previous.rangeChanged && (listingRange || previous.phase==='complete') &&
      rangeContains(priorRange,account) && priorRange.throughDay>=Math.min(today,account.until?Date.parse(account.until)/dayMs:today) &&
      routes(account).every(([scope])=>scopeComplete(coverage.value.scopes[scope])));
    signal.throwIfAborted();
    if(run.retry && !retryPlan.hasWork && !reasons.size){
      const noWork={...previous,attempt:status.attempt,started:false,reason:'no-retry-items',
        counts:rollup(),postIssues:[],retryable:false,retrySummary:retryPlan.summary};
      if(previous.phase==='running')noWork.phase='stopped';
      retryCache.set(account.key,retryPlan.summary);
      reportResult(noWork,{terminal:true});
      return;
    }
    if(!run.retry || retryPlan.hasWork){
      const {content:login,status:savedStatus}=secret(account.platform);
      if(savedStatus==='expired')reasons.add('expired');
      const credentials=providerFor(account.platform,login,signal,run);
      if(account.platform==='X')await updateX(credentials,login);
      else await updateOther(credentials,login);
    }
    if(run.retry){
      if(!reusable)reasons.add('listing-incomplete');
      else Object.assign(scopes,coverage.value.scopes);
    }
    signal.throwIfAborted();
  }catch(error){
    exitAccountCooldown('pending');
    if(!error.toolError && (storageCodes.has(error.code) || error.message==='storage' || error.code==='archive-inconsistent')){
      if(error.code==='archive-inconsistent')reasons.add(error.code);
      reasons.add('storage');
      run.storageError=error;
      requestStop(run.id);
      fatalError=true;
    }else if(signal.aborted){
      stopped=true;
      if(status.xHistory?.state==='searching')status.xHistory={...status.xHistory,state:'pending'};
    }else{
      reasons.add(toolIssue(error));
      fatalError=true;
    }
  }
  if(run.retry){
    for(const issue of previous.reasons||[]){
      if(reusable && issue==='aborted')continue;
      if(reusable && account.platform!=='IG' && ['x-date-unverified','listing-incomplete','network'].includes(issue))continue;
      if(!['history-pending','unavailable','media-rate-limit','audio-unverified','video-quality-unverified',
        'media-invalid','media-unverified','quality-upgrade-failed','content-unverified','post-incomplete'].includes(issue))reasons.add(issue);
    }
  }
  if(gate.limited && !gate.listingLimited){
    reasons.delete('rate-limit');
    reasons.add('media-rate-limit');
  }
  if(reasons.has('rate-limit') || gate.limited)run.limitedPlatforms.set(account.platform,gate.limited && !gate.listingLimited?'media-rate-limit':'rate-limit');
  applyPending();
  // An early page or a previous attempt may have failed before a later
  // observation resolved the same item. Only the final record is authoritative.
  for(const code of ['audio-unverified','video-quality-unverified','media-invalid','media-unverified','quality-upgrade-failed','content-unverified'])reasons.delete(code);
  for(const item of pending.values())if(dayInRange(item.day)){
    for(const issue of item.issues)if(archiveMessages[issue])reasons.add(issue);
  }
  if(account.platform==='X' && [...pending.values()].some(p=>dayInRange(p.day) && !qualityOnly(p)))reasons.add('history-pending');
  const unresolvedIds=new Set();
  for(const scope of Object.values(scopes)){
    const ids=scope.failedIds||[];
    for(const id of ids){
      const key=[account.platform,observedAccountId,id].join(':');
      if(postIssues.has(key))continue;
      const post=posts.get(key) || index.get(key);
      if(account.platform!=='IG' && post && issueSource(post)){
        setPostIssue(key,post,0,1);
        counts.limited++;
      }else unresolvedIds.add(key);
    }
    status.unlinkedItems+=Math.max(0,(scope.failed||0)-ids.length);
  }
  status.unlinkedItems+=unresolvedIds.size;
  counts.limited+=status.unlinkedItems;
  if(account.platform!=='IG'){
    status.unknownDate=(status.unknownDate||0)+undated.size+(account.platform==='TikTok'?scopes.posts?.unknownDate||0:0);
    if(status.unknownDate)reasons.add('unknown-date');
  }
  const coverageComplete=routes(account).every(([scope])=>scopeComplete(scopes[scope]));
  if(account.platform!=='IG' && !stopped && !coverageComplete){
    status.listingInterrupted=run.retry?previous.listingInterrupted===true:
      ['network','forbidden','access','rate-limit','extractor','expired','missing-tool','outdated-tool']
        .some(code=>reasons.has(code));
  }
  if(!coverageComplete && !stopped && !reasons.size)reasons.add('listing-incomplete');
  if(!current())return;
  const {summary:retrySummary,hasWork:retryable}=await buildRetryPlan({...account,accountId:observedAccountId},
    index.values(),pending.values());
  if(!current())return;
  retryCache.set(account.key,retrySummary);
  const finalize=()=>finalizeAccountResult({status:{...status,accountId:observedAccountId,retryable,retrySummary},counts,
    reasons,postIssues:[...postIssues.values()],coverageComplete,savedContent,stopped,fatalError,retry:run.retry});
  let result=finalize();
  if(!run.storageError && coverage?.key){
    try{
      const range={
        since:account.since||null,until:account.until||null,
        throughDay:Math.min(today,account.until?Date.parse(account.until)/dayMs:today)
      };
      const cleanListing=coverageComplete && !stopped && !fatalError && !counts.failed && !status.unknownDate &&
        (account.platform==='X' || [...reasons].every(code=>['audio-unverified','video-quality-unverified','quality-upgrade-failed'].includes(code)));
      persistCoverage(result.phase==='complete' && !run.retry?{...range,verifiedAt:result.success}:null,
        cleanListing && account.platform!=='IG'?range:null);
    }catch(error){
      reasons.add('storage');
      fatalError=true;
      result=finalize();
      run.storageError=error;
      requestStop(run.id);
    }
  }
  reportResult(result,{terminal:true});
  if(run.storageError)throw run.storageError;
}

async function waitUntilRunning(run,workerKey) {
  let announced=false;
  while(run.paused && !run.controller.signal.aborted) {
    if(workerKey && run.phases){
      if(run.phases.get(workerKey)!=='paused'){
        run.phases.set(workerKey,'paused');
        emit();
      }
    }else if(!run.phases?.size){
      if(!announced || run.phase!=='paused'){
        run.phase='paused';
        announced=true;
        emit();
      }
    }
    await new Promise(resolve=>setTimeout(resolve,350));
  }
  run.controller.signal.throwIfAborted();
}

function start(key,retry) {
  busy();
  const selected=accounts().filter(a=>key==null || a.key===key);
  if(!selected.length || (retry && key==null))return false;
  const run=beginOperation('backing-up',{
    accountKeys:selected.map(a=>a.key),phase:'preparing',paused:false,
    active:null,activeSet:new Set(),phases:new Map(),cooldowns:new Map(),limitedPlatforms:new Map(),retry,
    directLimiter:createSemaphore(6),toolLimiter:createSemaphore(2),storageError:null
  });
  indexSequence++;
  job=run;emit();
  (async()=>{
    try{
      const root=await configuredRoot();
      await ensureRoot(root);
      const groups=new Map();
      for(const account of selected){
        const list=groups.get(account.platform) || [];
        list.push(account);
        groups.set(account.platform,list);
      }
      run.archiveIssues=[];
      const index=new Map((await scan(root.real,{signal:run.controller.signal,omitVersions:true,platforms:[...groups.keys()],onIssue:issue=>run.archiveIssues.push(issue)})).map(post=>[accountKey(post),post]));
      const results=await Promise.allSettled([...groups.values()].map(async group=>{
        for(const account of group){
          await waitUntilRunning(run);
          const limit=run.limitedPlatforms.get(account.platform);
          if(limit){
            setResult(account,{attempt:new Date().toISOString(),success:account.result?.success,
              phase:'failed',counts:rollup(),reasons:[limit],postIssues:account.result?.postIssues||[],coverageVersion:1},{runId:run.id,terminal:true});
            continue;
          }
          run.activeSet.add(account.key);
          run.active=[...run.activeSet][0] || null;
          emit();
          try{
            await updateAccount(account,run,root,index);
          }finally{
            run.activeSet.delete(account.key);
            run.phases.delete(account.key);
            run.cooldowns?.delete(account.key);
            run.active=[...run.activeSet][0] || null;
            emit();
          }
        }
      }));
      const failed=results.find(item=>item.status==='rejected');
      if(failed)throw run.storageError || failed.reason;
    }catch(error){
      const stopped=run.controller.signal.aborted && !run.storageError;
      for(const account of selected){
        if(run.terminal.has(account.key))continue;
        const result=finalizeAccountResult({status:{attempt:new Date().toISOString(),success:account.result?.success,
          coverageVersion:1},initializationFailed:!stopped,stopped});
        setResult(account,result,{runId:run.id,immediate:false,terminal:true});
      }
    }finally{
      finish(run);
    }
  })().catch(()=>{if(isCurrentOperation(run.id))finish(run);});
  return true;
}

function register(name,handler){
  ipcMain.handle('sns:'+name,(event,...args)=>{
    if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) throw new Error('Forbidden');
    if(operations.quitting && name!=='state')throw Error('busy');
    const reject=error=>{
      const code=safeErrorCode(error);
      throw Object.assign(Error(code),{stack:code});
    };
    try{
      const result=handler(...args);
      return typeof result?.then==='function'?Promise.resolve(result).catch(reject):result;
    }catch(error){return reject(error);}
  });
}

// Index only on explicit refresh, a root/range change or a completed mutation.
// State IPC remains a synchronous read, including during progress events.
function refreshRetryIndex(scanned){
  if(getOperationState().busy)return;
  const seq=++indexSequence;
  const selected=accounts().filter(a=>a.accountId);
  if(!selected.length)return;
  const root=rootPath();
  return track((async()=>{
    const real=await fs.realpath(root);
    const {dev,ino}=await fs.stat(real);
    const signal=indexController.signal;
    const records=scanned || await scan(real,{signal,omitVersions:true,platforms:new Set(selected.map(a=>a.platform))});
    for(const account of selected){
      if(seq!==indexSequence || operations.quitting)return;
      const {value}=readCoverage(store,{real,dev,ino},account,account.accountId);
      const plan=await buildRetryPlan(account,records,value.pending,{signal,verify:async record=>{
        const checks=await mapLimit(record.media,4,async m=>[m.id,await verified(record.folder,m,{fast:true})],{signal});
        return new Map(checks);
      }});
      if(seq!==indexSequence || operations.quitting)return;
      retryCache.set(account.key,plan.summary);
    }
    emit();
  })().catch(()=>{}));
}

async function listArchive(){
  if(operations.current?.kind==='deleting')throw Error('busy-deleting');
  const seq=++librarySequence,gen=rootGen,root=libraryPath(),signal=indexController.signal;
  const stale=()=>seq!==librarySequence || gen!==rootGen || root!==libraryPath() || operations.quitting;
  let index;
  try{
    index=await createLibraryIndex(root,{rootGen:gen,signal,read:scan,onScan:records=>{
      if(!stale() && root===rootPath())refreshRetryIndex(records);
    }});
  }catch(error){
    if(stale())return {stale:true};
    if(error.code!=='ENOENT' || store.has('root') || store.has('library')){
      libraryIndex=null;mediaPaths.clear();exportPaths.clear();
      return {root,records:[],unavailable:true,issues:{corrupt:0,unsupported:0,missing:0,unavailable:1}};
    }
    index=await createLibraryIndex(root,{rootGen:gen,read:async()=>[]});
  }
  const first=await index.queryLibrary({generation:index.generation});
  if(stale())return {stale:true};
  libraryIndex=index;
  mediaPaths=index.paths;exportPaths=index.exports;
  return {root,...index.summary(),...first};
}

function currentLibrary(input){
  if(operations.current?.kind==='deleting')throw Error('busy-deleting');
  if(!libraryIndex || input?.generation!==libraryIndex.generation)throw Error('selection-expired');
  return libraryIndex;
}

async function chooseFolder(kind) {
  busy();
  const {canceled,filePaths}=await dialog.showOpenDialog(window,{properties:['openDirectory','createDirectory']});
  if(!canceled){
    busy();
    const next=await fs.realpath(filePaths[0]);
    busy();
    const changed=kind==='root' && rootPath()!==next;
    if(changed || (kind==='library' && libraryPath()!==next)){
      rootGen++;
      librarySequence++;
      libraryIndex=null;
      mediaPaths.clear();
      exportPaths.clear();
    }
    store.set(kind,next);
    if(changed)store.set('accounts',accounts().map(row=>row.result?
      {...row,result:{...row.result,rangeChanged:true}}:row));
    if(changed){retryCache.clear();refreshRetryIndex();}
    emit();
  }
}

function jobState() {
  if(!job)return null;
  const activeKeys=job.activeSet ? [...job.activeSet] : (job.active ? [job.active] : []);
  const cooldowns=job.cooldowns ? [...job.cooldowns.values()] : [];
  const cooldown=cooldowns.length
    ? cooldowns.sort((a,b)=>Date.parse(a.until)-Date.parse(b.until))[0]
    : null;
  let phase=job.phase;
  if(job.phases?.size){
    const vals=[...job.phases.values()];
    if(vals.includes('saving'))phase='saving';
    else if(vals.includes('reading'))phase='reading';
    else if(vals.includes('cooldown'))phase='cooldown';
    else if(vals.every(v=>v==='paused'))phase='paused';
  }
  return {
    phase,
    active:activeKeys[0]||null,
    activeKeys,
    single:job.single,retry:job.retry,
    paused:job.paused,
    stopping:job.controller.signal.aborted,
    cooldown,
    cooldownUntil:cooldown ? cooldown.until : null
  };
}

async function validatedFolder(exportId,includeRecord=false){
  const snapshot=typeof exportId==='string' && exportPaths.get(exportId);
  if(!snapshot || snapshot.exportId!==exportId)throw Error('invalid-path');
  const generation=rootGen,root=libraryPath();
  let checked;
  try{checked=await validateArchiveTarget(root,snapshot,{expectedRootGen:generation,includeRecord});}
  catch{throw Error('archive-changed');}
  if(generation!==rootGen || root!==libraryPath() || snapshot!==exportPaths.get(exportId))throw Error('archive-changed');
  return includeRecord?checked.record:checked.folder;
}

async function mediaBinding(id){
  const binding=mediaPaths.get(id);
  if(!binding || !fileName(path.basename(binding.file)))throw Error('invalid-path');
  const {snapshot,file,version,mediaId,sha256,bytes}=binding;
  const record=await validatedFolder(snapshot.exportId,true);
  const revision=version===-1?record:record.versions[version];
  const item=revision?.media.find(m=>m.id===mediaId);
  if(!item || item.sha256!==sha256 || item.bytes!==bytes || !fileName(item.file) ||
    path.join(record.folder,item.file)!==file || mediaPaths.get(id)!==binding)throw Error('archive-changed');
  return binding;
}

async function validatedMedia(id,signal){
  const binding=await mediaBinding(id);
  const opened=await openVerifiedFile(binding.file,{expected:binding.identity,canonical:true});
  try{
    if(binding.sha256 && !binding.verified){
      if(await hashHandle(opened,{signal})!==binding.sha256.toLowerCase())throw Error('archive-changed');
      binding.verified=true;
    }
    signal?.throwIfAborted();
    if(mediaPaths.get(id)!==binding)throw Error('archive-changed');
    await assertUnchanged(opened.handle,opened.snapshot);
    return opened;
  }catch(error){await opened.handle.close();throw error;}
}

async function copy(id,whole){
  const signal=indexController.signal;
  const roots=[rootPath(),libraryPath()];
  if(whole){
    const folder=await validatedFolder(id);
    const chosen=await dialog.showOpenDialog(window,{properties:['openDirectory','createDirectory']});
    if(chosen.canceled)return;
    const record=await validatedFolder(id,true);
    if(record.folder!==folder)throw Error('archive-changed');
    return exportArchive({record,parent:chosen.filePaths[0],roots,signal,validate:()=>validatedFolder(id)});
  }
  const media=await mediaBinding(id);
  const chosen=await dialog.showSaveDialog(window,{defaultPath:path.basename(media.file)});
  if(chosen.canceled)return;
  const opened=await validatedMedia(id,signal);
  try{
    await saveMediaCopy({opened,media,chosen:chosen.filePath,roots,signal,validate:()=>mediaBinding(id)});
  }finally{await opened.handle.close();}
}

function setup(){
  register('retry-save',(...args)=>{
    if(args.length)throw Error('invalid-operation');
    const saved=saveOutstanding();
    emit();
    return saved;
  });
  register('retry-index',()=>refreshRetryIndex());
  register('state',()=>{
    const operation=getOperationState();
    try{
      const rows=accounts().map(a=>{
        if(interrupted && a.result?.phase==='running')a.result={...a.result,phase:'stopped'};
        return retryState(a,retryCache.get(a.key));
      });
      return {accounts:rows,root:rootPath(),library:libraryPath(),lang:langCode(),
        job:jobState(),interrupted,operation,loginAccess:Object.fromEntries(loginAccess),
        login:Object.fromEntries(Object.keys(sites).map(p=>[p,loginStatus(p)]))};
    }catch(error){
      if(operation.kind!=='storage-error')throw error;
      // The user must still be able to retry without reading the failed volume.
      return {accounts:[],root:'',library:'',lang:lastLanguage,job:null,interrupted,operation,loginAccess:{},login:{}};
    }
  });
  register('save-account',(platform,input,since,key,until)=>{
    busy();
    const next=target(platform,input);
    for(const date of [since,until]){
      if(date==null || date==='')continue;
      if(typeof date!=='string' || !/^\d{4}-\d\d-\d\d$/.test(date) || !Number.isFinite(Date.parse(date)) ||
        new Date(date).toISOString().slice(0,10)!==date)throw new Error('invalid-date');
    }
    if(until && !since)throw new Error('invalid-date');
    if(until && until<since)throw new Error('invalid-date-order');
    const rows=accounts();
    if(key && key!==next.key)throw new Error('invalid-account');
    const found=rows.findIndex(row=>row.key===next.key);
    const range={since:since||null,until:until||null};
    if(found>=0){
      const row=rows[found];
      const changed=(row.since||null)!==range.since || (row.until||null)!==range.until;
      rows[found]={...row,...range,...(changed && row.result?{result:{...row.result,rangeChanged:true}}:{})};
    }
    else rows.push({...next,...range});
    store.set('accounts',rows);retryCache.delete(next.key);refreshRetryIndex();emit();
  });
  register('remove-account',key=>{busy();retryCache.delete(key);indexSequence++;store.set('accounts',accounts().filter(a=>a.key!==key));emit();});
  register('start',start);
  register('backup-post',backupPost);
  register('control',action=>{
    if(!job)return;
    if(action==='stop')requestStop(job.id);
    else if(action==='pause')job.paused=true;
    else if(action==='resume')job.paused=false;
    emit();
  });
  register('folder',kind=>{if(['root','library'].includes(kind))return chooseFolder(kind);});
  register('library',()=>track(listArchive()));
  register('library-query',input=>track(currentLibrary(input).queryLibrary(input)));
  register('library-detail',input=>track(currentLibrary(input).getPostDetail(input)));
  register('library-selection',input=>{
    busy();
    return currentLibrary(input).prepareSelection(input);
  });
  register('library-cancel-selection',receipt=>libraryIndex?.cancelSelection(receipt)??false);
  register('delete-posts',async input=>{
    busy();
    if(Array.isArray(input))throw Error('selection-expired');
    const uniqueIds=currentLibrary(input).consumeSelection(input);
    const run=beginOperation('deleting');
    librarySequence++;
    indexSequence++;
    emit();
    try{
      const targets=[],failed=[];
      for(const id of uniqueIds){
        const snapshot=exportPaths.get(id);
        if(!snapshot){failed.push({id,reason:'archive-changed'});continue;}
        targets.push(snapshot);
      }
      const root=libraryPath(),hooks=await deletionCoverage(root);
      const result=await deleteBatches(root,targets,{...hooks,expectedRootGen:rootGen,trash:trashPostFolders,
        onProgress:value=>{if(window && !window.isDestroyed())window.webContents.send('sns:delete-progress',value);},
        signal:run.controller.signal,trashItem:folder=>shell.trashItem(folder)});
      if(isCurrentOperation(run.id)){
        librarySequence++;
      }
      return {...result,failed:[...failed,...result.failed]};
    }finally{
      finish(run);
      if(!operations.quitting)refreshRetryIndex();
    }
  });
  register('copy-text',value=>{if(typeof value==='string' && value.length<1000000)require('electron').clipboard.writeText(value);});
  register('login',openLogin);
  register('paste-x-login',(authToken,csrfToken)=>{
    busy();
    invalidateProbe('X');
    emit();
    const content=pastedXSnapshot(authToken,csrfToken);
    return runLoginCheck('X',content,{candidate:true});
  });
  register('cancel-x-check',()=>{
    if(loginProbes.has('X')){invalidateProbe('X');emit();}
  });
  register('clear-login',platform=>{
    busy();
    if(!Object.hasOwn(sites,platform))return;
    invalidateProbe(platform);
    loginWindows.get(platform)?.win.destroy();
    const previous=store.get(credentialKey(platform));
    if(previous!==undefined)commitCredential(store,platform,undefined,previous);
    revokeCredentials(platform);
    loginStates.delete(platform);
    emit();
  });
  register('check-login',platform=>{
    if(!Object.hasOwn(sites,platform) || loginStatus(platform)==='checking')return;
    const open=loginWindows.get(platform);
    if(open && !open.win.isDestroyed())return open.recheck();
    const {content,status}=secret(platform);
    if(!content && platform!=='TikTok'){setLoginStatus(platform,status==='anonymous'?'not-captured':status);return;}
    return runLoginCheck(platform,content,{savedStatus:status});
  });
  register('language',lang=>{if(isLanguage(lang)){store.set('lang',lang);setupMenu();}});
  register('source',value=>{
    if(typeof value!=='string' || value.length>2048 || !/^https:\/\/[a-z.]+\//i.test(value) ||
        /[\s\\\x00-\x1f\x7f]/.test(value))throw Error('invalid-post-link');
    let link;
    try{link=postLink(value);}catch{throw Error('invalid-post-link');}
    return shell.openExternal(link.url);
  });
  register('reveal',async exportId=>{
    const issue=await shell.openPath(await validatedFolder(exportId));
    if(issue)throw Error('storage');
  });
  register('copy',(id,whole)=>track(copy(id,whole)));
}

function create(){
  window=new BrowserWindow({width:1240,height:920,minWidth:820,minHeight:620,title:'SNS Downloader',
    titleBarStyle:'hiddenInset',backgroundColor:'#1E1E2E',
    webPreferences:{preload:path.join(__dirname,'preload.js'),...windowSecurityPreferences({packaged:app.isPackaged,purpose:'main'})}});
  guardDevTools(window.webContents,app.isPackaged);
  window.webContents.on('will-navigate',event=>event.preventDefault());
  window.webContents.setWindowOpenHandler(()=>({action:'deny'}));
  window.loadFile(path.join(__dirname,'../../renderer/sns/index.html'));
}

function reportCleanup({remaining,failed,refused}){
  if(remaining)console.warn('Credential cleanup incomplete',safeDiagnostic({code:'cleanup',remaining,failed,refused}));
}

app.on('second-instance',()=>{
  if(operations.quitting)return;
  if(!window || window.isDestroyed())return create();
  if(window.isMinimized())window.restore();
  window.show();
  window.focus();
});

app.whenReady().then(()=>{
  if(coveragePending){
    track(Promise.resolve().then(saveOutstanding).catch(()=>emit()));
  }
  track(authTemp.cleanupExpired().then(reportCleanup));
  setup();
  setupMenu();
  protocol.handle('sns-media',async request=>{
    const url=new URL(request.url);
    if(url.host!=='archive' || url.username || url.password || url.search || url.hash)return new Response(null,{status:404});
    try{
      const signal=AbortSignal.any([request.signal,indexController.signal]);
      const opened=await validatedMedia(url.pathname.slice(1),signal);
      return await mediaResponse(opened,{range:request.headers.get('range'),signal,head:request.method==='HEAD'});
    }catch{return new Response(null,{status:404});}
  });
  create();
  app.on('activate',()=>{if(!operations.quitting && (!window || window.isDestroyed()))create();});
});
let shutdownComplete=false,shutdownTask;
function shutdown({timeoutMs=10000}={}){
  return operations.shutdown({timeoutMs,
    stop:async()=>{
      indexSequence++;
      librarySequence++;
      indexController.abort();
      for(const controller of loginProbes.values())controller.abort();
      loginProbes.clear();
      for(const {win} of loginWindows.values())if(!win.isDestroyed())win.destroy();
      await stopChildren();
    },
    onTimeout:()=>{void stopChildren();},
    drain:async()=>{
      while(background.size)await Promise.allSettled([...background]);
      await stopChildren();
      const cleanup=await authTemp.drain();
      reportCleanup(cleanup);
      await drainRemoteSessions();
      if(cleanup.remaining){
        const {tr}=createTranslator(langCode());
        await dialog.showMessageBox({type:'warning',title:'SNS Downloader',
          message:tr(labels['credential-cleanup-failed'])}).catch(()=>{});
      }
    },
    flush:saveOutstanding
  });
}
app.on('before-quit',event=>{
  if(shutdownComplete)return;
  event.preventDefault();
  if(!shutdownTask)shutdownTask=shutdown().then(()=>{
    shutdownComplete=true;
    app.quit();
  },()=>{
    shutdownTask=null;
    indexController=new AbortController();
    if(!window || window.isDestroyed())create();
    emit();
    const {tr}=createTranslator(langCode());
    return dialog.showMessageBox(window,{type:'warning',title:'SNS Downloader',
      message:tr(labels['save-failed'])}).catch(()=>{});
  });
});
app.on('window-all-closed',()=>{if(process.platform!=='darwin')app.quit();});
