const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const {compileFunction}=require('node:vm');
const {createRequire}=require('node:module');
const {setTimeout:delay}=require('node:timers/promises');

const post={platform:'X',account:'example',accountId:'17',id:'1234567890123456789',
  date:'2026-06-14T16:00:00Z',kind:'post',text:'fixture',media:[],expected:0,memberships:[],
  url:'https://x.com/example/status/1234567890123456789'};
const from='2026-06-01',through='2026-06-30';

// Load the real main process and IPC handlers with an in-memory settings
// store, synthetic sources and no browser, keychain or network access.
async function fixture(t,options={}){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'sns-main-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const db=new Map([['root',root],['credentials.X','AA=='],['credentials.IG','AQ==']]);
  const handlers=new Map(),dialogs=[],waits=[],protocols=new Map();
  const wc={on(){},send(){},setWindowOpenHandler(){},mainFrame:{}};
  const events=new Map();
  let menu,preferences,quits=0,stores=0;
  const windowActions=[];
  const electron={
    shell:{trashItem:folder=>options.trashItem(folder),...options.shell},
    clipboard:{readText:()=>post.url},
    app:{requestSingleInstanceLock:()=>options.lock??true,getPath:()=>root,on:(name,handler)=>events.set(name,handler),quit:()=>quits++,whenReady:()=>Promise.resolve(),isPackaged:true},
    ipcMain:{handle:(name,cb)=>handlers.set(name,cb)},
    protocol:{registerSchemesAsPrivileged(){},handle:(scheme,cb)=>protocols.set(scheme,cb)},net:options.net,
    Menu:{buildFromTemplate:items=>menu=items,setApplicationMenu(){}},
    safeStorage:{isEncryptionAvailable:()=>true,
      decryptString:blob=>{
        const platform=['X','IG','TikTok'][blob[0]];
        const {host,loginCookies}=require('../src/main/sns/sources').sites[platform];
        return require('../src/main/sns/login').loginSnapshot(loginCookies.map(name=>({
          domain:'.'+host,path:'/',secure:true,name,value:'synthetic'
        })),platform);
      },
      encryptString:content=>{
        const {sessionSnapshot}=require('../src/main/sns/login');
        const id=['X','IG','TikTok'].findIndex(platform=>sessionSnapshot(platform,content).content);
        assert.notEqual(id,-1);
        return Buffer.from([id,1]);
      },...options.safeStorage},
    dialog:{showSaveDialog:()=>options.save(),showOpenDialog:()=>options.choose(),showMessageBox:async(...args)=>{dialogs.push(args.at(-1));}},
    BrowserWindow:class {webContents=wc;
      constructor(options){preferences=options.webPreferences;}
      isMinimized(){return Boolean(options.minimized);}
      restore(){windowActions.push('restore');}
      show(){windowActions.push('show');}
      focus(){windowActions.push('focus');}
      isDestroyed(){return false;}loadFile(){}}
  };
  class Store {
    constructor(){stores++;}
    has(key){return db.has(key);}
    get(key,fallback){options.beforeGet?.(key);return structuredClone(db.has(key)?db.get(key):fallback);}
    set(key,value){
      options.beforeSet?.(key,value);
      if(options.failCoverage && key.startsWith('backupCoverageV1.'))throw Error('fixture error');
      db.set(key,structuredClone(value));
    }
  }
  const filename=require.resolve('../src/main/sns/main');
  const local=createRequire(filename);
  const source=await fs.readFile(filename,'utf8');
  function boot(){
    const modules={
      electron,'electron-store':Store,
      './authTemp':options.authTemp,
      './remoteWindow':{...local('./remoteWindow'),verifyXViewer:async()=>false,...options.remote},
      './credentials':{...local('./credentials'),writeOperationState:(store,fields)=>{
        for(const [key,value] of Object.entries(fields))store.set(key,value);
      },commitCredential:(_store,platform,blob,previous)=>{
        const key='credentials.'+platform;
        assert.equal(db.get(key),previous);
        if(blob===undefined)db.delete(key);
        else db.set(key,blob);
      }},
      './sources':{...local('./sources'),ensureXGalleryDlCapabilities:async()=>({x:{profile:'combined-tweets',repliesIncluded:true}}),enumerate:options.enumerate,...options.sources},
      'node:fs/promises':{...fs,...options.fs},
      './tiktokWeb':options.tiktok,
      './postLink':{...local('./postLink'),readLinkedPost:(link,signal,file,opts)=>
        local('./postLink').readLinkedPost(link,signal,file,{...opts,enumerate:options.enumerate})},
      './instagramWeb':{instagramWebPosts:options.ig,instagramWebScope:options.ig},
      './archive':{...local('./archive'),...options.archive,transfer:options.transfer||(()=>assert.fail('unexpected transfer'))},
      'node:timers/promises':{setTimeout:async(ms,_,{signal})=>{
        waits.push(ms);
        await options.wait?.(signal,waits.length);
        signal.throwIfAborted();
      }}
    };
    compileFunction(source,['require','__dirname'],{filename})(id=>modules[id]||local(id),path.dirname(filename));
  }
  boot();
  await delay(0);
  const call=(name,...args)=>handlers.get('sns:'+name)({sender:wc,senderFrame:wc.mainFrame},...args);
  const state=()=>call('state');
  const selection=({generation,queryId,records},ids=records.map(r=>r.exportId))=>
    call('library-selection',{generation,queryId,mode:'explicit',ids,count:ids.length});
  async function until(done){
    for(let i=0;i<(process.platform==='win32'?6000:500);i++){
      if(done(state()))return;
      await delay(5);
    }
    throw Error('fixture timeout');
  }
  const update=async(retry=false)=>{
    call('start',state().accounts[0].key,retry);
    await until(s=>!s.job);
    return state().accounts[0].result;
  };
  return {root,db,call,state,selection,until,update,dialogs,waits,boot,menu,preferences,
    stores:()=>stores,windowActions,secondInstance:()=>events.get('second-instance')?.(),
    media:(href,init)=>protocols.get('sns-media')(new Request(href,init)),
    importIG:()=>menu.find(item=>item.submenu).submenu[0].submenu[0].click(),
    copied:()=>menu.find(item=>item.submenu).submenu[1].click(),
    beforeQuit:event=>events.get('before-quit')(event),quits:()=>quits,
    coverage:()=>[...db].find(([key])=>key.startsWith('backupCoverageV1.'))?.[1]};
}

module.exports={fixture,post,from,through};
