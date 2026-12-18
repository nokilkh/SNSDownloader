const {EventEmitter}=require('node:events');
const {webPosts}=require('../../src/main/sns/tiktokWeb');
const profile='https://www.tiktok.com/@sample';
const actor={id:'100',handle:'sample',secUid:'MS4wLjABAAAAverified',url:profile};
const frame={id:'root',loaderId:'document',url:profile};
const location={frameId:frame.id,loaderId:frame.loaderId};
const url=cursor=>'https://www.tiktok.com/api/post/item_list/?secUid='+actor.secUid+'&cursor='+cursor;

function emitPage(dbg,{cursor='0',requestId='a',status=200,responseId=requestId,requestURL=url(cursor),
  responseURL=requestURL,request={},response={},size=50,skipRequest=false}={}){
  const send=(name,value)=>dbg.emit('message',null,'Network.'+name,value);
  if(!skipRequest)send('requestWillBeSent',{requestId,documentURL:profile,...location,
    request:{url:requestURL,method:'GET'},...request});
  send('responseReceived',{requestId:responseId,...location,response:{status,url:responseURL},...response});
  if(size!==null)send('dataReceived',{requestId:responseId,dataLength:size});
  send('loadingFinished',{requestId:responseId});
}
function mockDebugger(read){
  return Object.assign(new EventEmitter(),{
    attach(){},detach(){},isAttached:()=>true,
    async sendCommand(method,args){
      if(method==='Network.enable'){this.buffers=args;return {};}
      if(method==='Page.getFrameTree')return {frameTree:{frame}};
      if(method==='Network.getResponseBody')return read(args.requestId);
      throw Error('unexpected command');
    }
  });
}
async function listing({pages=[{}],target=actor,results,read,options={},range={}}={}){
  const session=Object.assign(new EventEmitter(),{webRequest:{onBeforeRequest(){}},
    setPermissionRequestHandler(){},setPermissionCheckHandler(){}});
  const dbg=mockDebugger(read || (id=>({body:JSON.stringify(results?.[id] || {itemList:[],statusCode:0,hasMore:false})})));
  class Window extends EventEmitter {
    isDestroyed(){return this.closed;}
    destroy(){this.closed=true;this.emit('closed');}
    webContents=Object.assign(new EventEmitter(),{session,debugger:dbg,setWindowOpenHandler(){},
      async loadURL(address){if(address===profile)for(const p of pages)emitPage(dbg,p);},
      async executeJavaScriptInIsolatedWorld(){return target;},
      async executeJavaScript(){throw Error('unexpected scroll');}});
  }
  const result=await webPosts({platform:'TikTok',handle:'sample',accountId:'100',...range},null,
    new AbortController().signal,{BrowserWindow:Window,...options});
  return {...result,buffers:dbg.buffers};
}
module.exports={actor,emitPage,mockDebugger,listing};
