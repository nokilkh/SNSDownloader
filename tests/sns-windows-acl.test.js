const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const {randomUUID}=require('node:crypto');
const {EventEmitter}=require('node:events');
const {PassThrough}=require('node:stream');
const acl=require('../src/main/sns/windowsAcl');
const {createAuthTemp}=require('../src/main/sns/authTemp');

const sid='S-1-5-21-1-2-3-1000',admin='S-1-5-32-544';
const rule={sid,accessControlType:'Allow',isInherited:false,rights:'FullControl',
  inheritanceFlags:'ContainerInherit, ObjectInherit',propagationFlags:'None'};
const directory={currentUserSid:sid,owner:sid,hasDacl:true,protected:true,isDirectory:true,
  isReparsePoint:false,aceCount:1,aces:[rule]};
const inherited={...rule,isInherited:true,inheritanceFlags:'None'};
const file={...directory,protected:false,isDirectory:false,aces:[inherited]};
const extra=sid=>({...directory,aceCount:2,aces:[rule,{...rule,sid}]});
const storage={code:'storage'};

function helper(data,{code=0,hang=false}={}){
  const calls=[];
  const launch=(exe,args,options)=>{
    const child=new EventEmitter();
    calls.push({exe,args,options});
    child.stdout=new PassThrough();
    child.kill=()=>{queueMicrotask(()=>child.emit('close',null,'SIGKILL'));};
    if(!hang)queueMicrotask(()=>{
      child.stdout.end(typeof data==='string'?data:JSON.stringify(data));
      child.emit('close',code,null);
    });
    return child;
  };
  return {systemRoot:'C:\\Windows',baseEnv:{TEMP:'C:\\Temp',SECRET_TOKEN:'must-not-leak'},launch,calls,timeout:hang?10:10000};
}

