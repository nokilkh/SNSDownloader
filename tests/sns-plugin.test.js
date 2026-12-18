const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {testPlugin}=require('../scripts/test-plugin');

// Exercise real PATH discovery without making npm test depend on Python.
function setup(t,platform='linux'){
  const dir=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'sns plugin-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const env={PATH:dir},versions=new Map(),probes=[],fixtures=[];
  const run=(exe,args,options)=>{
    assert.equal(options.shell,false);
    assert.ok(args.includes('-B'));
    if(args.includes('-c')){
      probes.push(exe);
      return versions.has(exe)?{status:0,stdout:versions.get(exe)+'\n'}:{status:1};
    }
    fixtures.push(exe);
    return {status:0,stdout:'OK\r\nOK\r\nOK\r\nTOTAL 3\r\n'};
  };
  return {dir,env,versions,probes,fixtures,run,check:()=>testPlugin({env,platform,run})};
}

test('plugin uses the PATH yt-dlp Python when python3 cannot import the pinned package',t=>{
  const f=setup(t);
  const python=path.join(f.dir,'venv','bin','python3.13');
  fs.writeFileSync(path.join(f.dir,'yt-dlp'),'#!'+python+'\n',{mode:0o755});
  f.versions.set(python,'2026.08.19');
  f.check();
  assert.equal(f.probes[0],'python3');
  assert.deepEqual(f.fixtures,[python]);
});

test('plugin accepts env Python shebangs, skips wrong versions and ignores shell commands',t=>{
  const f=setup(t);
  f.versions.set('python3','2025.01.01');
  const file=path.join(f.dir,'yt-dlp');
  fs.writeFileSync(file,'#!/usr/bin/env -S python3.12\r\n',{mode:0o755});
  f.versions.set('python3.12','2026.08.19');
  f.check();
  assert.deepEqual(f.fixtures,['python3.12']);
  fs.writeFileSync(file,'#!/bin/sh -c python3.12\n');
  assert.throws(f.check,/SNS_TEST_PYTHON.*yt-dlp==2026\.08\.19/);
  assert.ok(f.probes.every(exe=>/^python/.test(path.basename(exe))));
});

test('Windows plugin finds Python beside a binary launcher or above Scripts',t=>{
  const f=setup(t,'win32');
  const python=path.join(f.dir,'python.exe');
  const launcher=path.join(f.dir,'yt-dlp.exe');
  fs.writeFileSync(python,'');
  fs.writeFileSync(launcher,Buffer.from([77,90,0,0]));
  f.versions.set(python,'2026.08.19');
  f.check();
  f.env.PATH=path.join(f.dir,'Scripts');
  fs.mkdirSync(f.env.PATH);
  fs.renameSync(launcher,path.join(f.env.PATH,'yt-dlp.exe'));
  f.check();
  assert.deepEqual(f.fixtures,[python,python]);
});

test('explicit Python is authoritative even if another interpreter works',t=>{
  const f=setup(t);
  f.env.SNS_TEST_PYTHON='chosen';
  f.versions.set('python3','2026.08.19');
  assert.throws(f.check,/SNS_TEST_PYTHON.*yt-dlp==2026\.08\.19/);
  assert.deepEqual(f.probes,['chosen']);
  f.versions.set('chosen','2026.08.19');
  f.check();
  assert.deepEqual(f.fixtures,['chosen']);
});

test('a real fixture failure after a successful import cannot fall through to another Python',t=>{
  const f=setup(t);
  f.versions.set('python3','2026.08.19');
  f.versions.set('python','2026.08.19');
  const run=(exe,args,opts)=>args.includes('-c')?f.run(exe,args,opts):{status:1,stdout:'OK\n'};
  assert.throws(()=>testPlugin({env:f.env,run}),/fixture failed/i);
  assert.deepEqual(f.probes,['python3']);
});

test('probes and fixtures bound stdin, time and output, and reject unexpected fixture text',()=>{
  const env={SNS_TEST_PYTHON:'synthetic'};
  const options=[];
  const run=(_exe,args,opts)=>{
    options.push(opts);
    return {status:0,stdout:args.includes('-c')?'2026.08.19':'OK\nOK\nunexpected'};
  };
  assert.throws(()=>testPlugin({env,run}),{code:'invalid-output'});
  assert.equal(options.length,2);
  for(const item of options){
    assert.equal(item.stdio[0],'ignore');
    assert.ok(item.timeout>0 && item.timeout<=30000);
    assert.ok(item.maxBuffer<=1024*1024);
    assert.equal(item.shell,false);
  }
  for(const [result,code] of [[{error:{code:'ETIMEDOUT'}},'timeout'],[{signal:'SIGKILL'},'signal'],[{status:2},'nonzero-exit']])
    assert.throws(()=>testPlugin({env,run:()=>result}),{code});
});
