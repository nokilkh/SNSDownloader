const {calendarDay}=require('./coverage');

const createCounts=()=>({added:0,skipped:0,versions:0,upgraded:0,failed:0,limited:0});
const isRetryableIssue=issue=>['unavailable','post-incomplete','media-rate-limit','rate-limit','network','history-pending','audio-unverified','video-quality-unverified','media-invalid','media-unverified','quality-upgrade-failed','content-unverified'].includes(issue);
function hasBlockingGap(media) {
  return !media.file || Boolean(media.error || media.upgradeError) || media.quality!=='best' ||
    (media.integrity!=null && media.integrity!=='verified');
}
function hasRetryableGap(media,platform=media.platform || 'X') {
  return hasBlockingGap(media) || (platform==='X' && media.type==='image' && !['present','empty','na'].includes(media.altState));
}

function summarizeRecord(record,verification=new Map()) {
  const mediaIds=[],issues=new Set();
  let failed=0,limited=0;
  const items=new Map(record.media.map(m=>[m.id,m]));
  for(const media of items.values()){
    const invalid=verification.get(media.id)===false;
    if(!invalid && !hasBlockingGap(media))continue;
    if(invalid || !media.file || media.integrity==='invalid' || (media.error && media.error!=='media-unverified'))failed++;
    else limited++;
    if(/^[\w.-]{1,128}$/.test(media.id))mediaIds.push(String(media.id));
    const issue=media.error || media.upgradeError || media.qualityIssue;
    issues.add(issue==='rate-limit'?'media-rate-limit':
      ['audio-unverified','video-quality-unverified','media-invalid','media-unverified','quality-upgrade-failed'].includes(issue)?issue:'unavailable');
  }
  const missing=Math.max(0,record.missing||0,(record.expected||0)-items.size);
  limited+=missing+Number(Boolean(record.contentMissing));
  if(missing || record.contentMissing)issues.add('post-incomplete');
  if(record.contentMissing && record.text)issues.add('content-unverified');
  const key=[record.platform,record.accountId,record.id].join(':');
  const day=calendarDay(Date.parse(record.date));
  const pending=issues.size ? {key,day:Number.isFinite(day)?day:null,scope:'posts',mediaIds,...(missing?{missingSlots:missing}:{}),issues:[...issues]} : null;
  return {key,failed,limited,pending};
}

function collectPendingIssues(records,previousPending=[]) {
  const pending=new Map(previousPending.map(item=>[item.key,item]));
  for(const record of records){
    const summary=summarizeRecord(record);
    if(summary.pending)pending.set(summary.key,summary.pending);
    else pending.delete(summary.key);
  }
  return [...pending.values()];
}
function isCoverageComplete(coverage,{requireEmptyEvidence=false}={}) {
  if(!coverage)return false;
  if(coverage.scopes){
    const values=Object.values(coverage.scopes);
    return values.length>0 && !coverage.pending?.length && values.every(value=>isCoverageComplete(value,{requireEmptyEvidence}));
  }
  if((coverage.requireEmptyEvidence || requireEmptyEvidence) && (coverage.state==='empty' || !coverage.seen)){
    if(coverage.state!=='empty' || coverage.stop!=='end' || !coverage.reachedEnd || !(coverage.pages>0) ||
       coverage.seen!==0 || coverage.resolved!==0 || !['identityVerified','operationVerified','paginationVerified','emptyVerified']
         .every(key=>coverage[key]===true))return false;
  }
  const boundary=coverage.stop==='date-cutoff' && ['posts','reels'].includes(coverage.scope) &&
    coverage.pages>0 && coverage.skippedOutside>0 && Number.isFinite(Date.parse(coverage.rangeStart));
  return !coverage.rateLimited && !coverage.stderrTruncated && ['verified','empty'].includes(coverage.state) && !coverage.failed && !coverage.failedIds?.length &&
    !coverage.unknownDate && (coverage.reachedEnd!==false || boundary) &&
    (coverage.seen==null || coverage.seen===coverage.resolved+(coverage.skippedForeign||0)+(coverage.skippedOutside||0));
}
function finalizeAccountResult({status={},counts=createCounts(),reasons=[],postIssues=[],coverage,
  coverageComplete=isCoverageComplete(coverage),savedContent=false,stopped=false,fatalError=false,initializationFailed=false,
  now=new Date().toISOString(),retry=false}) {
  if(initializationFailed){
    counts={...createCounts(),failed:1};
    reasons=['storage'];
    fatalError=true;
    savedContent=false;
  }
  const issues=[...new Set(reasons)];
  const complete=!stopped && !fatalError && coverageComplete && !counts.failed && !counts.limited &&
    !issues.length && !postIssues.length;
  const phase=stopped?'stopped':complete?'complete':savedContent?'partial':'failed';
  return {...status,phase,counts:{...counts},reasons:issues,postIssues,
    success:complete && !retry?now:status.success};
}

function assessTimelineBoundary(listedPosts,{sinceMs,untilMs=Infinity,expectedAccountId,coverage}={}) {
  const seen=new Set(),dates=[];
  let hasInRange=false;
  for(const post of listedPosts){
    if(expectedAccountId && post.accountId!==expectedAccountId)continue;
    const time=Date.parse(post.date);
    if(!Number.isFinite(time) || !post.id || seen.has(post.id))continue;
    seen.add(post.id);
    if(time>=sinceMs && time<untilMs)hasInRange=true;
    if(!post.pinned && !post.is_pinned)dates.push(time);
  }
  const hasOrderingIssue=dates.some((time,i)=>i>0 && time>dates[i-1]);
  const hasOlder=dates.some(time=>time<sinceMs);
  const crossed=dates.some(time=>time>=sinceMs && time<untilMs) && dates.length>=3 && dates.slice(-2).every(time=>time<sinceMs);
  const verified=!hasOrderingIssue && ((coverage?.reachedEnd && isCoverageComplete(coverage)) ||
    (crossed && !coverage?.failed && coverage?.stop!=='unverified'));
  return {verified,hasInRange,hasOlder,hasOrderingIssue,reason:verified?null:'x-date-unverified'};
}

module.exports={createCounts,summarizeRecord,collectPendingIssues,finalizeAccountResult,isCoverageComplete,
  isRetryableIssue,hasBlockingGap,hasRetryableGap,assessTimelineBoundary};