test('fixed inbox helper uses no compiler, never embeds the path and only repairs a fresh empty directory',async()=>{
  const dir='C:\\private folder\\$special';
  const fake=helper(directory);
  await acl.createPrivateWindowsDirectory(dir,fake);
  const [{exe,args,options}]=fake.calls;
  assert.equal(exe,'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.deepEqual(args.slice(0,9),['-NoProfile','-NonInteractive','-InputFormat','None','-OutputFormat','Text','-ExecutionPolicy','Bypass','-File']);
  assert.equal(args[10],'create');
  assert.ok(!args.join(' ').includes(dir));
  assert.equal(options.env.SNS_ACL_DIR,dir);
  assert.deepEqual(Object.keys(options.env).sort(),['ComSpec','PATH','PATHEXT','SNS_ACL_DIR','SystemDrive','SystemRoot','TEMP','windir']);
  assert.equal(options.env.SECRET_TOKEN,undefined);
  assert.equal(options.stdio[0],'ignore');
  assert.equal(options.windowsHide,true);
  assert.equal(options.shell,false);
  const script=await fs.readFile(args[9],'utf8');
  assert.doesNotMatch(script,/Add-Type|csc\.exe|DllImport|icacls|Invoke-Expression/i);
  assert.match(script,/CreateDirectory\(\$fresh, \$sd\)/);
  assert.match(script,/SetOwner\(\$sid\)[\s\S]+SetAccessRuleProtection\(\$true, \$false\)/);
  assert.match(script,/RemoveAccessRuleSpecific[\s\S]+AddAccessRule/);
  assert.match(script,/S-1-5-32-544[\s\S]+Assert-Fresh \$fresh \$created\s+\[IO.Directory\]::SetAccessControl\(\$fresh, \$sd\)[\s\S]+::Move[\s\S]+Read-Security \$dir/);
  assert.doesNotMatch(script,/SetAccessControl\(\$dir/);
  for(const bad of ['.','relative','C:\\..\\untrusted','\\\\share\\Windows'])assert.throws(()=>acl.system32(bad),storage);
});

test('elevated owner, extra Administrators, CREATOR OWNER, SYSTEM, Everyone and Users are rejected unless repaired',async()=>{
  for(const entry of [{...directory,owner:admin},...[admin,'S-1-3-0','S-1-5-18','S-1-1-0','S-1-5-32-545'].map(extra)]){
    await assert.rejects(acl.createPrivateWindowsDirectory('work',helper(entry)),storage);
    const repaired=await acl.createPrivateWindowsDirectory('work',helper(directory));
    assert.equal(repaired.aceCount,1);
    assert.equal(repaired.owner,sid);
  }
});

test('directory policy rejects null, empty, inherited, deny, wrong rights, flags, SID, reparse and malformed results',()=>{
  for(const patch of [{hasDacl:false},{aceCount:0,aces:[]},{aceCount:2},{protected:false},{owner:admin},
    {isReparsePoint:true},{isDirectory:false},{currentUserSid:null},{aces:null}])
    assert.throws(()=>acl.assertPrivateWindowsDirectory({...directory,...patch}),storage);
  for(const patch of [{accessControlType:'Deny'},{sid:admin},{rights:'Modify'},{isInherited:true},
    {inheritanceFlags:'ContainerInherit'},{inheritanceFlags:'ObjectInherit'},
    {propagationFlags:'InheritOnly'},{propagationFlags:'NoPropagateInherit'}])
    assert.throws(()=>acl.assertPrivateWindowsDirectory({...directory,aces:[{...rule,...patch}]}),storage);
});

test('child files allow multiple inherited user Allow rules only',()=>{
  acl.assertPrivateWindowsFile(file,sid);
  acl.assertPrivateWindowsFile({...file,aceCount:2,aces:[inherited,rule]},sid);
  for(const patch of [{isReparsePoint:true},{hasDacl:false},{aceCount:0,aces:[]},
    {aces:[{...inherited,accessControlType:'Deny'}]},{aces:[{...inherited,sid:admin}]},
    {currentUserSid:admin,aces:[{...inherited,sid:admin}]}])
    assert.throws(()=>acl.assertPrivateWindowsFile({...file,...patch},sid),storage);
});

test('timeout, failed exit, invalid or oversized JSON and spawn errors fail closed without raw output',async()=>{
  for(const options of [helper(directory,{hang:true}),helper(directory,{code:1}),helper('bad JSON'),
    helper('x'.repeat(65537)),{...helper(null),launch(){throw Error('private');}}]){
    await assert.rejects(acl.createPrivateWindowsDirectory('work',options),storage);
  }
  const info=acl.safeAclDiagnostic({...extra(admin),owner:'private',aces:[rule,{sid:admin},{sid:'private',rights:'private'}]});
  assert.equal(info.ownerMatchesCurrentUser,false);
  assert.equal(info.aces[1].sid,admin);
  assert.ok(!JSON.stringify(info).includes(sid) && !JSON.stringify(info).includes('private'));
});

async function temp(t){
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'sns-acl-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  return fs.realpath(dir);
}
const bundle=(patch={})=>({...directory,files:{'owner.json':file,'session.txt':file},...patch});
function mockAcl(inspect,create=async dir=>{await fs.mkdir(dir);return directory;}){
  return {...acl,createPrivateWindowsDirectory:create,inspectWindowsDirectory:inspect};
}

test('ACL failure or handle substitution results in zero credential writes and zero launches',async t=>{
  const root=await temp(t);
  for(const cause of ['namespace','work','marker','file','reparse','swap','timeout']){
    const base=path.join(root,cause);
    let writes=0,launches=0;
    const io={...fs,open:async(...args)=>{
      const handle=await fs.open(...args);
      const write=handle.writeFile.bind(handle);
      handle.writeFile=(...values)=>{writes++;return write(...values);};
      return handle;
    }};
    const mocked=mockAcl(async(dir,options)=>{
      if(options.cleanup)return bundle();
      if(cause==='timeout')throw Error('timeout');
      if(cause==='swap'){
        const target=path.join(dir,'session.txt');
        await fs.rename(target,path.join(dir,'old'));
        await fs.writeFile(target,'');
      }
      const result=bundle();
      if(cause==='reparse')result.isReparsePoint=true;
      if(cause==='file')result.files['session.txt']={...extra(admin),isDirectory:false};
      if(cause==='marker')result.files['owner.json']={...file,isReparsePoint:true};
      return result;
    },async dir=>{
      await fs.mkdir(dir);
      return cause===(dir===base?'namespace':'work')?extra(admin):directory;
    });
    const registry=createAuthTemp(base,{windows:true,acl:mocked,io});
    await assert.rejects(registry.withJar('synthetic',()=>{launches++;}),storage);
    assert.deepEqual([writes,launches],[0,0]);
  }
});

test('unsafe pre-existing namespace is never taken over or repaired',async t=>{
  const base=await temp(t);
  await fs.writeFile(path.join(base,'keep'),'keep');
  let created=0;
  const registry=createAuthTemp(base,{windows:true,acl:mockAcl(async()=>extra(admin),()=>{created++;})});
  await assert.rejects(registry.withJar('synthetic',assert.fail),storage);
  assert.equal(created,0);
  assert.deepEqual(await fs.readdir(base),['keep']);
});

test('legacy removal accepts a loose ACL only for a matching dead expired UUID and plain files',async t=>{
  const root=await temp(t);
  const legacy=path.join(root,'old');
  await fs.mkdir(legacy);
  const make=async(kind)=>{
    const id=kind==='unknown'?'work-unknown':'work-'+randomUUID();
    const dir=path.join(legacy,id);
    await fs.mkdir(dir);
    const stat=await fs.lstat(dir);
    const owner={app:'sns-downloader-v1',id,directory:[stat.dev,stat.ino,stat.birthtimeMs].join(':'),
      pid:kind==='live'?process.pid:2147483646,createdAt:Date.now()-(kind==='fresh'?0:2*86400000)};
    if(kind==='stale')owner.directory='different';
    await fs.writeFile(path.join(dir,'owner.json'),JSON.stringify(owner));
    await fs.writeFile(path.join(dir,'session.txt'),'synthetic');
    if(kind==='extra')await fs.writeFile(path.join(dir,'extra'),'');
    if(kind==='linked')await fs.link(path.join(dir,'session.txt'),path.join(root,'link'));
    return dir;
  };
  const expired=await make('expired'),reparse=await make('reparse');
  const keep=[reparse];
  for(const kind of ['unknown','live','fresh','stale','extra','linked'])keep.push(await make(kind));
  const mocked=mockAcl(async dir=>bundle({...extra(admin),owner:admin,isReparsePoint:dir===reparse}));
  const auth=createAuthTemp(path.join(root,'new'),{windows:true,legacyNamespace:legacy,acl:mocked});
  const result=await auth.cleanupExpired();
  assert.deepEqual(result,{removed:1,remaining:6,refused:6,failed:0});
  await assert.rejects(fs.stat(expired),{code:'ENOENT'});
  for(const dir of keep)await fs.access(dir);
});

test('plain-file checks require explicit success and never pass the selected file on the command line',async()=>{
  const name='C:\\fixture\\input.txt';
  const fake=helper({plain:true});
  await acl.assertPlainWindowsFile(name,fake);
  assert.equal(fake.calls[0].args.at(-1),'plain-file');
  assert.ok(!fake.calls[0].args.includes(name));
  assert.equal(fake.calls[0].options.env.SNS_ACL_DIR,name);
  for(const value of [{},{plain:false},{plain:'true'}])await assert.rejects(acl.assertPlainWindowsFile(name,helper(value)),storage);
  if(process.platform==='win32'){
    await acl.assertPlainWindowsFile(__filename);
    await assert.rejects(acl.assertPlainWindowsFile(__dirname),storage);
  }
});
