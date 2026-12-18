const test=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const {fixture,post}=require('./sns-main-fixture');
const {runFile,toolIssue}=require('../src/main/sns/sources');
const {safeDiagnostic,safeErrorCode,classifyToolDiagnostic,createDiagnosticCollector}=require('../src/main/sns/diagnostics');
const {runChecked}=require('../scripts/run-checked');
const sentinel='SYNTHETIC_PRIVATE_SENTINEL';
const sensitive=['Authorization: Bearer '+sentinel,'Cookie: value='+sentinel,
  'https://example.invalid/file?signature='+sentinel,'/synthetic/'+sentinel,'C:\\synthetic\\'+sentinel].join('\n');
function clean(value){
  assert.equal(JSON.stringify(value).includes(sentinel),false);
  if(value instanceof Error){
    assert.equal(String(value).includes(sentinel),false);
    for(const key of ['cause','spawnargs','path','env','stdout','argv'])assert.equal(key in value,false);
  }
}

test('the log projection keeps only fixed codes, booleans and non-negative counters',()=>{
  const raw=Object.assign(Error(sensitive,{cause:Error(sensitive)}),{spawnargs:[sensitive],stdout:sensitive,
    env:{test:sentinel},stderrBytes:10,failed:1,removed:-1,remaining:sentinel,stderrTruncated:true});
  assert.deepEqual(safeDiagnostic(raw),{code:'failed',stderrBytes:10,failed:1,stderrTruncated:true});
  for(const value of [raw,{code:sensitive},sensitive,Error('busy '+sensitive),Error('invalid-path '+sentinel)]){
    assert.equal(safeErrorCode(value),'failed');
    clean(safeDiagnostic(value));
  }
  for(const code of ['invalid-account','busy-deleting','invalid-date-order','invalid-x-values','selection-expired',
    'invalid-path','invalid-post-link','no-encryption','busy','storage'])assert.equal(safeErrorCode(Error(code)),code);
});

test('a split 429 and a split header survive truncation only as a category and counts',()=>{
  const collector=createDiagnosticCollector({stderrLimit:4});
  const text=sensitive+'\nHTTP/2 429 Too Many Requests';
  for(const chunk of [text.slice(0,28),text.slice(28,-19),text.slice(-19),'x'.repeat(50000)])collector.write(Buffer.from(chunk));
  const result=collector.result();
  clean(result);
  assert.equal(result.stderrTruncated,true);
  assert.equal(result.stderrBytes,Buffer.byteLength(text)+50000);
  assert.equal(result.rateLimited,true);
  assert.equal(classifyToolDiagnostic(result),'rate-limit');
  const split=createDiagnosticCollector();
  split.write('HTTP Error 4');
  split.write('29');
  assert.equal(split.result().rateLimited,true);
  assert.equal(classifyToolDiagnostic({stdout:'[bad '+sentinel}),'extractor');
});

test('success preserves exact stdout for internal parsing and redacts stderr',async()=>{
  const body=JSON.stringify({id:'123',text:'legitimate payload',value:sensitive});
  const result=await runFile(process.execPath,['-e',
    'process.stderr.write(process.argv[1]);process.stdout.write(process.argv[2])',sensitive,body]);
  assert.equal(result.stdout,body);
  assert.equal(JSON.parse(result.stdout).id,'123');
  clean(result.stderr);
  clean(safeDiagnostic(result));
});

test('spawn, exit, malformed output and timeout do not propagate raw fields or exceptions',async()=>{
  const runner=(code,opts)=>runFile(process.execPath,['-e',code,sensitive],opts);
  await assert.rejects(runner('process.stdout.write(process.argv[1]);process.stderr.write(process.argv[1]+" HTTP 429");process.exitCode=3'),
    err=>{clean(err);return toolIssue(err)==='rate-limit' && err.message==='nonzero-exit';});
  await assert.rejects(runner('process.stdout.write(process.argv[1])',{format:'jsonl',onRecord:assert.fail}),
    err=>{clean(err);return err.killReason==='invalid-output';});
  await assert.rejects(runner('setTimeout(()=>{},30000)',{timeout:80}),
    err=>{clean(err);return safeErrorCode(err)==='timeout';});
  await assert.rejects(runFile(path.join(__dirname,sentinel),[sensitive]),
    err=>{clean(err);return err.toolError && toolIssue(err)==='missing-tool';});
});

