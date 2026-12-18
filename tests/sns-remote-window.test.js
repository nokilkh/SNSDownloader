const test=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const fs=require('node:fs/promises');
const path=require('node:path');
const {createRemoteWindow,drainRemoteSessions}=require('../src/main/sns/remoteWindow');
const {fixture,post}=require('./sns-main-fixture');
const {archive}=require('../src/main/sns/archive');

class Window extends EventEmitter{
  constructor(options){
    super();
    this.options=options;
    this.cleaned=[];
    this.loaded=[];
    const session=Object.assign(new EventEmitter(),{
      webRequest:{onBeforeRequest:fn=>{this.before=fn;}},cookies:new EventEmitter(),
      setPermissionCheckHandler:fn=>{this.permission=fn;},
      setPermissionRequestHandler:fn=>{this.request=fn;},
      clearStorageData:()=>this.cleaned.push('storage'),
      clearCache:()=>this.cleaned.push('cache'),
      closeAllConnections:()=>this.cleaned.push('network')
    });
    this.webContents=Object.assign(new EventEmitter(),{
      session,loadURL:async url=>this.loaded.push(url),setWindowOpenHandler:fn=>{this.popup=fn;}
    });
  }
  isDestroyed(){return Boolean(this.closed);}
  destroy(){this.closed=true;this.emit('closed');}
}
function prevented(emitter,event,url,legacy=false){
  let blocked=false;
  emitter.emit(event,{preventDefault(){blocked=true;},url:legacy?undefined:url},legacy?url:undefined);
  return blocked;
}

test('login and hidden windows share sandboxing, navigation, frame, permission and cleanup rules',async()=>{
  const partitions=new Set();
  for(const [platform,purpose,origin] of [['IG','login','https://www.instagram.com'],
      ['TikTok','login','https://www.tiktok.com'],['TikTok','list','https://www.tiktok.com'],['X','verify','https://x.com']]){
    const visible=purpose==='login';
    const {win,load,dispose}=createRemoteWindow(platform,{visible,purpose,BrowserWindow:Window});
    const {webContents:web}=win;
    const prefs=win.options.webPreferences;
    assert.equal(win.options.show,visible);
    for(const key of ['sandbox','contextIsolation','webSecurity'])assert.equal(prefs[key],true);
    for(const key of ['nodeIntegration','allowRunningInsecureContent'])assert.equal(prefs[key],false);
    assert.equal(prefs.preload,undefined);
    assert.ok(prefs.partition && !prefs.partition.startsWith('persist:'));
    partitions.add(prefs.partition);
    assert.deepEqual(win.popup({url:origin}),{action:'deny'});
    assert.equal(win.permission(),false);
    let allowed;
    win.request(web,'camera',value=>{allowed=value;});
    assert.equal(allowed,false);
    assert.ok(prevented(web.session,'will-download'));
    assert.ok(prevented(web,'will-attach-webview'));
    if(purpose==='list')await load('about:blank');
    await assert.rejects(load('about:blank'),/invalid-url/);
    await load(origin+'/');
    for(const event of ['will-navigate','will-redirect','will-frame-navigate']){
      for(const legacy of [false,true]){
        assert.equal(prevented(web,event,origin+'/',legacy),false);
        for(const url of ['file:///local','data:text/plain,test','javascript:void(0)','about:blank',
          origin+':444/',origin+'.invalid/',origin.replace('https:','http:'),
          origin.replace('//','//u:p@'),'https://sub.'+new URL(origin).hostname]){
          assert.ok(prevented(web,event,url,legacy));
          await assert.rejects(load(url),/invalid-url/);
        }
      }
    }
    win.destroy();
    await dispose();
    assert.equal(web.listenerCount('will-redirect'),0);
    assert.equal(web.session.listenerCount('will-download'),0);
    assert.deepEqual(win.cleaned.sort(),['cache','network','storage']);
    await assert.rejects(load(origin),/invalid-url/);
  }
  await drainRemoteSessions();
  assert.equal(partitions.size,4);
});

