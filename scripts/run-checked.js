const {spawnSync}=require('node:child_process');
const {processFailure}=require('../src/main/sns/diagnostics');

// Collect output only for the caller's parser. Never attach it to an Error.
function runChecked(exe,args,{timeout=20000,env,run=spawnSync,maxBuffer=1024*1024}={}){
  let result;
  try{
    result=run(exe,args,{env:env ?? require('../src/main/sns/toolPolicy').buildToolEnvironment(exe),timeout,maxBuffer,killSignal:'SIGKILL',windowsHide:true,
      shell:false,stdio:['ignore','pipe','pipe']});
  }catch{throw Error('spawn');}
  const failure=processFailure(result);
  if(failure)throw Error(failure);
  return result.stdout;
}
module.exports={runChecked};