test('sync script processes ignore stdin, bound output and categorize every unsuccessful exit',()=>{
  for(const [result,reason] of [[{error:{code:'ETIMEDOUT'}},'timeout'],[{error:{code:'ENOBUFS'}},'output-limit'],
    [{error:Error(sensitive)},'spawn'],[{signal:'SIGTERM'},'signal'],[{status:1},'nonzero-exit']]){
    let options;
    const run=(_exe,_args,value)=>{options=value;return {...result,stdout:sensitive,stderr:sensitive};};
    assert.throws(()=>runChecked('synthetic',[],{run}),error=>{clean(error);return error.message===reason;});
    assert.equal(options.stdio[0],'ignore');
    assert.equal(options.shell,false);
    assert.equal(options.timeout,20000);
    assert.ok(options.maxBuffer<=1024*1024);
  }
});

test('IPC catches sync throws and rejected promises without changing synchronous state or known codes',async t=>{
  let mode='throw';
  const f=await fixture(t,{shell:{openExternal(){
    const error=Object.assign(Error(sensitive,{cause:Error(sensitive)}),{spawnargs:[sensitive]});
    if(mode==='throw')throw error;
    return Promise.reject(mode==='known'?Error('storage'):error);
  }}});
  assert.equal(f.state().then,undefined);
  const call=()=>f.call('source',post.url);
  const safe=err=>{clean(err);return err.message==='failed';};
  assert.throws(call,safe);
  mode='reject';
  await assert.rejects(call(),safe);
  mode='known';
  await assert.rejects(call(),{message:'storage'});
  assert.throws(()=>f.call('save-account','X','bad handle'),{message:'invalid-account'});
  assert.throws(()=>f.call('source','not a post'),{message:'invalid-post-link'});
});

test('Windows process tree termination uses System32, a five second limit and a single fallback',async()=>{
  const {EventEmitter}=require('node:events');
  const {compileFunction}=require('node:vm');
  const {createRequire}=require('node:module');
  const filename=require.resolve('../src/main/sns/sources');
  const local=createRequire(filename);
  const source=require('node:fs').readFileSync(filename,'utf8');
  for(const cause of ['success','spawn','timeout','nonzero']){
    let kills=0,invoked;
    const spawn=(exe,args,options)=>{
      invoked={exe,args,options};
      const killer=new EventEmitter();
      queueMicrotask(()=>{
        if(cause==='spawn')killer.emit('error',Error(sensitive));
        killer.emit('close',cause==='success'?0:cause==='timeout'?null:1);
      });
      return killer;
    };
    const load=id=>id==='node:child_process'?{spawn}:id==='./windowsAcl'?{
      system32:()=>local(id).system32('C:\\Windows')
    }:local(id);
    const kill=compileFunction(source+'\nreturn killProcessTree;',['require','process','module'],{filename})(
      load,{platform:'win32'},{});
    await kill({pid:42,kill(signal){assert.equal(signal,'SIGKILL');kills++;}});
    assert.equal(invoked.exe,'C:\\Windows\\System32\\taskkill.exe');
    assert.deepEqual(invoked.args,['/pid','42','/T','/F']);
    assert.equal(invoked.options.timeout,5000);
    assert.equal(invoked.options.stdio[0],'ignore');
    assert.equal(invoked.options.shell,false);
    assert.equal(kills,cause==='success'?0:1);
  }
});

test('timeout keeps rate-limit evidence for login without sending raw stderr',()=>{
  const {accessStatus}=require('../src/main/sns/login');
  const collector=createDiagnosticCollector();
  collector.write(sensitive+' HTTP/2 4');
  collector.write('29');
  const error={...collector.result(),code:'ETIMEDOUT',killReason:'timeout',name:'TimeoutError'};
  assert.equal(accessStatus(null,error),'rate-limit');
  clean(error);
});