test('X isolated probe requires the signed-in navigation and a matching viewer, separate from the target',async()=>{
  const {verifyXViewer}=require('../src/main/sns/remoteWindow');
  const {pastedXSnapshot}=require('../src/main/sns/login');
  const checked=[],installed=[];
  let win;
  class ViewerWindow extends Window{
    constructor(options){
      super(options);
      win=this;
      const web=this.webContents;
      web.session.cookies.set=async cookie=>installed.push(cookie.name);
      web.executeJavaScriptInIsolatedWorld=async(world,[{code}])=>{
        assert.equal(world,1001);
        const read=(profile,viewer)=>require('node:vm').runInNewContext(code,{
          location:{origin:'https://x.com'},
          document:{querySelector:query=>query.includes('Profile_Link')?
            profile && {getAttribute:()=>profile}:viewer && {querySelectorAll:()=>[{textContent:viewer}]}}
        });
        checked.push(read(null,'@owner'),read('/owner',null),read('/owner','@another'));
        return read('/owner','@owner');
      };
    }
  }
  const valid=await verifyXViewer({handle:'target'},pastedXSnapshot('sample','fixture'),
    new AbortController().signal,{BrowserWindow:ViewerWindow});
  assert.equal(valid,true);
  assert.deepEqual(checked,[false,false,false]);
  assert.deepEqual(installed.sort(),['auth_token','ct0']);
  assert.deepEqual(win.loaded,['https://x.com/target']);
  assert.equal(win.isDestroyed(),true);
  assert.equal(win.cleaned.length,3);
});

test('R062 X sidebar requires a signed-in nav and matching account control in the same sidebar',async()=>{
  const {verifyXViewer}=require('../src/main/sns/remoteWindow');
  const {pastedXSnapshot}=require('../src/main/sns/login');
  const seen=[];
  class Sidebar extends Window{
    constructor(opts){
      super(opts);
      this.webContents.session.cookies.set=async()=>{};
      this.webContents.executeJavaScriptInIsolatedWorld=async(_, [{code}])=>{
        const read=({handle='viewer',account='@viewer',nav=true,sidebar=true,main=false,origin='https://x.com'}={})=>{
          const links=['/home','/notifications',...(nav?['/i/chat']:[]),'/'+handle].map(href=>({getAttribute:()=>href}));
          const region={querySelector:()=>main?{}:null,querySelectorAll:()=>[{querySelectorAll:()=>[{textContent:account}]}]};
          const menu={querySelectorAll:()=>links,closest:()=>null,parentElement:sidebar?{parentElement:region}:null};
          return require('node:vm').runInNewContext(code,{location:{origin},document:{querySelector:()=>null,querySelectorAll:()=>[menu]}});
        };
        for(const overrides of [{account:'@viewer_2'},{nav:false},{sidebar:false},{main:true},{handle:'home',account:'@home'},{origin:'https://example.com'}])
          seen.push(read(overrides));
        return read({account:'@Viewer'});
      };
    }
  }
  assert.equal(await verifyXViewer({handle:'target'},pastedXSnapshot('sample','fixture'),new AbortController().signal,{BrowserWindow:Sidebar}),true);
  assert.deepEqual(seen,Array(6).fill(false));
});

test('source opens only canonical known post routes, never platform redirects or external destinations',async t=>{
  const opened=[];
  const f=await fixture(t,{shell:{openExternal:url=>opened.push(url)}});
  for(const invalid of ['file:///etc/place','http://x.com/example/status/1','https://x.com:444/example/status/1',
      'https://x.com@x.com/example/status/1','https://x.com.evil.org/example/status/1',
      'https://example.x.com/example/status/1','https://www.instagram.com/accounts/login/',
      'https://www.tiktok.com/redirect','https://x.com/intent/tweet','https://x.com/example',{},null]){
    assert.throws(()=>f.call('source',invalid),/invalid-post-link/);
  }
  f.call('source',post.url+'?utm_source=sample');
  f.call('source','https://instagram.com/p/test/');
  f.call('source','https://www.tiktok.com/@example/photo/77');
  assert.deepEqual(opened,[post.url,'https://www.instagram.com/p/test/','https://www.tiktok.com/@example/photo/77']);
});

