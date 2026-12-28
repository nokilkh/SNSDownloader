const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {app,BrowserWindow,Menu,dialog,safeStorage,clipboard,shell}=require('electron');

const fixture=process.env.SNS_SMOKE_ROOT;
if(!fixture || !process.env.SNS_SMOKE_NODE || path.dirname(fixture)!==path.resolve(os.tmpdir()) ||
    !/^sns-desktop-\w+$/.test(path.basename(fixture)))throw Error('Use npm run test:desktop');
const restore=[require('./run-smoke').offlineSmoke(app,global)];
for(const [target,fields] of [[safeStorage,['isEncryptionAvailable','encryptString','decryptString','getSelectedStorageBackend']],
  [dialog,['showOpenDialog','showMessageBox']],[clipboard,['readText','writeText']],[shell,['openExternal','trashItem']]]){
  for(const field of fields){
    const original=target[field];
    restore.push(()=>{target[field]=original;});
  }
}
app.setPath('userData',fixture);
app.setPath('sessionData',fixture);
shell.openExternal=async()=>{throw Error('offline');};
shell.trashItem=async()=>{throw Error('unexpected-trash');};
clipboard.readText=()=>{throw Error('unexpected-clipboard');};
clipboard.writeText=()=>{throw Error('unexpected-clipboard');};
app.setPath('downloads',fixture);
app.setPath('temp',fixture);
const sample=path.join(fixture,'sample.json');
const row=text=>JSON.stringify([[2,{tweet_id:'1828419307900149793',author:{name:'Boss',id:'99'},
  user:{name:'Boss',id:'99'},content:text,date:'2024-08-27 13:08:00'}]]);
fs.writeFileSync(sample,row('初次備份'));
const transport=require('../src/main/sns/safeRequest');
const originalRequest=transport.safeRequest;
restore.push(()=>{transport.safeRequest=originalRequest;});
transport.safeRequest=async()=>{throw Error('offline');};
const sources=require('../src/main/sns/sources');
const enumerate=sources.enumerate;
const command=sources.command;
for(const field of ['publicFallback','findTikTokAlbum','command']){
  const original=sources[field];
  restore.push(()=>{sources[field]=original;});
  sources[field]=async()=>{throw Error('offline');};
}
sources.command=async(name,...args)=>{
  if(!['ffmpeg','ffprobe'].includes(name))throw Error('offline');
  return command(name,...args);
};
const {createGalleryRunner,installHistoryReader}=require('../tests/fixtures/fake-gallery');
const runner=createGalleryRunner(sample,process.env.SNS_SMOKE_NODE);
let enumerations=0;
sources.enumerate=(account,scope,url,jar,signal,probe,_runner,budget)=>{
  enumerations++;
  return enumerate(account,scope,url,jar,signal,probe,runner,budget);
};
const checkRoutes=sources.ensureXGalleryDlCapabilities;
restore.push(()=>{sources.ensureXGalleryDlCapabilities=checkRoutes;});
sources.ensureXGalleryDlCapabilities=async()=>({x:{profile:'combined-tweets',repliesIncluded:true}});
let stage='startup',finishing=false,step=0;
const timeout=setTimeout(()=>finishSmoke(1,'timeout'),180000);
async function finishSmoke(code,reason='failed'){
  if(finishing)return;
  finishing=true;
  clearTimeout(timeout);
  console.log('SNS smoke '+stage+' '+(code?reason:'passed')+' '+step);
  const deadline=setTimeout(()=>app.exit(1),10000);
  // Main's before-quit handler aborts jobs, drains children and destroys remote
  // windows. Restore the adapters only once no task can touch live services.
  app.once('will-quit',()=>{
    clearTimeout(deadline);
    const privateRoots=fs.readdirSync(fixture).filter(name=>/^sns-downloader-|^history-reader$/.test(name));
    if(sources.activeChildren.size || privateRoots.some(name=>fs.readdirSync(path.join(fixture,name)).length))code=1;
    for(const reset of restore)reset();
    if(!code)fs.writeFileSync(path.join(fixture,'passed'),'ok');
  });
  for(const win of BrowserWindow.getAllWindows())if(!win.isDestroyed())win.destroy();
  app.quit();
}
const history=require('../src/main/sns/xHistory');
const xJar='# Netscape HTTP Cookie File\n'+
  '.x.com\tTRUE\t/\tTRUE\t0\tauth_token\tfixture-paste\n'+
  '.x.com\tTRUE\t/\tTRUE\t0\tct0\tfixture-csrf\n';
const {createAuthTemp}=require('../src/main/sns/authTemp');
restore.push(installHistoryReader(history,require('../src/main/sns/credentials'),sample,()=>xJar,
  createAuthTemp(path.join(fixture,'history-reader'))));
const tiktok=require('../src/main/sns/tiktokWeb');
for(const [obj,key] of [[history,'getCooldownMs'],[tiktok,'creatorPosts']]){
  const previous=obj[key];restore.push(()=>{obj[key]=previous;});
}
restore.push(()=>{sources.enumerate=enumerate;});
let testCooldown=history.getCooldownMs();
history.getCooldownMs=()=>testCooldown;
// Install only synthetic viewer and public-list adapters before loading main.
const remote=require('../src/main/sns/remoteWindow');
const realViewer=remote.verifyXViewer;
restore.push(()=>{remote.verifyXViewer=realViewer;});
let viewerChecks=0;
remote.verifyXViewer=async(account,jar,signal)=>{
  signal.throwIfAborted();
  viewerChecks++;
  return account.handle==='Boss' && jar.includes('fixture-paste') && jar.includes('fixture-csrf');
};
require('../src/main/sns/tiktokWeb').creatorPosts=async account=>({
  posts:[{account:account.handle,platform:'TikTok',accountId:'77',id:'11'}],errors:[]
});
// Inject only at the isolated settings writer, before main captures its reference.
const credentials=require('../src/main/sns/credentials');
const writeOperationState=credentials.writeOperationState;
let rejectTerminal=false,saveFailures=0;
restore.push(()=>{credentials.writeOperationState=writeOperationState;});
credentials.writeOperationState=(store,fields)=>{
  if(rejectTerminal && fields.accounts?.some(a=>['partial','complete','failed'].includes(a.result?.phase) && a.result.counts?.versions===1)){
    saveFailures++;
    throw Error('storage');
  }
  return writeOperationState(store,fields);
};
require('../'+require('../package.json').main);

async function checkHiddenCDP(){
  const prefs=remote.windowSecurityPreferences({packaged:true,purpose:'list'});
  assert.equal(prefs.devTools,false);
  const hidden=new BrowserWindow({show:false,webPreferences:{
    ...prefs,
    partition:'sns-smoke-cdp-'+require('node:crypto').randomUUID()
  }});
  const wc=hidden.webContents,dbg=wc.debugger;
  const file=path.join(fixture,'cdp-response.json');
  const payload={statusCode:0,itemList:[],hasMore:false};
  const finished=Promise.withResolvers();
  let requestId,timer,realFile;
  const realpath=fs.realpathSync.native || fs.realpathSync;
  const sameFile=href=>{
    try{return Boolean(realFile && href?.startsWith('file://') && realpath(require('node:url').fileURLToPath(href))===realFile);}
    catch{return false;}
  };
  const onMessage=(_event,method,p)=>{
    if(method==='Network.responseReceived' && sameFile(p.response?.url))requestId=p.requestId;
    if(method==='Network.loadingFinished' && requestId && p.requestId===requestId)finished.resolve(requestId);
  };
  try{
    fs.writeFileSync(file,JSON.stringify(payload),{mode:0o600,flag:'wx'});
    realFile=realpath(file);
    await hidden.loadURL('about:blank');
    assert.equal(hidden.isVisible(),false);
    dbg.attach('1.3');
    assert.ok(dbg.isAttached());
    dbg.on('message',onMessage);
    await dbg.sendCommand('Network.enable',tiktok.networkBuffers);
    timer=setTimeout(()=>finished.resolve(null),10000);
    await hidden.loadFile(realFile);
    assert.ok(await finished.promise);
    const body=await dbg.sendCommand('Network.getResponseBody',{requestId});
    const {createWorkBudget}=require('../src/main/sns/workBudget');
    assert.deepEqual(JSON.parse(tiktok.decodedBody(body,createWorkBudget())),payload);
    // This reserved host must be stopped by the session policy, before DNS.
    await assert.rejects(wc.session.fetch('https://offline.invalid/probe'),/ERR_BLOCKED_BY_CLIENT/);
    assert.equal(wc.isDevToolsOpened(),false);
  }finally{
    clearTimeout(timer);
    dbg.removeListener('message',onMessage);
    if(dbg.isAttached())dbg.detach();
    assert.equal(dbg.isAttached(),false);
    hidden.destroy();
  }
}

function assertContrast({color,background}){
  function luminance(rgb){
    assert.match(rgb,/^rgb\(\d+, \d+, \d+\)$/);
    const channels=rgb.match(/\d+/g).map(n=>Number(n)/255)
      .map(c=>c<=0.04045?c/12.92:((c+0.055)/1.055)**2.4);
    return channels[0]*0.2126+channels[1]*0.7152+channels[2]*0.0722;
  }
  const [light,dark]=[luminance(color),luminance(background)].sort((a,b)=>b-a);
  assert.ok((light+0.05)/(dark+0.05)>=4.5);
}

