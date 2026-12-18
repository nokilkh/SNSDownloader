const {spawnSync}=require('node:child_process');
const fs=require('node:fs');
const path=require('node:path');
const {processFailure}=require('../src/main/sns/diagnostics');
const {safeAclDiagnostic}=require('../src/main/sns/windowsAcl');

const suites=fs.readdirSync('tests').filter(name=>name.endsWith('.test.js')).sort();
const totals={tests:0,pass:0,fail:0,cancelled:0,skipped:0,todo:0};
for(const name of suites){
  const result=spawnSync(process.execPath,['--require',path.resolve('tests/fixtures/offline.js'),'--test-reporter=tap',path.join('tests',name)],{
    shell:false,windowsHide:true,stdio:['ignore','pipe','pipe'],encoding:'utf8',timeout:120000,
    killSignal:'SIGKILL',maxBuffer:8*1024*1024
  });
  const output=result.stdout || '';
  const stats={};
  for(const [,key,value] of output.matchAll(/^# (tests|pass|fail|cancelled|skipped|todo) (\d+)\r?$/gm)){
    stats[key]=Number(value);
  }
  const complete=Object.keys(totals).every(key=>Number.isSafeInteger(stats[key])) &&
    stats.tests>0 && stats.tests===stats.pass+stats.fail+stats.cancelled+stats.skipped+stats.todo;
  const failure=processFailure(result) || (!complete?'invalid-output':stats.fail || stats.cancelled?'failed':null);
  if(complete)for(const key of Object.keys(totals))totals[key]+=stats[key];
  if(failure){
    const failed=[...output.matchAll(/^not ok (\d+) /gm)].map(match=>Number(match[1]));
    console.error('Failed suite',name,failure,failed);
    // Only re-emit the whitelisted ACL fields, never TAP errors or stack traces.
    for(const [,line] of output.matchAll(/^# ACL (.+)$/gm)){
      try{console.error('ACL',JSON.stringify(safeAclDiagnostic(JSON.parse(line))));}catch{}
    }
    process.exitCode=1;
  }else{
    console.log(name,stats.pass+'/'+stats.tests);
  }
}
console.log('Suites',suites.length);
for(const [key,count] of Object.entries(totals))console.log('#',key,count);