async function library(t){
  const opened=[];
  const f=await fixture(t,{shell:{openPath:async folder=>{opened.push(folder);return '';}},
    choose:async()=>({canceled:false,filePaths:[path.join(f.root,'new-library')]})});
  const {record}=await archive(post,{root:f.root});
  const id=(await f.call('library')).records[0].exportId;
  return {...f,id,folder:record.folder,opened};
}
test('reveal accepts only a current scanned exportId and invalidates it on rescan and root switch',async t=>{
  const f=await library(t);
  await f.call('reveal',f.id);
  for(const invalid of [f.folder,path.join(f.folder,'metadata.json'),'missing',null,{exportId:f.id}])
    await assert.rejects(f.call('reveal',invalid),/invalid-path/);
  const next=(await f.call('library')).records[0].exportId;
  await assert.rejects(f.call('reveal',f.id),/invalid-path/);
  await fs.mkdir(path.join(f.root,'new-library'));
  await f.call('folder','library');
  await assert.rejects(f.call('reveal',next),/invalid-path/);
  assert.deepEqual(f.opened,[f.folder]);
});

test('media previews and whole copies use current mappings and revalidate after the picker',async t=>{
  const bytes=require('./sns-fixtures').png();
  let rescan=false;
  const f=await fixture(t,{net:{fetch:async url=>new Response(await fs.readFile(new URL(url)))},choose:async()=>{
    if(rescan)await f.call('library');
    return {filePaths:[output]};
  }});
  const output=await fs.mkdtemp(path.join(require('node:os').tmpdir(),'sns-copy-'));
  t.after(()=>fs.rm(output,{recursive:true,force:true}));
  const {record:stored}=await archive({...post,expected:1,media:[{id:'1',type:'image',order:1}]},{root:f.root,
    transfer:async(_,file)=>{
      await fs.writeFile(file,bytes);
      return {ext:'png',width:1,height:1,quality:'best'};
    }});
  const {generation,records:[record]}=await f.call('library');
  const {selectedVersion}=await f.call('library-detail',{generation,exportId:record.exportId});
  const {href,file}=selectedVersion.media[0];
  const preview=await f.media(href);
  assert.equal(preview.status,200);
  assert.deepEqual(Buffer.from(await preview.arrayBuffer()),bytes);
  assert.equal((await f.media(href+'?untrusted')).status,404);
  await f.call('copy',record.exportId,true);
  const [copy]=await fs.readdir(output);
  assert.deepEqual(await fs.readFile(path.join(output,copy,file)),bytes);
  rescan=true;
  await assert.rejects(f.call('copy',record.exportId,true),/invalid-path|archive-changed/);
  assert.deepEqual(await fs.readdir(output),[copy]);
  const original=path.join(stored.folder,file);
  await fs.rename(original,original+'.prior');
  await require('./sns-fixtures').fixtureLink(t,original+'.prior',original);
  assert.equal((await f.media(href)).status,404);
});

for(const replacement of ['file','symlink','metadata','directory']){
  test('reveal and whole post copy reject a changed '+replacement,async t=>{
    const f=await library(t);
    if(replacement==='metadata'){
      await fs.appendFile(path.join(f.folder,'metadata.json'),' ');
    }else{
      await fs.rename(f.folder,f.folder+'.prior');
      if(replacement==='file')await fs.writeFile(f.folder,'not a folder');
      if(replacement==='directory')await fs.mkdir(f.folder);
      if(replacement==='symlink')await require('./sns-fixtures').fixtureLink(t,f.folder+'.prior',f.folder);
    }
    await assert.rejects(f.call('reveal',f.id),/archive-changed/);
    await assert.rejects(f.call('copy',f.id,true),/archive-changed/);
    assert.deepEqual(f.opened,[]);
  });
}

