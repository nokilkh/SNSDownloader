const {randomUUID}=require('node:crypto');

function createOperationCoordinator({onBegin,hasPending=()=>false}={}){
  const terminalPending=new Map();
  const unsaved=()=>!current && (terminalPending.size>0 || hasPending());
  let current=null,quitting=false,shutdownPromise;
  const isCurrentOperation=id=>Boolean(current && current.id===id);
  function assertIdle(){
    if(current?.kind==='deleting')throw Error('busy-deleting');
    if(quitting || current)throw Error('busy');
    if(unsaved())throw Error('storage');
  }
  function beginOperation(kind,options={}){
    assertIdle();
    if(!['backing-up','deleting'].includes(kind))throw Error('invalid-operation');
    onBegin?.(kind);
    let resolve;
    const completion=new Promise(done=>{resolve=done;});
    current={...options,id:randomUUID(),kind,completion,resolve,controller:new AbortController(),
      acceptingProgress:true,activePosts:new Map(),terminal:new Set(),accountKeys:new Set(options.accountKeys)};
    return current;
  }
  function requestStop(runId){
    if(!isCurrentOperation(runId))return false;
    current.acceptingProgress=false;
    current.kind='stopping';
    current.controller.abort();
    return true;
  }
  function finishOperation(runId){
    if(!isCurrentOperation(runId))return false;
    const run=current;
    current=null;
    run.acceptingProgress=false;
    run.resolve();
    return true;
  }
  function getOperationState(){
    if(unsaved())return {kind:'storage-error',busy:true};
    return {kind:current?.kind || (quitting?'stopping':'idle'),busy:Boolean(current || quitting)};
  }
  function shutdown({timeoutMs=10000,stop,drain,flush,onTimeout}={}){
    if(shutdownPromise)return shutdownPromise;
    quitting=true;
    const run=current;
    // Install the shared promise before abort handlers can re-enter shutdown.
    shutdownPromise=Promise.resolve().then(async()=>{
      const timer=setTimeout(()=>onTimeout?.(),timeoutMs);
      try{
        await Promise.allSettled([run?.completion,stop?.()]);
        await drain?.();
        await flush?.();
      }catch(error){
        quitting=false;
        shutdownPromise=null;
        throw error;
      }finally{clearTimeout(timer);}
    });
    if(run)requestStop(run.id);
    return shutdownPromise;
  }
  return {terminalPending,assertIdle,beginOperation,isCurrentOperation,requestStop,finishOperation,getOperationState,shutdown,
    get current(){return current;},get quitting(){return quitting;}};
}

function createResultWriter(operations,{accounts,write,emit,delay=400}){
  const pendingResults=new Map(),{terminalPending}=operations;
  let sequence=0,timer=null;
  function flushResults(){
    clearTimeout(timer);
    timer=null;
    const updates=new Map(terminalPending);
    for(const [key,update] of pendingResults){
      const run=operations.current;
      if(!operations.isCurrentOperation(update.runId) || !run.acceptingProgress ||
        !run.accountKeys.has(key) || run.terminal.has(key))pendingResults.delete(key);
      else updates.set(key,update);
    }
    if(!updates.size)return;
    const rows=accounts();
    const matched=new Set();
    const next=rows.map(row=>{
      const update=updates.get(row.key);
      if(!update)return row;
      matched.add(row.key);
      const result={...update.result};
      if(!result.success && row.result?.success)result.success=row.result.success;
      return {...row,result,...(update.accountId?{accountId:update.accountId}:{})};
    });
    if(matched.size!==updates.size)throw Error('storage');
    write(next);
    for(const [key,update] of updates){
      const pending=update.terminal?terminalPending:pendingResults;
      if(pending.get(key)?.sequence===update.sequence)pending.delete(key);
    }
    emit();
  }
  function setResult(account,result,{runId,immediate=true,terminal=false}={}){
    if(!operations.isCurrentOperation(runId))return false;
    const run=operations.current,key=account.key;
    if(!run.accountKeys.has(key) || run.terminal.has(key) || (!terminal && !run.acceptingProgress))return false;
    if(terminal){
      run.terminal.add(key);
      pendingResults.delete(key);
    }
    const pending=terminal?terminalPending:pendingResults;
    pending.set(key,{runId,accountKey:key,sequence:++sequence,terminal,
      result:structuredClone(result),accountId:result.accountId || account.accountId});
    if(immediate)flushResults();
    else if(!timer)timer=setTimeout(()=>{
      // Keep the update pending if the settings store temporarily rejects a write.
      try{flushResults();}catch{}
    },delay);
    return true;
  }
  return {setResult,flushResults};
}

module.exports={createOperationCoordinator,createResultWriter};
