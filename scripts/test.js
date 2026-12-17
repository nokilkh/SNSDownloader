const {spawnSync}=require('node:child_process');
const fs=require('node:fs');
const path=require('node:path');
const suites=fs.readdirSync('tests').filter(name=>name.endsWith('.test.js')).sort();
for(const name of suites){
  const result=spawnSync(process.execPath,[path.join('tests',name)],{stdio:'inherit',timeout:120000});
  if(result.status!==0){
    console.error('Failed suite',name);
    process.exitCode=1;
  }
}