test('public access never closes a sign-in window, and closing it cancels a pending snapshot',async t=>{
  let win,started=false;
  const late=Promise.withResolvers();
  const listing={posts:[{...post,platform:'TikTok'}],errors:[]};
  const f=await fixture(t,{remote:{createRemoteWindow:(platform,options)=>{
    const result=createRemoteWindow(platform,{...options,BrowserWindow:Window});
    win=result.win;
    return result;
  }},tiktok:{creatorPosts:async()=>listing,webPosts:async()=>{
    if(started)return late.promise;
    started=true;
    return listing;
  }}});
  f.call('save-account','TikTok','example');
  await f.call('login','TikTok');
  const cookies=win.webContents.session.cookies;
  const cookie={name:'sessionid',domain:'.tiktok.com',value:'synthetic',path:'/',secure:true};
  cookies.get=async()=>[cookie];
  win.webContents.emit('did-finish-load');
  await f.until(s=>s.login.TikTok==='public-access');
  assert.equal(win.isDestroyed(),false);
  assert.equal(f.db.has('credentials.TikTok'),false);
  const recheck=f.call('check-login','TikTok');
  await f.until(s=>s.login.TikTok==='checking');
  cookie.value='changed';
  cookies.emit('changed',{},cookie);
  await f.until(s=>s.login.TikTok==='checking');
  win.destroy();
  late.resolve({...listing,authenticatedEvidence:true});
  await recheck;
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.db.has('credentials.TikTok'),false);
  assert.equal(f.state().login.TikTok,'anonymous');
  assert.equal(cookies.listenerCount('changed'),0);
  assert.equal(win.webContents.listenerCount('did-finish-load'),0);
  assert.equal(f.state().job,null);
});

test('installing a TikTok snapshot excludes unrelated cookies and rechecks revocation after setting them',async()=>{
  const {installSnapshot}=require('../src/main/sns/remoteWindow');
  const installed=[];
  const signal=new AbortController().signal;
  const jar='.tiktok.com\tTRUE\t/\tTRUE\t0\tsessionid\tfixture\n.tiktok.com\tTRUE\t/\tTRUE\t0\ttracking\textra\n';
  const session={cookies:{set:async cookie=>installed.push(cookie.name)}};
  await assert.rejects(installSnapshot(session,'TikTok',jar.replace('\t0\t','\t1\t'),signal),/expired/);
  await assert.rejects(installSnapshot(session,'TikTok',jar,signal,()=>{
    if(installed.length)throw Error('aborted');
  }),/aborted/);
  assert.deepEqual(installed,['sessionid']);
});

test('packaged main, login, verification and CDP windows deny DevTools and common accelerators',async t=>{
  const {windowSecurityPreferences}=require('../src/main/sns/remoteWindow');
  for(const purpose of ['main','login','verify','list']){
    assert.equal(windowSecurityPreferences({purpose,packaged:true}).devTools,false);
    assert.equal(windowSecurityPreferences({purpose,packaged:false}).devTools,true);
  }
  const f=await fixture(t);
  assert.equal(f.preferences.devTools,false);
  assert.doesNotMatch(JSON.stringify(f.menu),/viewMenu|toggleDevTools/i);
  assert.match(JSON.stringify(f.menu),/zoomIn/);
  const {win}=createRemoteWindow('TikTok',{purpose:'list',BrowserWindow:Window,packaged:true});
  assert.equal(win.options.webPreferences.devTools,false);
  for(const input of [{key:'F12'},{key:'i',control:true,shift:true},{key:'J',meta:true,alt:true}]){
    let blocked=false;
    win.webContents.emit('before-input-event',{preventDefault(){blocked=true;}},input);
    assert.ok(blocked);
  }
  win.destroy();
});

test('one per-session listener enforces frame, platform, socket and offline restrictions together',()=>{
  const {prepareRemoteNetwork}=require('../src/main/sns/networkPolicy');
  const {win}=createRemoteWindow('IG',{purpose:'login',BrowserWindow:Window});
  const allowed=(url,resourceType='image')=>{
    let allowed;
    win.before({url,resourceType},({cancel})=>{allowed=!cancel;});
    return allowed;
  };
  const cdn='https://static.cdninstagram.com/rsrc.php/a.js';
  assert.ok(allowed(cdn));
  assert.ok(allowed('https://www.instagram.com/','mainFrame'));
  for(const type of ['mainFrame','subFrame','webSocket'])assert.equal(allowed(cdn,type),false);
  for(const url of ['file:///local','about:blank','http://www.instagram.com/','https://pbs.twimg.com/pic',
    'https://private.invalid/','https://127.0.0.1/','wss://www.instagram.com/'])assert.equal(allowed(url),false);
  win.webContents.session.webRequest.onBeforeRequest=assert.fail;
  prepareRemoteNetwork(win.webContents.session,{offline:true});
  assert.equal(allowed(cdn),false);
  win.destroy();
  assert.equal(allowed('about:blank'),false);
});
