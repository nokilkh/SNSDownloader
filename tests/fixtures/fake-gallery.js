const fs=require('node:fs');
function output(args,sample){
  const exists=suffix=>fs.existsSync(sample+'.'+suffix);
  const read=suffix=>fs.readFileSync(sample+(suffix?'.'+suffix:''),'utf8');
  const write=(suffix,text='')=>fs.writeFileSync(sample+'.'+suffix,text);
  if(args.includes('--version'))return exists('version')?read('version'):'1.32.22';
  const url=args.at(-1);
  const jar=args.indexOf('--cookies');
  if(jar>=0){
    const file=args[jar+1];
    if(process.platform!=='win32' && (fs.statSync(file).mode&0o777)!==0o600)throw Error();
    const content=fs.readFileSync(file,'utf8');
    if(!content.includes('auth_token')||!content.includes('ct0'))throw Error();
  }
  if(url.includes('/search?')){
    if(jar<0)throw Error();
    if(args.includes('extractor.twitter.ratelimit=abort'))write('search-args','extractor.twitter.ratelimit=abort');
    write('search-url',url);
    const query=new URL(url).searchParams.get('q');
    const handle=/^from:(\w+) /.exec(query)?.[1];
    if(!handle)throw Error('Invalid search fixture');
    if(handle==='range_example' && exists('auto-old')){
      const from=/since:(\S+)/.exec(query)?.[1],until=/until:(\S+)/.exec(query)?.[1];
      return from<'2018-10-01' && until>'2018-09-30'?read('auto-old'):'[]';
    }
    return read('search.'+handle);
  }
  if(url.endsWith('/tweets')){
    if(exists('timeline-count'))write('timeline-count',String(Number(read('timeline-count'))+1));
    if(exists('timeline-first')){
      fs.renameSync(sample+'.timeline-first',sample+'.timeline-first-used');
      write('timeline-called');
      return read('timeline-first-used');
    }
    if(exists('timeline-limited-once')||exists('timeline-limited')){
      fs.rmSync(sample+'.timeline-limited-once',{force:true});
      write('timeline-called');
      return '[[-1,{"error":"AbortExtraction","message":"Rate limit exceeded"}]]';
    }
    if(exists('blocked'))return '[[-1,{"error":"AuthRequired","message":"authenticated cookies needed"}]]';
  }
  if(exists('blocked') && url.endsWith('/posts') && read('blocked')==='all')
    return '[[-1,{"error":"HttpError","message":"403 Forbidden"}]]';
  return read();
}
function createGalleryRunner(sample,node){
  const {runFileStream,decode}=require('../../src/main/sns/sources');
  const {recordParser}=require('../../src/main/sns/records');
  const runner=async(_name,args,signal,timeout,env,stream)=>{
    // Only the full-history sweep avoids starting Node once per month.
    // Keep the signed query checks, fixture side effects and real stream parser.
    if(args.at(-1)?.startsWith('https://x.com/search?') && fs.existsSync(sample+'.auto-old')){
      signal?.throwIfAborted();
      const parser=recordParser({...stream,decode});
      await parser.write(Buffer.from(output(args,sample)));
      await parser.end();
      return {stdout:'',stderr:''};
    }
    return runFileStream(node,[__filename,...args],{
      signal,timeout,env:{...require('../../src/main/sns/toolPolicy').buildToolEnvironment(node),SNS_SMOKE_FIXTURE:sample},...stream
    });
  };
  runner.resolve=()=>({path:__filename,stamp:__filename});
  return runner;
}

// The full-history adapter reads hundreds of synthetic months in-process.
// Hold one validated file for this reader so those months do not each start
// a Windows ACL helper. External processes and writable files stay isolated.
function installHistoryReader(history,credentials,sample,getJar,registry){
  const scope=new (require('node:async_hooks').AsyncLocalStorage)();
  const {scanHistory}=history;
  const {createCredentialProvider}=credentials;
  history.scanHistory=options=>{
    if(!fs.existsSync(sample+'.auto-old'))return scanHistory(options);
    const reader=createCredentialProvider(getJar,{platform:'X',signal:options.signal,registry});
    return reader.withReadOnlyFile(file=>scope.run({file,content:reader.validate()},()=>scanHistory(options)));
  };
  credentials.createCredentialProvider=(get,options)=>{
    const provider=createCredentialProvider(get,options);
    if(options?.platform!=='X')return provider;
    return {...provider,withReadOnlyFile:async fn=>{
      const lease=scope.getStore();
      if(!lease)return provider.withReadOnlyFile(fn);
      if(!fs.existsSync(sample+'.auto-old') || provider.validate()!==lease.content)throw Error('fixture changed');
      return fn(lease.file);
    }};
  };
  return ()=>{
    history.scanHistory=scanHistory;
    credentials.createCredentialProvider=createCredentialProvider;
  };
}

module.exports={createGalleryRunner,installHistoryReader};
if(require.main===module){
  try{process.stdout.write(output(process.argv.slice(2),process.env.SNS_SMOKE_FIXTURE));}
  catch{process.exitCode=4;}
}
