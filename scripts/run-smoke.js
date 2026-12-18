const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {spawn}=require('node:child_process');
const {safeErrorCode}=require('../src/main/sns/diagnostics');

// Install before Electron creates its first session. Requests for synthetic
// HTTPS fixtures are handled by the explicit fetch adapters in the child.
function offlineSmoke(app,host){
  const restore=require('./offline').denyNetwork(host);
  app.commandLine.appendSwitch('disable-background-networking');
  app.commandLine.appendSwitch('host-resolver-rules','MAP * ~NOTFOUND');
  const protect=session=>require('../src/main/sns/networkPolicy').prepareRemoteNetwork(session,{offline:true});
  app.on('session-created',protect);
  return ()=>{restore();app.removeListener('session-created',protect);};
}

// Chromium can hold userData open until the Electron process has exited.
async function runSmoke({exe=require('electron'),args=[path.join(__dirname,'smoke-sns.js')],timeout=195000,onFixture}={}){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'sns-desktop-'));
  try{
    onFixture?.(root);
    let child,spawnFailed=false;
    const env=require('../src/main/sns/toolPolicy').buildToolEnvironment(exe);
    Object.assign(env,{HOME:root,USERPROFILE:root,SNS_SMOKE_ROOT:root,SNS_SMOKE_NODE:process.execPath});
    if(process.platform==='win32')Object.assign(env,{APPDATA:root,LOCALAPPDATA:root});
    try{child=spawn(exe,args,{shell:false,env,
      stdio:['ignore','pipe','ignore'],windowsHide:true});}
    catch{throw Error('spawn');}
    child.on('error',()=>{spawnFailed=true;});
    let timedOut=false;
    const timer=setTimeout(()=>{timedOut=true;child.kill('SIGKILL');},timeout);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data',text=>{
      for(const line of text.split(/\r?\n/))if(/^SNS smoke (?:startup|cdp|login|language|library|deletion|pagination|history|instagram|fallback) (?:passed|failed|timeout|assertion)(?: \d{1,6})?$/.test(line))console.log(line);
    });
    try{
      const [code,signal]=await new Promise(resolve=>child.once('close',(...args)=>resolve(args)));
      if(timedOut)throw Error('timeout');
      if(spawnFailed)throw Error('spawn');
      if(signal)throw Error('signal');
      if(code!==0)throw Error('nonzero-exit');
      if(args[0]?.endsWith('smoke-sns.js') && !fs.existsSync(path.join(root,'passed')))throw Error('invalid-output');
    }finally{clearTimeout(timer);}
  }finally{
    fs.rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:100});
    if(fs.existsSync(root))throw Error('cleanup');
  }
}
module.exports={runSmoke,offlineSmoke};
if(require.main===module)runSmoke().catch(error=>{
  console.error('SNS smoke runner',safeErrorCode(error));
  process.exitCode=1;
});
