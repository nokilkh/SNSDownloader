const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {spawn}=require('node:child_process');
const {once}=require('node:events');

// Install before Electron creates its first session. Requests for synthetic
// HTTPS fixtures are handled by the explicit fetch adapters in the child.
function offlineSmoke(app,host){
  const original=host.fetch;
  host.fetch=async()=>{throw Error('offline');};
  app.commandLine.appendSwitch('disable-background-networking');
  app.commandLine.appendSwitch('host-resolver-rules','MAP * ~NOTFOUND');
  const protect=session=>session.webRequest.onBeforeRequest((details,done)=>{
    done({cancel:!/^(?:file|sns-media|data|about|blob|devtools):/i.test(details.url)});
  });
  app.on('session-created',protect);
  return ()=>{host.fetch=original;app.removeListener('session-created',protect);};
}

// Chromium can hold userData open until the Electron process has exited.
async function runSmoke({exe=require('electron'),args=[path.join(__dirname,'smoke-sns.js')],timeout=195000,onFixture}={}){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'sns-desktop-'));
  try{
    onFixture?.(root);
    const child=spawn(exe,args,{env:{...process.env,SNS_SMOKE_ROOT:root,SNS_SMOKE_NODE:process.execPath},
      stdio:['ignore','pipe','ignore'],windowsHide:true});
    let timedOut=false;
    const timer=setTimeout(()=>{timedOut=true;child.kill('SIGKILL');},timeout);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data',text=>{
      for(const line of text.split(/\r?\n/))if(/^SNS smoke [\w-]+ (?:passed|failed|timeout|assertion)(?: \d+)?$/.test(line))console.log(line);
    });
    try{
      const [code,signal]=await once(child,'close');
      if(timedOut || signal || code!==0 || (args[0]?.endsWith('smoke-sns.js') && !fs.existsSync(path.join(root,'passed'))))throw Error(timedOut?'timeout':signal||'failed');
    }finally{clearTimeout(timer);}
  }finally{
    fs.rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:100});
    if(fs.existsSync(root))throw Error('cleanup');
  }
}
module.exports={runSmoke,offlineSmoke};
if(require.main===module)runSmoke().catch(error=>{
  console.error('SNS smoke runner',/^(timeout|cleanup|SIG[A-Z]+)$/.test(error.message)?error.message:'failed');
  process.exitCode=1;
});
