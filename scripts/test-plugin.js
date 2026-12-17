const {spawnSync}=require('node:child_process');
const fs=require('node:fs');
const path=require('node:path');
const version='2026.08.19';
const pythonName=/^python(?:3(?:\.\d+)?)?(?:\.exe)?$/i;

function launcherPython(file){
  // Read only a short header, even for standalone binaries. Never run shell
  // commands or arbitrary options from a launcher.
  const fd=fs.openSync(file,'r');
  try{
    const head=Buffer.alloc(4096);
    const size=fs.readSync(fd,head);
    const line=head.toString('utf8',0,size).split('\n',1)[0].trim();
    if(!line.startsWith('#!'))return;
    const command=line.slice(2).trim();
    const viaEnv=/^\/(?:usr\/)?bin\/env\s+(?:-S\s+)?(\S+)$/.exec(command);
    if(viaEnv && pythonName.test(viaEnv[1]))return viaEnv[1];
    const exe=command.replace(/^"([^"]+)"$/,'$1');
    if(path.isAbsolute(exe) && pythonName.test(path.basename(exe)))return exe;
  }finally{fs.closeSync(fd);}
}

function* candidates(env,platform){
  if(env.SNS_TEST_PYTHON){
    yield [env.SNS_TEST_PYTHON];
    return;
  }
  const windows=platform==='win32';
  if(env.pythonLocation)yield ['python'];
  yield ['python3'];
  if(windows)yield ['py','-3'];

  const names=windows?['yt-dlp.exe','yt-dlp.cmd','yt-dlp.bat','yt-dlp']:['yt-dlp'];
  for(const entry of (env.PATH||env.Path||'').split(path.delimiter)){
    const dir=entry.replace(/^"([^"]+)"$/,'$1');
    if(!path.isAbsolute(dir))continue;
    for(const name of names){
      let file;
      try{
        file=fs.realpathSync(path.join(dir,name));
        if(!fs.statSync(file).isFile())continue;
        if(!windows)fs.accessSync(file,fs.constants.X_OK);
        const python=launcherPython(file);
        if(python)yield [python];
      }catch{continue;}
      // pip launchers can be binaries. Keep the interpreter's venv path intact.
      const bin=path.dirname(file);
      const siblings=windows?['python.exe']:['python3','python'];
      if(windows && path.basename(bin).toLowerCase()==='scripts')siblings.push('../python.exe');
      for(const sibling of siblings){
        const exe=path.resolve(bin,sibling);
        if(fs.existsSync(exe))yield [exe];
      }
    }
  }
  yield ['python'];
}

function testPlugin({env=process.env,platform=process.platform,run=spawnSync}={}){
  const options={env,encoding:'utf8',timeout:30000,windowsHide:true,shell:false};
  const tried=new Set();
  for(const [exe,...prefix] of candidates(env,platform)){
    if(tried.has(exe))continue;
    tried.add(exe);
    const probe=run(exe,[...prefix,'-B','-c','from yt_dlp.version import __version__; print(__version__)'],options);
    if(probe.status!==0 || probe.stdout.trim()!==version)continue;
    const result=run(exe,[...prefix,'-B',path.resolve('tests/fixtures/test_plugin.py'),
      path.resolve('resources/tiktok-plugins/sns/yt_dlp_plugins/extractor/sns_tiktok.py')],options);
    if(result.status===0 && result.stdout.trim().split(/\r?\n/).filter(x=>x==='OK').length===2)return;
    throw Error('Plugin fixture failed with yt-dlp=='+version+'. Expected two successful offline scenarios.');
  }
  const source=env.SNS_TEST_PYTHON?'The selected interpreter is unavailable or incompatible.':'No compatible Python found on PATH or via yt-dlp.';
  throw Error(source+' Set SNS_TEST_PYTHON to Python with yt-dlp=='+version+'.');
}

module.exports={testPlugin};
if(require.main===module){
  try{
    testPlugin();
    console.log('TikTok plugin tests passed (2 offline scenarios).');
  }catch(error){
    console.error(error.message);
    process.exitCode=1;
  }
}
