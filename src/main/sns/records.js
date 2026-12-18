// Split the outer gallery-dl array only. Preserve -1 errors and complete
// records before a failed exit, malformed record or truncated stream.
const {createWorkBudget}=require('./workBudget');
function recordParser({maxTotalBytes,maxRecords,budget=createWorkBudget({
  ...(maxTotalBytes!=null?{output:maxTotalBytes}:{}),...(maxRecords!=null?{records:maxRecords}:{})
}),format='array',maxRecordBytes=8*1024*1024,onRecord,decode=JSON.parse}) {
  const lines=format==='jsonl',decoder=new TextDecoder('utf-8',{fatal:true});
  let state='open',depth=0,quoted=false,escape=false,parts=[],bytes=0;
  function append(text){
    bytes+=Buffer.byteLength(text);
    if(bytes>maxRecordBytes)budget.stop();
    if(text)parts.push(text);
  }
  async function flush(){
    const text=parts.join('').trim();
    parts=[];bytes=0;
    if(!text && lines)return;
    budget.consume('records');
    const item=decode(text);
    if(!lines && !Array.isArray(item))throw Error('invalid-record');
    await onRecord(item);
  }
  async function parse(text){
    let start=0;
    for(let i=0;i<text.length;i++){
      const c=text[i];
      if(lines){
        if(c==='\n'){append(text.slice(start,i));await flush();start=i+1;}
        continue;
      }
      if(state!=='record'){
        start=i+1;
        if(/\s/.test(c))continue;
        if(state==='open' && c==='['){state='first';continue;}
        if(state==='first' && c===']'){state='done';continue;}
        if(state==='after' && c===','){state='next';continue;}
        if(state==='after' && c===']'){state='done';continue;}
        if(!['first','next'].includes(state) || c!=='[')throw Error('invalid-array');
        start=i;state='record';
      }
      if(quoted){
        if(escape)escape=false;
        else if(c==='\\')escape=true;
        else if(c==='"')quoted=false;
      }else if(c==='"')quoted=true;
      else if(c==='[' || c==='{')depth++;
      else if((c===']' || c==='}') && --depth===0){
        append(text.slice(start,i+1));await flush();start=i+1;state='after';
      }
    }
    if(lines || state==='record')append(text.slice(start));
  }
  return {async write(chunk){
    const length=Math.min(chunk.byteLength,budget.remaining('output'));
    budget.consume('output',length);
    await parse(decoder.decode(chunk.subarray(0,length),{stream:true}));
    if(length!==chunk.byteLength)budget.stop();
  },async end(){
    await parse(decoder.decode());
    if(lines)await flush();
    else if(state!=='done')throw Error('truncated-array');
  }};
}
module.exports={recordParser};