app.whenReady().then(async()=>{
  const win=BrowserWindow.getAllWindows()[0];
  async function until(script,ms=15000) {
    step++;
    const end=Date.now()+ms;
    while(!finishing && Date.now()<end){
      try{if(await win.webContents.executeJavaScript(script))return;}catch{}
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    throw Error('timeout');
  }
  const exec=script=>win.webContents.executeJavaScript(script);
  async function checkAccountSelection(expected){
    const selection=await exec(`(() => {
      const rows=[...document.querySelectorAll('#targets .account-row')];
      const selected=rows.filter(row=>row.matches('[aria-pressed=true],[aria-selected=true]'));
      const keys=selector=>[...document.querySelectorAll('#targets '+selector)]
        .map(button=>button.closest('[data-focus-row]')?.dataset.focusRow);
      return {
        selected:selected.map(row=>row.dataset.focusRow),
        edit:keys('[data-action=edit]'),remove:keys('[data-action=remove]'),
        update:[...document.querySelectorAll('[data-account-update]')].map(b=>b.dataset.accountUpdate),
        retry:[...document.querySelectorAll('[data-account-retry]')].map(b=>b.dataset.accountRetry)
      };
    })()`);
    const keys=expected?[expected]:[];
    assert.deepEqual(selection,{selected:keys,edit:keys,remove:keys,update:keys,retry:keys});
    if(!expected)return;
    const symbol={X:'#ic-plat-x',IG:'#ic-plat-ig',TikTok:'#ic-plat-tiktok'}[expected.split(':')[0]];
    const icons=await exec(`[...document.querySelectorAll('.account-row.is-selected .avatar-wrap, #account-detail .avatar-wrap')].map(avatar=>{
      const icon=avatar.querySelector('svg');
      const box=avatar.getBoundingClientRect(),mark=icon.getBoundingClientRect();
      return {
        symbols:[...avatar.querySelectorAll('use')].map(use=>use.getAttribute('href')),
        text:avatar.textContent.trim(),
        aligned:avatar.closest('#account-detail') && innerWidth<=980 ? box.width===0 :
          mark.width>box.width/2 && Math.abs(mark.left+mark.right-box.left-box.right)<2 &&
            Math.abs(mark.top+mark.bottom-box.top-box.bottom)<2
      };
    })`);
    const expectedIcon={symbols:[symbol],text:'',aligned:true};
    assert.deepEqual(icons,[expectedIcon,expectedIcon]);
  }
  const key=(keyCode,modifiers=[])=>{
    const events=keyCode==='Enter'?[['keyDown','Enter'],['char','\r'],['keyUp','Enter']]:[['keyDown',keyCode],['keyUp',keyCode]];
    for(const [type,code] of events)win.webContents.sendInputEvent({type,keyCode:code,modifiers});
  };
  async function checkDialog(selector){
    const expected=await exec(`(() => {
      const d=document.querySelector(${JSON.stringify(selector)});
      return d.open && document.getElementById(d.getAttribute('aria-labelledby'))?.textContent.trim();
    })()`);
    assert.ok(expected);
    const dbg=win.webContents.debugger;
    dbg.attach('1.3');
    try{
      const {root}=await dbg.sendCommand('DOM.getDocument');
      const {nodeId}=await dbg.sendCommand('DOM.querySelector',{nodeId:root.nodeId,selector});
      const {nodes}=await dbg.sendCommand('Accessibility.getPartialAXTree',{nodeId,fetchRelatives:false});
      assert.ok(nodes.some(node=>node.role?.value==='dialog' && node.name?.value===expected));
    }finally{dbg.detach();}
  }
  async function checkPicker(id,hint){
    assert.equal(await exec(`(() => {
      const field=document.getElementById('${id}'),picker=document.getElementById('${id}-picker');
      const value=field.value,help=document.getElementById('${hint}');
      picker.showPicker=()=>{throw Error('unavailable');};
      try{
        picker.previousElementSibling.click();
        return field===document.activeElement && field.value===value && !help.hidden &&
          help.textContent.includes('DD/MM/YYYY') && field.getAttribute('aria-describedby').includes(help.id);
      }finally{delete picker.showPicker;}
    })()`),true);
  }
  async function language(code){
    await exec(`(() => {
      const select=document.getElementById('language');
      select.value='${code}';
      select.dispatchEvent(new Event('change'));
    })()`);
    await until('document.documentElement.lang==='+JSON.stringify(code));
  }
  async function point(selector){
    const pos=await exec(`(() => {
      const node=document.querySelector(${JSON.stringify(selector)});
      node.scrollIntoView({block:'center'});
      const {x,y,width,height}=node.getBoundingClientRect();
      return {x:Math.round(x+width/2),y:Math.round(y+height/2)};
    })()`);
    win.webContents.sendInputEvent({type:'mouseMove',...pos});
    await until('document.querySelector('+JSON.stringify(selector)+').matches(":hover")');
    return pos;
  }
  async function styles(selector,text=selector){
    return exec(`(async()=>{
      const el=document.querySelector(${JSON.stringify(selector)});
      await new Promise(resolve=>requestAnimationFrame(resolve));
      await Promise.all(el.getAnimations().map(animation=>animation.finished));
      const s=getComputedStyle(el);
      return {background:s.backgroundColor,color:getComputedStyle(document.querySelector(${JSON.stringify(text)})).color,
        shadow:s.boxShadow,border:s.borderTopColor,opacity:s.opacity,outline:s.outlineStyle};
    })()`);
  }
  async function checkPrimary(){
    app.focus({steal:true});
    win.show();
    win.focus();
    await until('document.hasFocus()');
    win.webContents.sendInputEvent({type:'mouseMove',x:10,y:110});
    await until('!document.querySelector("#update-all").matches(":hover")');
    const normal=await styles('#update-all');
    assert.equal(normal.background,'rgb(255, 0, 127)');
    assert.equal(normal.color,'rgb(17, 17, 27)');
    assertContrast(normal);
    assert.equal((await styles('#backup-post-submit')).opacity,'0.5');
    await exec('document.querySelector("#add").focus()');
    key('Tab');
    await until('document.activeElement.matches("#update-all:focus-visible")');
    assert.equal((await styles('#update-all')).outline,'solid');
    const pos=await point('#update-all');
    const hover=await styles('#update-all');
    assert.equal(hover.background,'rgb(255, 51, 152)');
    assertContrast(hover);
    win.webContents.sendInputEvent({type:'mouseDown',button:'left',clickCount:1,...pos});
    try{
      await until('document.querySelector("#update-all").matches(":active")');
      const pressed=await styles('#update-all');
      assertContrast(pressed);
      assert.equal(pressed.background,normal.background);
      assert.match(pressed.shadow,/inset/);
    }finally{
      // Release outside the button so this probe cannot dispatch a backup.
      win.webContents.sendInputEvent({type:'mouseMove',x:10,y:110,modifiers:['leftButtonDown']});
      win.webContents.sendInputEvent({type:'mouseUp',button:'left',clickCount:1,x:10,y:110});
    }
    assert.equal(await exec('sns.invoke("state").then(s=>s.job)'),null);
  }
  try{
    stage='cdp';
    await checkHiddenCDP();
    console.log('SNS smoke cdp passed');
    stage='startup';
    await until('!!window.sns && document.getElementById("root")?.textContent.includes("SNSDownloader")');
    assert.equal(await exec('typeof require'),'undefined');
    const titlebar=await exec(`(() => {
      const header=document.querySelector('header');
      const spacer=document.createElement('div');
      spacer.style.height='200vh';
      document.querySelector('main').append(spacer);
      try {
        window.scrollTo(0,400);
        const tab=document.querySelector('nav button');
        const rect=tab.getBoundingClientRect();
        return {
          scroll:window.scrollY,
          top:header.getBoundingClientRect().top,
          drag:getComputedStyle(header).getPropertyValue('-webkit-app-region'),
          tabRegion:getComputedStyle(tab.closest('nav')).getPropertyValue('-webkit-app-region'),
          languageRegion:getComputedStyle(document.querySelector('#language')).getPropertyValue('-webkit-app-region'),
          tabVisible:document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2)===tab
        };
      } finally {
        spacer.remove();
        window.scrollTo(0,0);
      }
    })()`);
    assert.equal(titlebar.scroll,400);
    assert.equal(titlebar.top,0,'The draggable titlebar must remain at the top when content scrolls');
    assert.equal(titlebar.drag,'drag');
    assert.equal(titlebar.tabRegion,'no-drag');
    assert.equal(titlebar.languageRegion,'no-drag');
    assert.equal(titlebar.tabVisible,true);
    assert.equal(await exec('getComputedStyle(document.querySelector("header")).paddingLeft'),'104px');
    assert.equal(await exec('getComputedStyle(document.documentElement).backgroundColor'),'rgb(30, 30, 46)');
    await exec(`document.querySelector('#add').click();
      document.querySelector('#handle').value='Boss';
      document.querySelector('#account-form').elements.range.value='since';
      document.querySelector('#account-form').dispatchEvent(new Event('change'));
      document.querySelector('#since').value='27/08/2024';`);
    await checkDialog('#account-dialog');
    await checkPicker('since','account-date-hint');
    await exec('document.querySelector("#account-form").requestSubmit()');
    await until('document.querySelector("#targets").textContent.includes("@Boss")');
    const addedAccount=(await exec("sns.invoke('state')")).accounts[0];
    assert.equal(addedAccount.result,undefined);
    await checkAccountSelection(addedAccount.key);
    await exec('document.querySelector("[data-platform=IG]").click()');
    await checkAccountSelection(null);
    assert.equal(await exec('document.querySelector("#report")'),null);
    await exec(`document.querySelector('[data-platform=""]').click()`);
    await checkAccountSelection(addedAccount.key);
    await checkPrimary();
    await exec('document.querySelector("#targets [data-action=edit]").focus()');
    await language('en');
    assert.equal(await exec('document.activeElement===document.querySelector("#targets [data-action=edit]")'),true);
    await exec('document.activeElement.click()');
    await checkDialog('#account-dialog');
    await exec('document.querySelector("#account-form").requestSubmit()');
    await until('!document.querySelector("#account-dialog").open');
    await exec('document.querySelector("#targets [data-action=remove]").focus();document.activeElement.click()');
    await checkDialog('#remove-dialog');
    await language('zh-Hant');
    assert.equal(await exec('document.activeElement.closest("dialog")?.id'),'remove-dialog');
    key('Escape');
    await until('document.activeElement===document.querySelector("#targets [data-action=remove]")');
    stage='login';
    const cookieFile=path.join(fixture,'fake-cookies.txt');
    safeStorage.isEncryptionAvailable=()=>true;
    // Until the signed fixtures are installed, test anonymous verification.
    safeStorage.decryptString=()=>{throw Error('fixture unavailable');};
    safeStorage.getSelectedStorageBackend=()=>undefined;
    const stateFile=path.join(fixture,'sns-settings.json');
    dialog.showOpenDialog=async()=>({canceled:false,filePaths:[cookieFile]});
    await exec('document.querySelector("[data-tab=settings]").click()');
    await until('document.querySelector("#logins section button")?.textContent==="貼上 X 登入資料"');
    for(const section of ['storage','logins']){
      await exec(`document.querySelector('[data-settings-target=settings-${section}-section]').click()`);
      assert.equal(await exec('document.activeElement.id'),'settings-'+section+'-heading');
      assert.equal(await exec('document.querySelector("[data-settings-target][aria-current=true]").dataset.settingsTarget'),
        'settings-'+section+'-section');
    }
    assert.deepEqual(await exec(`['check','clear'].map(action=>
      document.querySelector('#logins [data-focus-row=TikTok] [data-action='+action+']').disabled)`),[false,true]);
    await exec('document.querySelector("#logins [data-focus-row=X] [data-action=login]").focus()');
    await language('ja');
    assert.equal(await exec('document.activeElement===document.querySelector("#logins [data-focus-row=X] [data-action=login]")'),true);
    await language('zh-Hant');
    assert.ok(!(await exec('document.querySelector("#logins section").textContent')).includes('匯入 X Cookie'));
    const showPaste='[...document.querySelectorAll("#logins section:first-child button")].find(b=>b.textContent==="貼上 X 登入資料").click()';
    await exec(showPaste);
    await checkDialog('#x-paste-dialog');
    assert.equal(await exec('document.querySelectorAll("#x-paste-dialog input[type=password]").length'),2);
    const cleared='![...document.querySelectorAll("#x-paste-dialog input")].some(input=>input.value)';
    // Reopen and trigger validation in the same task, before the previous close event runs.
    assert.equal(await exec(`new Promise(resolve=>{
      const dialog=document.querySelector('#x-paste-dialog'),notice=document.querySelector('#x-paste-error');
      dialog.addEventListener('close',()=>resolve(dialog.open && !notice.hidden),{once:true});
      document.querySelector('#x-paste-cancel').click();
      ${showPaste};
      for(const input of dialog.querySelectorAll('input'))input.value='x'.repeat(4097);
      document.querySelector('#x-paste-form').requestSubmit();
      if(notice.hidden)throw Error('invalid setup');
    })`),true);
    await exec('document.querySelector("#x-auth-token").value="fixture-cancel";document.querySelector("#x-csrf-token").value="fixture-cancel";document.querySelector("#x-paste-cancel").click();');
    await until(cleared);
    await exec(showPaste);
    const submitPaste=(auth,csrf)=>exec(
      'document.querySelector("#x-auth-token").value='+JSON.stringify(auth)+';'+
      'document.querySelector("#x-csrf-token").value='+JSON.stringify(csrf)+';document.querySelector("#x-paste-form").requestSubmit();'
    );
    await submitPaste('bad value','fixture-csrf');
    await until('!document.querySelector("#x-paste-error").hidden');
    await until(cleared);
    assert.equal(JSON.parse(fs.readFileSync(stateFile)).credentials?.X,undefined);
    const pasteBlob=Buffer.from('opaque-paste-fixture');
    safeStorage.encryptString=jar=>{
      assert.match(jar,/auth_token\tfixture-paste/);
      assert.match(jar,/ct0\tfixture-csrf/);
      return pasteBlob;
    };
    await submitPaste('fixture-paste','fixture-csrf');
    await until('!document.querySelector("#x-paste-dialog").open && '+cleared);
    await until('sns.invoke("state").then(s=>s.login.X==="authenticated-access" && !s.job && !s.accounts[0]?.result)');
    assert.equal(viewerChecks,1);
    await exec('sns.invoke("save-account","TikTok","sample")');
    await exec('sns.invoke("check-login","TikTok")');
    await until('sns.invoke("state").then(s=>s.login.TikTok==="public-access" && !s.job && !s.accounts[1]?.result)');
    await until('document.querySelector("#logins section:last-child p")?.textContent==="公開貼文可以讀取，登入狀態尚未確認。"');
    assert.equal(await exec('document.querySelector("#logins section:last-child p").matches(".warning,.success")'),false);
    assert.equal(JSON.parse(fs.readFileSync(stateFile)).credentials.TikTok,undefined);
    assert.deepEqual(await exec(`[...new Set([...document.querySelectorAll('#ic-plat-tiktok path')]
      .map(path=>getComputedStyle(path).stroke))]`),['rgb(137, 220, 235)']);
    await exec(`document.querySelector('[data-tab=accounts]').click();
      document.querySelector('#targets .account-row[data-focus-row="TikTok:sample"]').click()`);
    await checkAccountSelection('TikTok:sample');
    await exec('sns.invoke("remove-account","TikTok:sample")');
    const settings=fs.readFileSync(stateFile,'utf8');
    assert.equal(JSON.parse(settings).credentials.X,pasteBlob.toString('base64'));
    assert.doesNotMatch(settings,/fixture-paste|fixture-csrf/);
    await exec('document.querySelector("[data-tab=accounts]").click()');
    await exec('document.querySelector("#update-all").click()');
    await until('sns.invoke("state").then(s=>!s.job && s.accounts[0]?.result?.phase==="partial" && s.accounts[0].result.reasons.includes("x-date-unverified"))');
    const archiveFile=path.join(fixture,'SNSDownloader','X','Boss','2024','08','2024-08-27_210800__1828419307900149793','index.md');
    assert.match(fs.readFileSync(archiveFile,'utf8'),/初次備份/);
    await until('!document.querySelector("#update-all").disabled');
    fs.writeFileSync(sample,row('修訂後嘅文字'));
    rejectTerminal=true;
    await exec('document.querySelector("#update-all").click()');
    await until('!document.getElementById("save-warning").hidden && !document.getElementById("retry-save").hidden');
    assert.ok(saveFailures>0);
    assert.equal(await exec('sns.invoke("state").then(s=>s.operation.kind)'),'storage-error');
    assert.equal(await exec('document.getElementById("update-all").disabled'),true);
    assert.match(await exec('document.getElementById("save-message").textContent'),/尚未儲存/);
    const beforeRetry=enumerations;
    rejectTerminal=false;
    await exec('document.getElementById("retry-save").click()');
    await until('document.getElementById("save-warning").hidden && !document.getElementById("update-all").disabled');
    await until('sns.invoke("state").then(s=>!s.job && s.accounts[0]?.result?.counts.versions===1)');
    assert.equal(enumerations,beforeRetry);
    assert.equal(JSON.parse(fs.readFileSync(stateFile)).operationV1,null);
    const {archive}=require('../src/main/sns/archive');
    const png=require('../tests/sns-fixtures').png();
    await archive({platform:'X',account:'Boss',accountId:'99',id:'123',date:'2024-08-26T00:00:00Z',text:'圖片樣本\n'+'長貼文內容\n'.repeat(120),kind:'post',
      media:[{id:'a',type:'image',order:1,alt:'原始圖片 ALT',altState:'present'},
        {id:'b',type:'image',order:2,altState:'unknown'}]},{
      root:path.join(fixture,'SNSDownloader'),signal:new AbortController().signal,
      transfer:async (_media,file)=>{
        fs.writeFileSync(file,png);
        return {ext:'png',quality:'best',width:1,height:1};
      }
    });
    await require('../tests/sns-fixtures').seedLibrarySamples(path.join(fixture,'SNSDownloader'));
    stage='library';
    const settled=()=>until('document.querySelector("#library-grid").getAttribute("aria-busy")==="false"');
    const cards=()=>exec('[...document.querySelectorAll("#library-grid .post-card")].map(card=>card.textContent)');
    const order=async (...texts)=>{
      await settled();
      const shown=await cards();
      assert.equal(shown.length,texts.length);
      shown.forEach((card,index)=>assert.ok(card.includes(texts[index]),card));
    };
    const filter=async(id,value)=>{await exec(`(() => {
      const input=document.getElementById(${JSON.stringify(id)});
      if(input.type==='checkbox')input.checked=${JSON.stringify(value)};
      else input.value=${JSON.stringify(value)};
      input.dispatchEvent(new Event('input',{bubbles:true}));
    })()`);
    await settled();};
    const count=async n=>{await settled();assert.equal(await exec('document.querySelector("#library-result").textContent'),'符合 '+n+' 篇貼文');};
    const openCard=()=>exec('document.querySelector("#library-grid .post-card").click()');
    const closeCard=()=>exec('document.querySelector("#close-post").click()');

    const damaged=path.join(fixture,'SNSDownloader','X','SyntheticCorrupt','2024','01','broken');
    fs.mkdirSync(damaged,{recursive:true});
    fs.writeFileSync(path.join(damaged,'metadata.json'),'{',{flag:'wx'});
    await exec('document.querySelector("[data-tab=library]").click()');
    await until('document.querySelector("#library-result").textContent.includes("6 篇貼文")');
    await until('!document.querySelector("#library-issues").hidden');
    const warning=await exec('document.querySelector("#library-issues").textContent');
    assert.match(warning,/記錄損壞 1/);
    assert.doesNotMatch(warning,/SyntheticCorrupt|metadata\.json|archive-inconsistent/);
    fs.rmSync(damaged,{recursive:true});
    await exec('document.querySelector("#reload-library").click()');
    await settled();
    await until('document.querySelector("#library-issues").textContent.includes("記錄損壞 0")');
    assert.match(await exec('document.querySelector("#library-issues").textContent'),/缺少檔案 2/);
    assert.deepEqual(await exec(`['from','to','since','until'].map(id=>document.getElementById(id).placeholder)`),
      Array(4).fill('DD/MM/YYYY'));
    await order('跨午夜混合媒體','最後一秒影片','修訂後嘅文字','圖片樣本','無日期純文字','媒體資料未取得');
    await point('#library-grid .post-card');
    const hovered=await styles('#library-grid .post-card','#library-grid .post-card-meta');
    assert.equal(hovered.color,'rgb(205, 214, 244)');
    assertContrast(hovered);
    assert.match((await cards())[3],/ALT 未核實/);
    assert.match((await cards())[5],/媒體缺失/);
    assert.doesNotMatch((await cards())[5],/純文字/);
    await until('Array.from(document.querySelectorAll("#library-grid img")).some(img=>img.naturalWidth===1)');
    await filter('library-sort','oldest');
    await order('圖片樣本','修訂後嘅文字','最後一秒影片','跨午夜混合媒體','無日期純文字','媒體資料未取得');

    await filter('library-platform','IG');
    const accounts=await exec('[...document.querySelector("#library-account").options].map(({value,text})=>({value,text}))');
    assert.deepEqual(accounts.map(option=>option.text),['全部帳號','@Boss','@NoDate']);
    await filter('library-account',accounts[1].value);
    await order('跨午夜混合媒體');
    await filter('library-platform','X');
    assert.equal(await exec('document.querySelector("#library-account").value'),'');
    await order('圖片樣本','修訂後嘅文字','媒體資料未取得');
    await filter('library-image',false);
    await filter('library-video',false);
    await order('修訂後嘅文字');

    await exec('document.querySelector("#reset-filters").click()');
    await filter('from','31/02/2024');
    await count(0);
    assert.match(await exec('document.querySelector("#library-empty").textContent'),/DD\/MM\/YYYY/);
    await filter('from','27/08/2024');
    await filter('to','27/08/2024');
    await order('最後一秒影片','修訂後嘅文字');
    await checkPicker('to','library-date-hint');
    assert.equal(await exec(`(() => {
      const picker=document.querySelector('#to-picker');
      let selected;
      picker.showPicker=()=>{ selected=picker.value; };
      try{
        picker.previousElementSibling.click();
        return selected;
      }finally{ delete picker.showPicker; }
    })()`),'2024-08-27');
    await filter('to-picker','2024-08-28');
    assert.equal(await exec('document.querySelector("#to").value'),'28/08/2024');
    await order('跨午夜混合媒體','最後一秒影片','修訂後嘅文字');
    await filter('library-text',false);
    await order('跨午夜混合媒體','最後一秒影片');
    await filter('has-alt',true);
    await order('跨午夜混合媒體');
    await count(1);
    await filter('library-image',false);
    await filter('has-alt',false);
    await order('跨午夜混合媒體','最後一秒影片');
    await filter('library-video',false);
    await count(0);
    await exec('document.querySelector("#reset-filters").click()');
    await count(6);
    await filter('search','修訂後嘅文字');
    await count(1);
    await openCard();
    await until('document.querySelector("#post-dialog").open && document.querySelector("#post").textContent.includes("修訂後嘅文字")');
    await exec(`const v=document.querySelector('#post select');v.focus();v.value='0';v.dispatchEvent(new Event('change'))`);
    await until('document.querySelector("#post").textContent.includes("初次備份")');
    assert.equal(await exec('document.activeElement===document.querySelector("#post select")'),true);
    await closeCard();
    await until('!document.querySelector("#post-dialog").open && document.activeElement.classList.contains("post-card")');
    await filter('search','原始圖片 ALT');
    await order('圖片樣本');
    await openCard();
    await until('document.querySelector("#post img")?.naturalWidth===1 && document.querySelector("#post .alt")?.textContent==="原始圖片 ALT"');
    await checkDialog('#post-dialog');
    const href=await exec('document.querySelector("#post img").src');
    assert.match(href,/^sns-media:\/\/archive\/[a-f0-9]+$/);
    const partial=await win.webContents.session.fetch(href,{headers:{Range:'bytes=0-7'}});
    assert.equal(partial.status,206);
    assert.equal(partial.headers.get('content-range'),'bytes 0-7/'+png.length);
    assert.deepEqual(Buffer.from(await partial.arrayBuffer()),png.subarray(0,8));
    const exportDir=path.join(fixture,'export');
    fs.mkdirSync(exportDir);
    const previousDialog=dialog.showOpenDialog;
    dialog.showOpenDialog=async()=>({canceled:false,filePaths:[exportDir]});
    try{
      await exec('sns.invoke("copy",document.querySelector("#library-grid .post-card").dataset.postId,true)');
      const names=fs.readdirSync(exportDir);
      assert.equal(names.length,1);
      const exported=path.join(exportDir,names[0]);
      const data=JSON.parse(fs.readFileSync(path.join(exported,'metadata.json')));
      assert.equal(data.id,'123');
      assert.equal(data.markdownVersion,2);
      assert.ok(fs.readFileSync(path.join(exported,'index.md'),'utf8').includes('圖片樣本'));
      for(const item of data.media)assert.deepEqual(fs.readFileSync(path.join(exported,item.file)),png);
    }finally{dialog.showOpenDialog=previousDialog;}
    assert.equal(await exec('document.querySelectorAll("#post img").length'),2);
    assert.doesNotMatch(await exec('document.querySelector("#post").textContent'),/ALT 未能確認/);
    const bottomButton=await exec(`(() => {
      const dialog=document.querySelector('#post-dialog');
      const post=document.querySelector('#post');
      const button=document.querySelector('#close-post');
      const scroller=post.scrollHeight>post.clientHeight?post:dialog;
      const start=button.getBoundingClientRect().top;
      const distance=scroller.scrollHeight-scroller.clientHeight;
      return [0.5,1].map(fraction=>{
        scroller.scrollTop=Math.floor(distance*fraction);
        const rect=button.getBoundingClientRect();
        return {
          scroll:scroller.scrollTop,
          shift:rect.top-start,
          clickable:document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2)===button
        };
      });
    })()`);
    for(const position of bottomButton){
      assert.ok(position.scroll>400,'The post must scroll before checking the return button');
      assert.equal(position.shift,0,'The return button must stay in the same position while scrolling');
      assert.equal(position.clickable,true,'The return button must be clickable while scrolling');
    }
    await closeCard();
    await until('!document.querySelector("#post-dialog").open && document.activeElement.classList.contains("post-card")');
    assert.equal(await exec('document.querySelector("#search").value'),'原始圖片 ALT');
    await order('圖片樣本');
    await filter('search','查無此字');
    await count(0);
    assert.match(await exec('document.querySelector("#library-empty").textContent'),/找不到/);
    await exec('document.querySelector("#reset-filters").click()');
    console.log('SNS library: mixed archives, filters, counts, sort, previews and details passed.');

    for(const storyPost of [
      {platform:'IG',account:'Boss',accountId:'124',id:'128',kind:'story',
        date:'2024-08-29T10:00:00Z',text:'精選動態影片',
        url:'https://www.instagram.com/stories/Boss/128/',
        memberships:[{id:'h1',title:'精選集'}],
        media:[{id:'sa',type:'video',order:1}]},
      {platform:'IG',account:'Boss',accountId:'124',id:'129',kind:'post',
        date:'2024-08-28T10:00:00Z',text:'舊版連結動態',
        url:'https://www.instagram.com/stories/Boss/129/',
        media:[{id:'sb',type:'image',order:1}]}
    ]){
      await archive(storyPost,{
        root:path.join(fixture,'SNSDownloader'),signal:new AbortController().signal,
        transfer:async (media,file)=>{
          if(media.type==='video')throw new Error('fixture video unavailable');
          fs.writeFileSync(file,png);
          return {ext:'png',quality:'best',width:1,height:1};
        }
      });
    }
    await exec('document.querySelector("#reload-library").click()');
    await until('document.querySelector("#library-result").textContent.includes("8 篇貼文")');
    const layout=await exec(`(() => {
      const cards=[...document.querySelectorAll('#library-grid .post-card')];
      const rows=new Map();
      for(const card of cards)rows.set(card.offsetTop,(rows.get(card.offsetTop)||0)+1);
      return {width:innerWidth,counts:[...rows.values()]};
    })()`);
    if(layout.width===1280)assert.deepEqual(layout.counts,[4,4]);
    assert.equal(await exec('document.querySelector("#library-story")?.checked'),true);
    await filter('library-image',false);
    await filter('library-video',false);
    await filter('library-text',false);
    await order('精選動態影片','舊版連結動態');
    assert.equal(await exec('document.querySelectorAll("#library-grid .post-card-story").length'),2);
    await openCard();
    await until('document.querySelector("#post-dialog").open && document.querySelector("#post").textContent.includes("Story") && document.querySelector("#post").textContent.includes("精選集")');
    await closeCard();
    await exec('document.querySelector("#reset-filters").click()');
    await count(8);
    await filter('library-story',false);
    await order('跨午夜混合媒體','最後一秒影片','修訂後嘅文字','圖片樣本','無日期純文字');
    await exec('document.querySelector("#reset-filters").click()');
    assert.equal(await exec('document.querySelector("#library-story").checked'),true);
    await count(8);
    console.log('SNS library: IG Stories category filter, badge and detail label passed.');

    const disposablePosts=[];
    for(const item of [
      {platform:'X',account:'TrashTest',accountId:'301',id:'9001',kind:'post',date:'2024-09-01T10:00:00Z',text:'刪除樣本一',media:[]},
      {platform:'IG',account:'TrashTest',accountId:'302',id:'9002',kind:'story',date:'2024-09-02T10:00:00Z',text:'刪除樣本二',url:'https://www.instagram.com/stories/TrashTest/9002/',media:[]},
      {platform:'TikTok',account:'TrashTest',accountId:'303',id:'9003',kind:'post',date:'2024-09-03T10:00:00Z',text:'刪除樣本三',media:[]}
    ]){
      const saved=await archive(item,{root:path.join(fixture,'SNSDownloader'),signal:new AbortController().signal});
      disposablePosts.push(saved.record);
    }
    await exec('document.querySelector("#reload-library").click()');
    await until('document.querySelector("#library-result").textContent.includes("11 篇貼文")');
    const origTrashItem=shell.trashItem;
    stage='deletion';
    const trash=require('../tests/sns-fixtures').createSmokeTrash(fixture);
    const trashedFolders=trash.folders;
    shell.trashItem=targetFolder=>trash.trashItem(targetFolder);
    try{
      await filter('search','刪除樣本');
      await count(3);
      await exec('document.querySelector("#toggle-select-posts").click()');
      await until('!document.querySelector("#library-selection-bar").hidden');
      assert.equal(await exec('document.querySelectorAll("#library-grid .post-card-check").length'),3);
      await exec('document.querySelector("#select-all-posts").click()');
      assert.equal(await exec('document.querySelectorAll(".post-card.is-selected").length'),3);
      // Hover changes the border, but the selection ring must stay visible.
      await point('.post-card.is-selected');
      assert.match((await styles('.post-card.is-selected')).shadow,/rgb\(255, 0, 127\)/);
      win.webContents.sendInputEvent({type:'mouseMove',x:10,y:110});
      await until('!document.querySelector(".post-card.is-selected").matches(":hover")');
      const selectedCard=await styles('.post-card.is-selected');
      assert.equal(selectedCard.border,'rgb(255, 0, 127)');
      assertContrast(await styles('.post-card.is-selected .post-card-check'));
      await exec(`(() => {
        document.getElementById('clear-selected-posts').click();
        const cards=document.querySelectorAll('#library-grid .post-card');
        cards[0].click();
        cards[2].dispatchEvent(new MouseEvent('click',{bubbles:true,shiftKey:true}));
      })()`);
      assert.equal(await exec('document.querySelectorAll(".post-card.is-selected").length'),3);
      await exec('document.getElementById("clear-selected-posts").click()');
      assert.equal(await exec('document.querySelectorAll(".post-card.is-selected").length'),0);
      await exec(`Array.from(document.querySelectorAll('#library-grid .post-card')).filter(c=>c.textContent.includes('刪除樣本一')||c.textContent.includes('刪除樣本二')).forEach(c=>c.click())`);
      await until('document.querySelector("#library-selected-count").textContent.includes("2")');
      // Filtering out one selected post must automatically prune it from selection.
      await filter('search','刪除樣本一');
      await count(1);
      await until('document.querySelector("#library-selected-count").textContent.includes("1")');
      await filter('search','刪除樣本');
      await count(3);
      await exec(`Array.from(document.querySelectorAll('#library-grid .post-card')).find(c=>c.textContent.includes('刪除樣本二')).click()`);
      await until('document.querySelector("#library-selected-count").textContent.includes("2")');
      await assert.rejects(exec('sns.invoke("delete-posts",[document.querySelector("#library-grid .post-card").dataset.postId])'),/selection-expired/);
      // Replay each canceled receipt before another selection can invalidate it.
      for(const method of ['Enter','Escape','click']){
        await exec('document.querySelector("#delete-selected-posts").focus();document.activeElement.click()');
        await until('document.querySelector("#delete-posts-dialog").open && document.querySelector("#delete-posts-title").textContent.includes("2")');
        assert.equal(await exec('document.activeElement.id'),'delete-posts-cancel');
        const receipt=await exec('pendingDelete.receipt');
        if(method==='Escape'){
          await checkDialog('#delete-posts-dialog');
          key('Tab');
          await until('document.activeElement.id==="delete-posts-confirm"');
          key('Tab',['shift']);
          await until('document.activeElement.id==="delete-posts-cancel"');
        }
        if(method==='click')await exec('document.querySelector("#delete-posts-cancel").click()');
        else key(method);
        await until('!document.querySelector("#delete-posts-dialog").open && document.activeElement.id==="delete-selected-posts"');
        await assert.rejects(exec('sns.invoke("delete-posts",'+JSON.stringify(receipt)+')'),/selection-expired/);
        assert.equal(trashedFolders.length,0);
      }
      // Confirm batch delete of 2 posts.
      await exec('document.querySelector("#delete-selected-posts").click()');
      await until('document.querySelector("#delete-posts-dialog").open');
      await exec('document.querySelector("#delete-posts-confirm").click()');
      await until('sns.invoke("state").then(s=>s.operation.kind==="deleting"&&!s.job)');
      await until('document.querySelector("[data-account-retry]").disabled && document.querySelector("[data-account-update]").disabled && document.querySelector("#pause").hidden');
      await assert.rejects(exec('sns.invoke("start",null,false)'),/busy-deleting/);
      await assert.rejects(exec('sns.invoke("backup-post","https://x.com/Boss/status/1")'),/busy-deleting/);
      for(let i=0;!trash.release && i<100;i++)await new Promise(resolve=>setTimeout(resolve,25));
      assert.ok(trash.release);
      trash.release();
      await until('!document.querySelector("#delete-posts-dialog").open && document.querySelector("#library-result").textContent.includes("1 篇貼文")');
      assert.equal(await exec('document.querySelector("#library-selection-bar").hidden'),true);
      assert.equal(trashedFolders.length,2);
      assert.equal(fs.existsSync(disposablePosts[0].folder),false);
      assert.equal(fs.existsSync(disposablePosts[1].folder),false);
      assert.match(await exec('document.querySelector("#notice").textContent'),/2 篇貼文移至垃圾桶/);
      // Delete remaining post from inside post detail dialog.
      await openCard();
      await until('document.querySelector("#post-dialog").open && Boolean(document.querySelector("#post [data-post-delete]"))');
      await exec('document.querySelector("#post [data-post-delete]").click()');
      await until('document.querySelector("#delete-posts-dialog").open');
      await exec('document.querySelector("#delete-posts-confirm").click()');
      await until('!document.querySelector("#delete-posts-dialog").open && !document.querySelector("#post-dialog").open && document.querySelector("#library-result").textContent.includes("0 篇貼文")');
      assert.equal(trashedFolders.length,3);
      assert.equal(fs.existsSync(disposablePosts[2].folder),false);
      assert.match(await exec('document.querySelector("#notice").textContent'),/1 篇貼文移至垃圾桶/);
      // Verify failed trash keeps item intact and surfaces warning.
      await exec('document.querySelector("#reset-filters").click()');
      await count(8);
      trash.fail=true;
      await openCard();
      await until('document.querySelector("#post-dialog").open');
      await exec('document.querySelector("#post [data-post-delete]").click()');
      await until('document.querySelector("#delete-posts-dialog").open');
      await exec('document.querySelector("#delete-posts-confirm").click()');
      await until('!document.querySelector("#delete-posts-dialog").open && document.querySelector("#post-notice.warning")?.getClientRects().length');
      assert.match(await exec('document.querySelector("#post-notice").textContent'),/未能將貼文移至垃圾桶/);
      await closeCard();
      await count(8);
    }finally{
      trash.release?.();
      shell.trashItem=origTrashItem;
    }
    console.log('SNS library: selection mode, batch trash, detail delete and failure guard passed.');

    for(let index=0;index<125;index++){
      await archive({
        platform:'X',account:'Pagination',accountId:'200',id:String(2000+index),kind:'post',
        date:new Date(Date.UTC(2024,9,1,0,index)).toISOString(),
        text:'捲動測試 '+String(index).padStart(3,'0'),media:[]
      },{root:path.join(fixture,'SNSDownloader'),signal:new AbortController().signal});
    }
    await filter('search','捲動測試');
    await exec('document.querySelector("#reload-library").click()');
    stage='pagination';
    await until('document.querySelector("#library-result").textContent.includes("125 篇貼文")',30000);
    assert.equal((await cards()).length,60);
    await exec('window.scrollTo(0, document.documentElement.scrollHeight / 2)');
    await exec('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve())))');
    assert.equal((await cards()).length,60,'Scrolling partway must keep the first batch');

    const scrollToBottom=()=>exec('window.scrollTo(0, document.documentElement.scrollHeight)');
    await exec('document.querySelector("#library-grid .post-card").focus({preventScroll:true})');
    await scrollToBottom();
    await until('document.querySelector("#library-grid").children.length===120');
    assert.equal(await exec('document.activeElement===document.querySelector("#library-grid .post-card")'),true);
    await scrollToBottom();
    await until('document.querySelector("#library-grid").children.length===125');
    const shown=await cards();
    assert.deepEqual(shown.map(card=>card.match(/捲動測試 (\d{3})/)[1]),
      Array.from({length:125},(_,index)=>String(124-index).padStart(3,'0')));
    assert.equal(await exec('document.querySelector("#library-more").hidden'),true);
    await scrollToBottom();
    assert.deepEqual(await cards(),shown);
    await exec('window.scrollTo(0, 0)');
    await filter('library-sort','oldest');
    assert.equal((await cards()).length,60);
    await exec('document.querySelector("#library-more").click()');
    await settled();
    assert.equal((await cards()).length,120);
    assert.match(await exec('document.activeElement.textContent'),/捲動測試 060/);
    stage='language';
    const cardIds=await exec('[...document.querySelectorAll(".post-card")].map(c=>c.dataset.postId)');
    for(const [lang,aria,badge] of [['en','Language','Text Only'],['ja','言語','テキストのみ'],['zh-Hant','語言','純文字']]){
      await exec(`document.querySelector('[data-tab=settings]').click();
        document.querySelector('#language').value=${JSON.stringify(lang)};
        document.querySelector('#language').dispatchEvent(new Event('change'))`);
      await until('document.documentElement.lang==='+JSON.stringify(lang));
      await exec('document.querySelector("[data-tab=library]").click()');
      assert.equal(await exec('document.querySelector("#language").getAttribute("aria-label")'),aria);
      assert.equal(await exec('document.querySelector(".post-card-type").textContent'),badge);
      assert.deepEqual(await exec('[...document.querySelectorAll(".post-card")].map(c=>c.dataset.postId)'),cardIds);
    }
    stage='fallback';
    console.log('SNS library: scroll pagination, end of results and manual continuation passed.');

    await exec(`document.querySelector('[data-tab=accounts]').click()`);
    await until('!document.querySelector("#update-all").disabled');
    fs.writeFileSync(sample+'.blocked','replies');
    fs.writeFileSync(sample,row('公開清單備份'));
    await exec('document.querySelector("#update-all").click()');
    await until('sns.invoke("state").then(s=>!s.job && s.accounts[0]?.result?.phase==="partial" && s.accounts[0]?.result?.reasons.includes("replies-unverified"))');
    assert.match(fs.readFileSync(archiveFile,'utf8'),/公開清單備份/);
    fs.writeFileSync(sample,JSON.stringify([[2,{tweet_id:'1828419307900149793',author:{name:'Boss',id:'99'},
      content:'相片未能擷取',count:1,date:'2024-08-27 13:08:00'}],
    [3,'',{tweet_id:'1828419307900149794',author:{name:'Boss',id:'99'},
      content:'相片下載失敗',description:'相片 ALT',extension:'jpg',date:'2024-08-27 13:09:00'}]]));
    await until('!document.querySelector("#update-all").disabled');
    await exec('document.querySelector("#update-all").click()');
    await until('sns.invoke("state").then(s=>!s.job && s.accounts[0]?.result?.phase==="partial")');
    assert.deepEqual(JSON.parse(fs.readFileSync(stateFile,'utf8')).accounts[0].result.postIssues.sort((a,b)=>a.url.localeCompare(b.url)),[
      {url:'https://x.com/Boss/status/1828419307900149793',failed:0,limited:1},
      {url:'https://x.com/Boss/status/1828419307900149794',failed:1,limited:0}
    ]);
    await until('document.querySelector("[data-account-retry]")?.textContent==="只補缺漏" && !document.querySelector("[data-account-retry]").disabled');
    const firstLink='https://x.com/Boss/status/1828419307900149793';
    await until('document.querySelector("#report")?.textContent.includes('+JSON.stringify(firstLink)+')');
    await checkAccountSelection(addedAccount.key);
    assert.equal(await exec(`(() => {
      const row=document.querySelector('#targets .account-row'),report=document.querySelector('#report');
      return report.closest('[data-focus-row]').dataset.focusRow===row.dataset.focusRow &&
        !row.contains(report) && (innerWidth<1200 || report.getBoundingClientRect().left>=row.getBoundingClientRect().right) &&
        document.querySelector('#targets [data-action=view]').getAttribute('aria-expanded')==='true';
    })()`),true);
    await exec(`document.querySelector('#targets [data-action=view]').focus(); document.activeElement.click();`);
    await until('!document.querySelector("#report") && document.activeElement.matches("[data-action=view][aria-expanded=false]")');
    await exec('document.activeElement.click()');
    await until('document.querySelector("#report")?.textContent.includes('+JSON.stringify(firstLink)+')');
    const videoReport=await exec(`(() => {
      const postIssues=Array.from({length:14},(_,i)=>({url:'fixture-'+i,failed:0,limited:1,savedVideoOnly:true}));
      const result={phase:'partial',counts:{limited:14},reasons:['video-quality-unverified'],postIssues,unlinkedItems:0};
      const panel=renderAccountReport({result});
      return {text:panel.textContent,buttons:panel.querySelectorAll('.report-issue button').length,
        summary:accountOutcome(result),mixed:accountOutcome({...result,reasons:[...result.reasons,'network']})};
    })()`);
    assert.equal(videoReport.summary.title,'畫質待核實');
    assert.match(videoReport.summary.notes[0],/已保存 14 個影片檔/);
    assert.equal(videoReport.mixed.title,'部分完成');
    assert.match(videoReport.text,/畫質待核實（檔）14/);
    assert.equal(videoReport.text.match(/已保存 1 個影片檔/g)?.length,14);
    assert.doesNotMatch(videoReport.text,/未取得原文連結|個項目受限|升級失敗/);
    assert.equal(videoReport.buttons,28);
    const openExternal=shell.openExternal, copyText=clipboard.writeText;
    let opened,copied;
    shell.openExternal=async value=>{opened=value;};
    clipboard.writeText=value=>{copied=value;};
    try{
      await exec("Array.from(document.querySelectorAll('#report button')).find(button=>button.textContent==='開啟原文' && button.parentElement.parentElement.textContent.includes('1828419307900149793')).click()");
      await exec("Array.from(document.querySelectorAll('#report button')).find(button=>button.textContent==='複製連結' && button.parentElement.parentElement.textContent.includes('1828419307900149793')).click()");
      await until('document.querySelector("#report").textContent.includes("已複製連結")');
      assert.equal(opened,firstLink);
      assert.equal(copied,firstLink);
    }finally{
      shell.openExternal=openExternal;
      clipboard.writeText=copyText;
    }
    fs.writeFileSync(sample,row('公開清單備份'));
    await until('!document.querySelector("#update-all").disabled');
    fs.writeFileSync(sample+'.blocked','all');
    await exec('document.querySelector("#update-all").click()');
    // The two archived captions still exist and were verified locally.
    await until('sns.invoke("state").then(s=>!s.job && s.accounts[0].result.phase==="partial" && s.accounts[0].result.reasons.includes("forbidden"))');
    await until('!document.querySelector("#update-all").disabled && document.querySelector("#targets").textContent.includes("部分完成")');
    const retained=JSON.parse(fs.readFileSync(stateFile,'utf8')).accounts[0].result.postIssues;
    assert.deepEqual(retained.map(item=>item.url).sort(),[firstLink,'https://x.com/Boss/status/1828419307900149794']);
    assert.equal(retained.reduce((sum,item)=>sum+item.failed+item.limited,0),2);
    const interrupted=await exec('document.querySelector("#report").textContent');
    assert.match(interrupted,/清單讀取中斷/);
    assert.doesNotMatch(interrupted,/未取得原文連結/);
    await exec('document.querySelector("#targets [data-action=view][aria-expanded=true]").click()');
    assert.equal(await exec('document.querySelector("#report")'),null);
    assert.match(fs.readFileSync(archiveFile,'utf8'),/相片未能擷取/);
    fs.writeFileSync(sample,row('直接備份貼文'));
    clipboard.readText=()=>'https://x.com/Boss/status/1828419307900149793';
    const linkResult=await new Promise(resolve=>{
      dialog.showMessageBox=async (_parent,options)=>{resolve(options);};
      Menu.getApplicationMenu().items.find(item=>item.label==='檔案').submenu.items[1].click();
    });
    assert.equal(linkResult.type,'warning','A known missing image must not disappear on a text-only reread');
    fs.writeFileSync(sample,JSON.stringify([[2,{tweet_id:'1828419307900149795',author:{name:'Boss',id:'99'},
      content:'Partial linked post',date:'2024-08-27 13:10:00'}],[-1,{message:'HTTP 429'}]]));
    let partialDialog;
    dialog.showMessageBox=async (_parent,options)=>{partialDialog=options;};
    await exec("sns.invoke('backup-post','https://x.com/Boss/status/1828419307900149795')");
    assert.equal(partialDialog.type,'warning');
    assert.match(partialDialog.message,/限制請求/);
    assert.match(fs.readFileSync(archiveFile,'utf8'),/直接備份貼文/);
    await assert.rejects(exec("sns.invoke('backup-post','https://example.com/post/1')"),/invalid-post-link/);
    fs.writeFileSync(sample,JSON.stringify([[3,'https://pbs.twimg.com/media/snsfixture.png',{
      tweet_id:'1828419307900149793',author:{name:'Boss',id:'99'},content:'貼上連結備份',
      description:'相片 ALT',extension:'png',width:1,height:1,date:'2024-08-27 13:08:00'
    }]]));
    const fixtureFetch=transport.safeRequest;
    let transfers=0;
    transport.safeRequest=async url=>{
      assert.equal(String(url),'https://pbs.twimg.com/media/snsfixture.png?name=orig');
      transfers++;

      return new Response(png,{headers:{'content-type':'image/png','content-length':String(png.length)}});
    };
    try {
      const submit=async value=>exec(`(() => {
        const input=document.querySelector('#post-link');
        input.value=${JSON.stringify(value)};
        input.dispatchEvent(new Event('input'));
        document.querySelector('#backup-post-submit').click();
      })()`);
      await submit('https://example.com/post/1');
      await until('document.querySelector("#backup-post-error").textContent.includes("請貼上")');
      for(let attempt=0;attempt<2;attempt++){
        await submit(' https://x.com/Boss/status/1828419307900149793?s=20 ');
        await until('!document.querySelector("#backup-post-submit").disabled && sns.invoke("state").then(s=>!s.job)');
      }
      assert.equal(transfers,1,'The second manual backup must skip the saved image');
    }finally{transport.safeRequest=fixtureFetch;}
    assert.match(fs.readFileSync(archiveFile,'utf8'),/貼上連結備份/);
    const linkedRecord=JSON.parse(fs.readFileSync(path.join(path.dirname(archiveFile),'metadata.json'),'utf8'));
    assert.ok(await require('../src/main/sns/archive').verified(path.dirname(archiveFile),linkedRecord.media[0]));
    assert.deepEqual(
      await exec(`[...document.querySelector('#language').options].map(o=>[o.value,o.textContent])`),
      [['zh-Hant','繁體中文'],['en','English'],['ja','日本語']]
    );
    await exec(`(() => { const lang=document.querySelector('#language'); lang.value='en'; lang.dispatchEvent(new Event('change')); })()`);
    await until('document.documentElement.lang==="en"');
    assert.equal(await exec('document.querySelector("[data-tab=accounts]").textContent'),'Accounts');
    assert.equal(await exec('document.querySelector("#add").textContent'),'Add Account');
    assert.equal(await exec('document.querySelector("#backup-post-submit").textContent'),'Back Up Post');
    assert.ok(Menu.getApplicationMenu().items.some(item=>item.label==='File'));
    assert.deepEqual(await exec(`['from','to','since','until'].map(id=>document.getElementById(id).placeholder)`),
      Array(4).fill('DD/MM/YYYY'));
    await exec(`(() => { const lang=document.querySelector('#language'); lang.value='ja'; lang.dispatchEvent(new Event('change')); })()`);
    await until('document.documentElement.lang==="ja"');
    assert.deepEqual(await exec(`['from','to','since','until'].map(id=>document.getElementById(id).placeholder)`),
      Array(4).fill('DD/MM/YYYY'));
    await exec(`document.querySelector('[data-tab=accounts]').click();
      [...document.querySelectorAll('#targets button')].find(b=>b.textContent==='一覧から外す').click();
      document.querySelector('#remove-confirm').click();`);
    await until('sns.invoke("state").then(s=>!s.accounts.length)');
    await until('!document.querySelector("#targets .account-row")');
    await checkAccountSelection(null);
    assert.ok(fs.existsSync(archiveFile));
    stage='instagram';
    const igJar='# Netscape HTTP Cookie File\n'+
      '.instagram.com\tTRUE\t/\tTRUE\t0\tsessionid\tfixture-session\n'+
      '.instagram.com\tTRUE\t/\tTRUE\t0\tcsrftoken\tfixture-csrf\n';
    fs.writeFileSync(cookieFile,igJar,{mode:0o600});
    const igBlob=Buffer.from('opaque-ig-fixture');
    safeStorage.encryptString=()=>igBlob;
    safeStorage.decryptString=blob=>blob.equals(igBlob)?igJar:xJar;
    let igScans=0;
    transport.safeRequest=async (url,options)=>{
      const address=String(url);
      if(address==='https://www.instagram.com/'){
        return new Response('["DTSGInitialData",[],{"token":"fixture-page"}] ["LSD",[],{"token":"fixture-lsd"}] {"IG_USER_EIMU":"987"}');
      }
      if(address==='https://www.instagram.com/api/graphql'){
        igScans++;
        assert.match(options.headers.cookie,/sessionid=fixture-session/);
        const variables=JSON.parse(options.body.get('variables'));
        if(variables.data?.target_user_id){
          return Response.json({data:{fetch__XDTUserDict:{clips_connection:{edges:[
            {node:{media:{pk:'100',code:'Old',user:{pk:'123'},taken_at:1790000000}}}
          ],page_info:{has_next_page:true,end_cursor:'older'}}}}});
        }
        if(variables.user_id){
          return Response.json({data:{highlights:{edges:[],page_info:{has_next_page:false}}}});
        }
        if(Array.isArray(variables.reel_ids)){
          return Response.json({data:{xdt_api__v1__feed__reels_media__connection:{edges:[],page_info:{has_next_page:false}}}});
        }
        return Response.json({data:{xdt_api__v1__feed__user_timeline_graphql_connection:{
          edges:[{node:{pk:'1234567890123456789',code:'Fixture',user:{pk:'123',username:'example'},taken_at:1795000000,
            caption:{text:'IG web fixture'},media_type:1,image_versions2:{candidates:[
              {width:1,height:1,url:'https://scontent.cdninstagram.com/igfixture.png'}
            ]}
          }},{node:{pk:'100',code:'Old',user:{pk:'123',username:'example'},taken_at:1790000000,
            media_type:1,image_versions2:{candidates:[{width:1,height:1,url:'https://scontent.cdninstagram.com/old.png'}]}}}],
          page_info:{has_next_page:true,end_cursor:'older'}
        }}});
      }
      if(address==='https://scontent.cdninstagram.com/igfixture.png'){

        return new Response(png,{headers:{'content-type':'image/png','content-length':String(png.length)}});
      }
      throw new Error('Unexpected fixture request');
    };
    await exec('sns.invoke("save-account","IG","example","2026-11-01")');
    Menu.getApplicationMenu().items.find(item=>item.label==='ファイル').submenu.items[0].submenu.items[0].click();
    await until('sns.invoke("state").then(s=>s.login.IG==="authenticated-access" && !s.job && !s.accounts[0].result)');
    assert.equal(igScans,1);
    assert.equal(JSON.parse(fs.readFileSync(stateFile)).credentials.IG,igBlob.toString('base64'));
    await exec('sns.invoke("start","IG:example",false)');
    await until('sns.invoke("state").then(s=>!s.job && s.accounts[0]?.result?.counts?.added===1)');
    const igResult=await exec('sns.invoke("state")');
    assert.deepEqual(igResult.accounts[0].result.reasons,[]);
    assert.equal(igResult.accounts[0].result.igScan.stop,'date-cutoff');
    assert.equal(igResult.accounts[0].result.igScopes.reels.stop,'date-cutoff');
    assert.equal(igResult.accounts[0].result.counts.limited,0);
    assert.equal(igResult.accounts[0].result.phase,'complete');
    assert.equal(igResult.accounts[0].result.igScopes.story.posts,0);
    assert.equal(igResult.accounts[0].result.igScopes.highlight.posts,0);
    const {scan}=require('../src/main/sns/archive');
    const ig=(await scan(path.join(fixture,'SNSDownloader'))).find(post=>post.platform==='IG');
    assert.equal(ig.text,'IG web fixture');
    assert.ok(ig.media[0].file);
    assert.ok(igScans>=2);
    await assert.rejects(exec("sns.invoke('save-account','X','range_example','2026-11-23',null,'2026-11-22')"),/invalid-date/);
    await assert.rejects(exec("sns.invoke('save-account','X','range_example','2026-11-01',null,'2026-11-31')"),/invalid-date/);
    await assert.rejects(exec("sns.invoke('save-account','X','range_example',null,null,'2026-11-22')"),/invalid-date/);
    await until('!document.querySelector("#add").disabled');
    await exec(`document.querySelector('[data-tab=accounts]').click();
      document.querySelector('#add').click();
      document.querySelector('#handle').value='range_example';
      const rangeForm=document.querySelector('#account-form');
      rangeForm.elements.range.value='between';
      rangeForm.dispatchEvent(new Event('change'));
      document.querySelector('#since').value='22/11/2026';
      document.querySelector('#until').value='31/11/2026';
      rangeForm.requestSubmit();`);
    assert.equal(await exec('document.querySelector("#account-dialog").open'),true);
    assert.match(await exec('document.querySelector("#form-error").textContent'),/DD\/MM\/YYYY/);
    await exec(`document.querySelector('#until').value='22/11/2026';
      rangeForm.requestSubmit();`);
    await until('document.querySelector("#targets").textContent.includes("22/11/2026 – 22/11/2026")');
    const rangeAccount=JSON.parse(fs.readFileSync(stateFile,'utf8')).accounts.find(account=>account.handle==='range_example');
    assert.deepEqual([rangeAccount.since,rangeAccount.until],['2026-11-22','2026-11-22']);
    await checkAccountSelection('X:range_example');
    await exec(`document.querySelector('#targets .account-row[data-focus-row="IG:example"]').click()`);
    await checkAccountSelection('IG:example');
    assert.equal((await exec('sns.invoke("state")')).job,null);
    await exec(`document.querySelector('#targets .account-row[data-focus-row="X:range_example"]').focus()`);
    key('Space');
    await until(`!!document.querySelector('[data-account-update="X:range_example"]')`);
    await checkAccountSelection('X:range_example');
    await exec('document.querySelector("#targets [data-action=edit]").click()');
    assert.deepEqual(await exec(`[rangeForm.elements.range.value,document.querySelector('#since').value,document.querySelector('#until').value]`),
      ['between','22/11/2026','22/11/2026']);
    await exec('document.querySelector("#cancel-form").click()');
    fs.rmSync(sample+'.blocked',{force:true});
    fs.writeFileSync(sample,JSON.stringify(['2026-11-22 16:00:00','2026-11-21 15:59:59','2026-11-21 16:00:00','2026-11-22 15:59:59']
      .map((date,index)=>[2,{tweet_id:String(701+index),author:{name:'range_example',id:'77'},content:'Range fixture '+index,date}])));
    const rangeSearch=sample+'.search.range_example';
    fs.copyFileSync(sample,rangeSearch);
    await exec('sns.invoke("start","X:range_example",false)');
    await until('sns.invoke("state").then(s=>!s.job && s.accounts.find(a=>a.key==="X:range_example")?.result?.phase==="complete")');
    stage='history';
    const rangedPosts=(await scan(path.join(fixture,'SNSDownloader'))).filter(post=>post.account==='range_example');
    assert.deepEqual(rangedPosts.map(post=>post.id).sort(),['703','704']);
    const rangeResult=(await exec('sns.invoke("state")')).accounts.find(a=>a.key==='X:range_example').result;
    assert.equal(rangeResult.counts.added,2);
    assert.equal(rangeResult.counts.skipped,0,'Signed date-range search must not re-save posts a second time');
    assert.equal(rangeResult.counts.failed,0);
    assert.equal(rangeResult.counts.limited,0);
    const retrySelector='[data-account-retry="X:range_example"]';
    const btnRetry='document.querySelector('+JSON.stringify(retrySelector)+')';
    await until(btnRetry+'?.disabled');
    const root=path.join(fixture,'SNSDownloader');
    const outside=(await archive({platform:'X',account:'range_example',accountId:'77',id:'701',kind:'post',
      date:'2026-11-22T16:00:00Z',text:'Previously archived outside the date range',expected:1,media:[]},
      {root,signal:new AbortController().signal})).record;
    const outsideFile=path.join(outside.folder,'metadata.json');
    const outsideBefore=fs.readFileSync(outsideFile);
    const ids=async()=> (await scan(root)).filter(p=>p.accountId==='77').map(p=>p.id).sort();
    const beforeIds=await ids();
    const oldFetch=transport.safeRequest,originalRows=fs.readFileSync(sample);
    let retryTransfers=0,release;
    transport.safeRequest=async url=>{
      retryTransfers++;
      assert.equal(String(url),'https://pbs.twimg.com/media/retry.png?name=orig');
      await new Promise(resolve=>{release=resolve;});
      return new Response(png,{headers:{'content-type':'image/png','content-length':String(png.length)}});
    };
    try{
      await exec('sns.invoke("start","X:range_example",true)');
      await until('sns.invoke("state").then(s=>!s.job)');
      const afterRetry=(await exec('sns.invoke("state")')).accounts.find(a=>a.key==='X:range_example');
      assert.equal(afterRetry.result.reason,'no-retry-items');
      assert.equal(afterRetry.result.counts.limited,0);
      assert.equal(afterRetry.result.success,rangeResult.success);
      assert.deepEqual(fs.readFileSync(outsideFile),outsideBefore);
      assert.deepEqual(await ids(),beforeIds);
      assert.equal(retryTransfers,0);

      await archive({platform:'X',account:'range_example',accountId:'77',id:'707',kind:'post',
        date:'2026-11-22T09:00:00Z',text:'Retry target',expected:1,media:[]},{root});
      const retryRows=JSON.stringify(['707','708'].map(tweet_id=>[3,'https://pbs.twimg.com/media/retry.png',{
        tweet_id,author:{name:'range_example',id:'77'},content:'Retry target',date:'2026-11-22 09:00:00',
        description:'ALT',extension:'png',width:1,height:1,count:1
      }]));
      fs.writeFileSync(sample,retryRows);
      fs.writeFileSync(rangeSearch,retryRows);
      await exec('sns.invoke("retry-index")');
      await until(btnRetry+'?.disabled===false');
      const size=win.getSize();
      win.setSize(820,620);
      for(const [lang,label] of [['en','Retry Missing Items'],['ja','未完了分のみ再試行'],['zh-Hant','只補缺漏']]){
        await exec(`(()=>{const el=document.querySelector('#language');el.value=${JSON.stringify(lang)};el.dispatchEvent(new Event('change'));})()`);
        await until(btnRetry+'.textContent==='+JSON.stringify(label));
        assert.ok(await exec(`(()=>{const b=${btnRetry};return !b.disabled && b.scrollWidth<=b.clientWidth && b.getBoundingClientRect().right<=innerWidth;})()`));
        assert.ok(await exec(`(() => {
          const list=document.querySelector('#accounts-list').getBoundingClientRect();
          const detail=document.querySelector('#account-detail').getBoundingClientRect();
          return list.height>0 && detail.height>0 && list.right<=detail.left &&
            document.documentElement.scrollWidth<=innerWidth;
        })()`));
      }
      win.setSize(...size);
      await exec(btnRetry+'.click()');
      await until('sns.invoke("state").then(s=>s.job?.retry===true && s.job.active==="X:range_example")');
      await until(btnRetry+'.disabled && document.querySelector("#update-all").disabled');
      await assert.rejects(exec('sns.invoke("delete-posts",["untrusted"])'),/busy/);
      for(let i=0;!release && i<100;i++)await new Promise(resolve=>setTimeout(resolve,25));
      assert.ok(release);
      release();
      await until('sns.invoke("state").then(s=>!s.operation.busy)');
      await until(btnRetry+'.disabled && !document.querySelector("#update-all").disabled');
      assert.deepEqual(await ids(),[...beforeIds,'707'].sort());
      assert.equal(retryTransfers,1);
      assert.equal((await scan(root)).find(p=>p.accountId==='77' && p.id==='707').missing,0);
      assert.deepEqual(fs.readFileSync(outsideFile),outsideBefore);
    }finally{
      release?.();
      transport.safeRequest=oldFetch;
      fs.writeFileSync(sample,originalRows);
    }
    await exec("sns.invoke('save-account','X','range_example','2018-09-01','X:range_example','2018-09-30')");
    const changed=(await exec('sns.invoke("state")')).accounts.find(a=>a.key==='X:range_example').result;
    assert.equal(changed.rangeChanged,true);
    assert.equal(changed.success,rangeResult.success);
    fs.rmSync(sample+'.search-url',{force:true});
    fs.writeFileSync(sample+'.timeline-limited','');
    fs.writeFileSync(rangeSearch,JSON.stringify(['2018-08-31 15:59:59','2018-09-30 00:49:56','2018-09-30 16:00:00']
      .map((date,index)=>[2,{tweet_id:String(801+index),author:{name:'range_example',id:'77'},content:'Historical fixture '+index,date}])));
    await exec('sns.invoke("start","X:range_example",false)');
    await until('sns.invoke("state").then(s=>!s.job)');
    assert.equal(fs.existsSync(sample+'.timeline-called'),false,'Signed date search must not start at the profile timeline');
    const searchUrl=new URL(fs.readFileSync(sample+'.search-url','utf8'));
    assert.equal(searchUrl.searchParams.get('q'),'from:range_example since:2018-08-31 until:2018-10-01');
    assert.match(fs.readFileSync(sample+'.search-args','utf8'),/extractor\.twitter\.ratelimit=abort/);
    const historical=(await scan(path.join(fixture,'SNSDownloader'))).filter(post=>post.date?.startsWith('2018'));
    assert.deepEqual(historical.map(post=>post.id),['802']);
    const historicalState=(await exec('sns.invoke("state")')).accounts.find(a=>a.key==='X:range_example');
    assert.equal(historicalState.result.counts.added,1);
    fs.writeFileSync(rangeSearch,'[]');
    await exec('sns.invoke("start","X:range_example",false)');
    await until('sns.invoke("state").then(s=>!s.job)');
    const empty=(await exec('sns.invoke("state")')).accounts.find(a=>a.key==='X:range_example').result;
    assert.equal(empty.phase,'failed');
    assert.ok(empty.reasons.includes('x-date-unverified'));
    assert.equal(empty.success,historicalState.result.success);
    fs.writeFileSync(rangeSearch,JSON.stringify([
      [2,{tweet_id:'804',author:{name:'range_example',id:'77'},content:'Before 429',date:'2018-09-28 00:00:00'}],
      [-1,{error:'AbortExtraction',message:'Rate limit exceeded'}]
    ]));
    await exec('sns.invoke("start","X:range_example",false)');
    const stopDuringCooldown=async(checkPauseAndLang=false)=>{
      await until('sns.invoke("state").then(s=>s.accounts.find(a=>a.key==="X:range_example").result.xHistory?.state==="cooldown" && s.job?.phase==="cooldown" && Boolean(s.job?.cooldownUntil))');
      await until('!document.querySelector("#job").hidden && !document.querySelector("#job-countdown").hidden && /\\d{2}:\\d{2}/.test(document.querySelector("#job-countdown").textContent)');
      const cooldownSnapshot=await exec('sns.invoke("state")');
      assert.equal(cooldownSnapshot.job.phase,'cooldown');
      assert.equal(cooldownSnapshot.job.cooldown?.accountKey,'X:range_example');
      assert.ok(Number.isFinite(Date.parse(cooldownSnapshot.job.cooldownUntil)));
      assert.equal(await exec('/\\d{2}:\\d{2}/.test(document.querySelector("#job-status").textContent)'),false,'Countdown digits must stay outside aria-live #job-status');
      assert.match(await exec('document.querySelector("#job-status").textContent'),/限流|リクエスト制限|rate-limited/);
      if(checkPauseAndLang){
        await exec(`(() => { const lang=document.querySelector('#language'); lang.value='zh-Hant'; lang.dispatchEvent(new Event('change')); })()`);
        await until('document.documentElement.lang==="zh-Hant" && document.querySelector("#job-status").textContent.includes("限流") && /\\d{2}:\\d{2}/.test(document.querySelector("#job-countdown").textContent)');
        // Verify pausing during cooldown shows paused cooldown copy (not "等待目前檔案完成") and preserves countdown.
        await exec('sns.invoke("control","pause")');
        await until('document.querySelector("#job-status").textContent.includes("已暫停") && document.querySelector("#job-status").textContent.includes("冷卻") && !document.querySelector("#job-countdown").hidden');
        assert.equal(await exec('document.querySelector("#job-status").textContent.includes("等待目前檔案完成")'),false);
        await exec('sns.invoke("control","resume")');
        await until('document.querySelector("#job-status").textContent.includes("限流")');
      }
      await exec('sns.invoke("control","stop")');
      await until('sns.invoke("state").then(s=>!s.job)');
    };
    await stopDuringCooldown(true);
    const stoppedAfterRange=(await exec('sns.invoke("state")')).accounts.find(a=>a.key==='X:range_example').result;
    assert.equal(stoppedAfterRange.xHistory.state,'pending');
    assert.equal(stoppedAfterRange.xHistory.until,undefined,'Stopping during cooldown must clear stale until timestamp');
    assert.ok((await scan(path.join(fixture,'SNSDownloader'))).some(post=>post.id==='804'));
    assert.equal(fs.existsSync(sample+'.timeline-called'),false,'Rate-limited search must stop discovery');
    // The archive already contains 2018 records. Automatic history must still search newer gaps.
    fs.rmSync(sample+'.timeline-limited');
    await exec("sns.invoke('save-account','X','range_example',null,'X:range_example',null)");
    const date=new Date(Date.now()+8*3600000).toISOString().slice(0,7)+'-01T00:00:00.000Z';
    const oldRow=[2,{tweet_id:'805',author:{name:'range_example',id:'77'},content:'Search-only fixture',date}];
    fs.writeFileSync(rangeSearch,JSON.stringify([oldRow,[-1,{message:'Rate limit exceeded'}]]));
    await exec('sns.invoke("start","X:range_example",false)');
    await stopDuringCooldown();
    const stateAfter=async()=>(await exec('sns.invoke("state")')).accounts.find(a=>a.key==='X:range_example').result;
    const paused=await stateAfter();
    assert.equal(paused.phase,'stopped');
    assert.equal(paused.xHistory.state,'pending');
    assert.ok((await scan(path.join(fixture,'SNSDownloader'))).some(p=>p.id==='805'));
    const pendingQuery=fs.readFileSync(sample+'.search-url','utf8');
    await exec('sns.invoke("start","X:range_example",false)');
    await stopDuringCooldown();
    assert.equal(fs.readFileSync(sample+'.search-url','utf8'),pendingQuery);
    assert.equal((await stateAfter()).counts.added,0);
    fs.writeFileSync(sample+'.auto-old',JSON.stringify([[2,{tweet_id:'806',author:{name:'range_example',id:'77'},
      content:'Historical search-only post',date:'2018-09-30 11:00:00'}]]));
    await exec('sns.invoke("start","X:range_example",false)');
    await until('sns.invoke("state").then(s=>!s.job)');
    const withKnownGap=await stateAfter();
    assert.equal(new URL(fs.readFileSync(sample+'.search-url','utf8')).searchParams.get('q'),
      'from:range_example since:2006-03-20 until:2006-04-01','All-range search must cross empty months to the X floor');
    assert.equal(withKnownGap.phase,'partial');
    assert.equal(withKnownGap.xHistory.state,'pending');
    assert.ok(withKnownGap.reasons.includes('history-pending'));
    assert.ok(withKnownGap.postIssues.some(item=>item.url?.endsWith('/701')));
    assert.ok((await scan(path.join(fixture,'SNSDownloader'))).some(p=>p.id==='806'));
    // Verify since-only X accounts backfill older posts back to the since floor instead of stopping at the timeline cap.
    const recentSince=new Date(Date.now()-35*86400000).toISOString().slice(0,10);
    const oldSinceDate=new Date(Date.now()-20*86400000).toISOString();
    await exec(`sns.invoke('save-account','X','since_only',${JSON.stringify(recentSince)},null,null)`);
    fs.rmSync(sample+'.auto-old',{force:true});
    fs.writeFileSync(sample,JSON.stringify([[2,{tweet_id:'901',author:{name:'since_only',id:'88'},
      content:'Timeline post',date:new Date(Date.now()-86400000).toISOString().slice(0,19).replace('T',' ')}]]));
    fs.writeFileSync(sample+'.search.since_only',JSON.stringify([[2,{tweet_id:'902',author:{name:'since_only',id:'88'},
      content:'Backfilled since-only post',date:oldSinceDate.slice(0,19).replace('T',' ')}]]));
    await exec('sns.invoke("start","X:since_only",false)');
    await until('sns.invoke("state").then(s=>!s.job)');
    const sinceOnlyState=(await exec('sns.invoke("state")')).accounts.find(a=>a.key==='X:since_only').result;
    assert.equal(sinceOnlyState.phase,'complete');
    assert.equal(sinceOnlyState.xHistory.state,'searched');
    assert.ok((await scan(path.join(fixture,'SNSDownloader'))).some(p=>p.id==='902'));
    // Verify timeline rate-limit waits out cooldown and actually retries /tweets (H2).
    testCooldown=300;
    try{
      await exec(`sns.invoke('save-account','X','timeline_retry',${JSON.stringify(recentSince)},null,null)`);
      fs.writeFileSync(sample+'.search.timeline_retry','[]');
      fs.writeFileSync(sample+'.timeline-count','0');
      fs.writeFileSync(sample+'.timeline-limited','1');
      await exec('sns.invoke("start","X:timeline_retry",false)');
      await until('sns.invoke("state").then(s=>s.job?.phase==="cooldown")');
      for(let i=0;i<100 && Number(fs.readFileSync(sample+'.timeline-count','utf8'))<2;i++){
        await new Promise(resolve=>setTimeout(resolve,20));
      }
      await until('sns.invoke("state").then(s=>s.job?.phase==="cooldown" && s.job.cooldown?.accountKey==="X:timeline_retry")');
      assert.ok(Number(fs.readFileSync(sample+'.timeline-count','utf8'))>=2);
      await exec('sns.invoke("control","stop")');
      await until('sns.invoke("state").then(s=>!s.job)');
      const stillLimited=(await exec('sns.invoke("state")')).accounts.find(a=>a.key==='X:timeline_retry').result;
      assert.equal(stillLimited.phase,'stopped');
      assert.equal(stillLimited.xHistory.state,'pending');

      fs.rmSync(sample+'.timeline-limited',{force:true});
      fs.writeFileSync(sample+'.timeline-count','0');
      fs.writeFileSync(sample+'.timeline-limited-once','1');
      fs.writeFileSync(sample,JSON.stringify([
        [2,{tweet_id:'903',author:{name:'timeline_retry',id:'91'},
          content:'Recovered after timeline cooldown',date:new Date(Date.now()-86400000).toISOString().slice(0,19).replace('T',' ')}],
        [2,{tweet_id:'904',author:{name:'timeline_retry',id:'91'},
          content:'Before since boundary',date:new Date(Date.now()-40*86400000).toISOString().slice(0,19).replace('T',' ')}]
      ]));
      await exec('sns.invoke("start","X:timeline_retry",false)');
      await until('sns.invoke("state").then(s=>!s.job)');
      const recovered=(await exec('sns.invoke("state")')).accounts.find(a=>a.key==='X:timeline_retry').result;
      assert.equal(Number(fs.readFileSync(sample+'.timeline-count','utf8')),2,JSON.stringify(recovered));
      assert.equal(recovered.phase,'complete',JSON.stringify(recovered));
      assert.ok((await scan(path.join(fixture,'SNSDownloader'))).some(p=>p.id==='903'));

      // H-01 & H-02: First attempt returns an old pinned post + partial post 905 before 429;
      // retry revises confirmed empty text (905), fills an unknown (907), and must still backfill 906.
      await exec(`sns.invoke('save-account','X','timeline_merge',${JSON.stringify(recentSince)},null,null)`);
      fs.writeFileSync(sample+'.timeline-count','0');
      const recentTs=new Date(Date.now()-86400000).toISOString().slice(0,19).replace('T',' ');
      const midTs=new Date(Date.now()-15*86400000).toISOString().slice(0,19).replace('T',' ');
      const pinnedOldTs=new Date(Date.now()-50*86400000).toISOString().slice(0,19).replace('T',' ');
      fs.writeFileSync(sample+'.timeline-first',JSON.stringify([
        [2,{tweet_id:'9040',author:{name:'timeline_merge',id:'92'},content:'Pinned old tweet',date:pinnedOldTs}],
        [2,{tweet_id:'905',author:{name:'timeline_merge',id:'92'},content:'',date:recentTs}],
        [2,{tweet_id:'907',author:{name:'timeline_merge',id:'92'},date:recentTs}],
        [-1,{error:'AbortExtraction',message:'Rate limit exceeded'}]
      ]));
      fs.writeFileSync(sample,JSON.stringify([
        [2,{tweet_id:'905',author:{name:'timeline_merge',id:'92'},content:'Enriched after retry',date:recentTs}],
        [2,{tweet_id:'907',author:{name:'timeline_merge',id:'92'},content:'First confirmed text',date:recentTs}]
      ]));
      fs.writeFileSync(sample+'.search.timeline_merge',JSON.stringify([
        [2,{tweet_id:'906',author:{name:'timeline_merge',id:'92'},content:'Found by history backfill',date:midTs}]
      ]));
      await exec('sns.invoke("start","X:timeline_merge",false)');
      await until('sns.invoke("state").then(s=>!s.job)');
      const mergedResult=(await exec('sns.invoke("state")')).accounts.find(a=>a.key==='X:timeline_merge').result;
      assert.equal(mergedResult.phase,'complete',JSON.stringify(mergedResult));
      assert.equal(mergedResult.counts.added,3,JSON.stringify(mergedResult));
      assert.equal(mergedResult.counts.versions,1,JSON.stringify(mergedResult));
      assert.equal(mergedResult.counts.skipped,0,JSON.stringify(mergedResult));
      assert.equal(mergedResult.counts.failed,0,JSON.stringify(mergedResult));
      assert.equal(mergedResult.counts.limited,0,JSON.stringify(mergedResult));
      assert.deepEqual(mergedResult.postIssues,[]);
      const mergedArchive=await scan(path.join(fixture,'SNSDownloader'));
      assert.equal(mergedArchive.find(p=>p.id==='905')?.text,'Enriched after retry','Retry must re-archive richer data for already-seen post ID');
      assert.equal(mergedArchive.find(p=>p.id==='905')?.versions[0]?.textState,'empty');
      assert.equal(mergedArchive.find(p=>p.id==='907')?.text,'First confirmed text');
      assert.equal(mergedArchive.find(p=>p.id==='907')?.versions.length,0);
      assert.ok(mergedArchive.some(p=>p.id==='906'),'Old pinned post from failed attempt must not skip history backfill');

      // H3-01: Successful first timeline with an old pinned post at index 0 must still backfill historical gaps.
      await exec(`sns.invoke('save-account','X','pinned_first',${JSON.stringify(recentSince)},null,null)`);
      fs.writeFileSync(sample,JSON.stringify([
        [2,{tweet_id:'910',author:{name:'pinned_first',id:'93'},content:'Pinned old tweet',date:pinnedOldTs}],
        [2,{tweet_id:'911',author:{name:'pinned_first',id:'93'},content:'Recent tweet',date:recentTs}]
      ]));
      fs.writeFileSync(sample+'.search.pinned_first',JSON.stringify([
        [2,{tweet_id:'912',author:{name:'pinned_first',id:'93'},content:'Backfilled despite pinned old tweet',date:midTs}]
      ]));
      await exec('sns.invoke("start","X:pinned_first",false)');
      await until('sns.invoke("state").then(s=>!s.job)');
      const pinnedResult=(await exec('sns.invoke("state")')).accounts.find(a=>a.key==='X:pinned_first').result;
      assert.equal(pinnedResult.phase,'complete',JSON.stringify(pinnedResult));
      assert.equal(pinnedResult.xHistory?.state,'searched');
      assert.ok((await scan(path.join(fixture,'SNSDownloader'))).some(p=>p.id==='912'),'Pinned old post at index 0 must not skip history backfill');

      // M-01: Pause spanning cooldown expiry must clear stale xHistory.until and hold retry until resumed.
      testCooldown=500; // Allow several 100 ms IPC polls to observe cooldown before pausing.
      fs.rmSync(sample+'.search-url',{force:true});
      fs.writeFileSync(sample+'.timeline-count','0');
      fs.writeFileSync(sample+'.timeline-limited-once','1');
      fs.writeFileSync(sample,JSON.stringify([
        [2,{tweet_id:'907',author:{name:'timeline_retry',id:'91'},content:'After pause resume',date:recentTs}],
        [2,{tweet_id:'908',author:{name:'timeline_retry',id:'91'},content:'Older post',date:pinnedOldTs}]
      ]));
      await exec('sns.invoke("start","X:timeline_retry",false)');
      await until('sns.invoke("state").then(s=>s.job?.phase==="cooldown")');
      await exec('sns.invoke("control","pause")');
      await until('sns.invoke("state").then(s=>s.job?.phase==="paused" && !s.job?.cooldown)');
      const heldState=(await exec('sns.invoke("state")')).accounts.find(a=>a.key==='X:timeline_retry').result;
      assert.equal(Number(fs.readFileSync(sample+'.timeline-count','utf8')),1,'Retry must wait until resumed after cooldown expires');
      assert.equal(heldState.xHistory.state,'pending');
      assert.equal(heldState.xHistory.until,undefined,'Cooldown expiry while paused must clear stale xHistory.until');
      await exec('sns.invoke("control","resume")');
      await until('sns.invoke("state").then(s=>!s.job)');
      const resumedResult=(await exec('sns.invoke("state")')).accounts.find(a=>a.key==='X:timeline_retry').result;
      assert.equal(Number(fs.readFileSync(sample+'.timeline-count','utf8')),2);
      assert.equal(resumedResult.phase,'complete',JSON.stringify(resumedResult));
      assert.equal(resumedResult.xHistory.state,'searched');
      assert.match(new URL(fs.readFileSync(sample+'.search-url','utf8')).searchParams.get('q'),/^from:timeline_retry /);
      assert.ok((await scan(root)).some(p=>p.accountId==='91' && p.id==='907' && p.text==='After pause resume'));
    }finally{
      testCooldown=900000;
      fs.rmSync(sample+'.timeline-limited',{force:true});
      fs.rmSync(sample+'.timeline-limited-once',{force:true});
      fs.rmSync(sample+'.timeline-first',{force:true});
      fs.rmSync(sample+'.timeline-first-used',{force:true});
      fs.rmSync(sample+'.timeline-count',{force:true});
    }
    console.log('SNS desktop: all-range, since-only X search, and timeline cooldown retry passed.');
    console.log('SNS desktop: prior flows, signed-in Instagram Web, and X historical date search passed.');
    await finishSmoke(0);
  }catch(error){
    await finishSmoke(1,error.message==='timeout'?'timeout':error.code==='ERR_ASSERTION'?'assertion':'failed');
  }
}).catch(()=>finishSmoke(1));
