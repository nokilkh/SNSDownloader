const RATE_LIMIT_PATTERN = /(?:\bHTTP(?:\/[\d.]+)?(?: Error)?\s+429\b|\b429\s+(?:too many requests|client error)\b|\bstatus(?:\s+code)?\s*[:=]?\s*429\b|(?<!\d)429(?=\s+rate[- ]?limit\b)|\brate[- ]?limit(?:ed|ing|s|error)?\b)/i;
const ACCESS_PATTERN = /login|authrequired|authorizationerror|authenticated cookies|could not authenticate|private account|sign in|\bHTTP(?:\/[\d.]+)?(?: Error)?\s+401\b/i;

const issues=new Set(['rate-limit','access','forbidden','storage','network','profile-unverified','extractor']);
const safeCodes=new Set([...issues,'invalid-account','invalid-path','invalid-post-link','invalid-date-order','invalid-date',
  'invalid-x-values','no-encryption','busy','busy-deleting','Forbidden','archive-changed','selection-expired',
  'invalid-cookie-file','missing-session','invalid-operation','manual-login','credential-save-failed','unverified',
  'aborted','expired','missing-tool','outdated-tool','unavailable','stale-operation','spawn','timeout','signal',
  'nonzero-exit','invalid-output','output-limit','cleanup','candidate','failed']);

function safeErrorCode(error){
  try{
    if(safeCodes.has(error?.code))return error.code;
    if(safeCodes.has(error?.message))return error.message;
    if(safeCodes.has(error))return error;
    if(error?.name==='AbortError' || error?.code==='ABORT_ERR')return 'aborted';
    if(error?.name==='TimeoutError' || error?.code==='ETIMEDOUT')return 'timeout';
    if(error?.message==='Windows gallery-dl is still a candidate')return 'candidate';
    if(error?.code==='ENOENT' && error.toolError)return 'missing-tool';
    if(['EACCES','EIO','ENOSPC','EROFS','ENODEV'].includes(error?.code))return 'storage';
  }catch{}
  return 'failed';
}

function safeDiagnostic(event){
  const info={code:safeErrorCode(event)};
  for(const key of ['removed','remaining','failed','refused','exitCode','stderrBytes']){
    if(Number.isSafeInteger(event?.[key]) && event[key]>=0)info[key]=event[key];
  }
  for(const key of ['rateLimited','stderrTruncated']){
    if(typeof event?.[key]==='boolean')info[key]=event[key];
  }
  return info;
}

function processFailure(result){
  if(result.error?.code==='ETIMEDOUT')return 'timeout';
  if(result.error?.code==='ENOBUFS')return 'output-limit';
  if(result.error)return 'spawn';
  if(result.signal)return 'signal';
  if(result.status!==0)return 'nonzero-exit';
  return null;
}

function structuredStdoutIssue(stdout) {
  if (typeof stdout !== 'string') return null;
  const trimmed = stdout.trim();
  if (!trimmed.startsWith('[')) return null;
  let rows;
  try { rows = JSON.parse(trimmed); } catch { return null; }
  if (!Array.isArray(rows)) return null;
  const issues = rows
    .filter(row => Array.isArray(row) && row[0] === -1 && row[1] && typeof row[1] === 'object')
    .map(row => classifyToolDiagnostic({ error: row[1].error, message: row[1].message }));
  if (!issues.length) return null;
  return ['outdated-tool','missing-tool','rate-limit','access','forbidden','profile-unverified','storage','network']
    .find(issue => issues.includes(issue)) || issues[0];
}

function classifyToolDiagnostic(error) {
  if(error?.rateLimited===true)return 'rate-limit';
  if(issues.has(error?.diagnosticCode))return error.diagnosticCode;
  const structuredError = typeof error?.error === 'string' ? error.error : '';
  const message=error?.stderr || error?.message || error;
  const details=[structuredError,typeof message==='string'?message:''].filter(Boolean).join(' ').slice(-16000);
  if (error?.code === 'ENOENT') return 'missing-tool';
  if (['tool-capability-unverified','access','rate-limit','network','forbidden','missing-tool','outdated-tool','storage','unverified','expired','aborted'].includes(error?.code)) return error.code;
  if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || error?.killReason === 'maxBuffer') return 'extractor';
  if (error?.status===429 || error?.statusCode===429) return 'rate-limit';
  if (['media-invalid','media-unverified','archive-inconsistent','archive-conflict','quality-upgrade-failed','content-unverified'].includes(error?.code)) return error.code;
  if (error?.code === 'invalid-media') return 'media-invalid';
  if (error?.code === 'incomplete-media') return 'network';
  if (/^(?:RateLimitError)$/i.test(structuredError)) return 'rate-limit';
  if (/^(?:AuthRequired|AuthorizationError)$/i.test(structuredError)) return 'access';
  const stdoutIssue = structuredStdoutIssue(error?.stdout);
  if (stdoutIssue && ['outdated-tool','missing-tool','rate-limit','access','forbidden','profile-unverified','storage'].includes(stdoutIssue)) {
    return stdoutIssue;
  }
  if (RATE_LIMIT_PATTERN.test(details)) return 'rate-limit';
  if (ACCESS_PATTERN.test(details)) return 'access';
  if (/\b403 Forbidden\b|\bHTTP(?:\/[\d.]+)?(?: Error)?\s+403\b/i.test(details)) return 'forbidden';
  if (/^NotFoundError Requested user could not be found\b|^KeyError ['"]username['"]$/i.test(details)) return 'profile-unverified';
  if (/no space|enospc/i.test(details)) return 'storage';
  if (stdoutIssue === 'network') return 'network';
  if (error?.name === 'TimeoutError' || error?.killReason === 'timeout' || error?.code === 'ETIMEDOUT') return 'network';
  if (/network|connection|timeout|timed out|permission|resolve host|operation not permitted/i.test(details)) return 'network';
  return 'extractor';
}

// Only the short overlap is retained. No raw stderr crosses this boundary.
function createDiagnosticCollector({stderrLimit=256*1024}={}){
  let tail='',stderrBytes=0,diagnosticCode,hasError=false;
  const priority=['rate-limit','access','forbidden','profile-unverified','storage','network','extractor'];
  function write(chunk){
    stderrBytes+=Buffer.byteLength(chunk);
    const text=tail+chunk.toString('utf8');
    hasError ||= /\b(?:error|critical)\b|login required|authenticated cookies/i.test(text);
    for(let start=0;start<text.length;start+=15000){
      const issue=classifyToolDiagnostic({stderr:text.slice(Math.max(0,start-256),start+15000)});
      if(!diagnosticCode || priority.indexOf(issue)<priority.indexOf(diagnosticCode))diagnosticCode=issue;
    }
    tail=text.slice(-256);
  }
  function result(){
    const rateLimited=diagnosticCode==='rate-limit';
    return {stderr:stderrBytes?'[redacted]':'',stderrBytes,stderrTruncated:stderrBytes>stderrLimit,
      rateLimited,diagnosticCode:hasError || rateLimited?diagnosticCode:undefined};
  }
  return {write,result,issue:()=>diagnosticCode};
}

module.exports={classifyToolDiagnostic,safeErrorCode,safeDiagnostic,createDiagnosticCollector,processFailure};
