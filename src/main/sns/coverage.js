const {createHash}=require('node:crypto');

const dayMs=86400000;
const calendarDay=time=>Math.floor((time+28800000)/dayMs);
const validDay=n=>Number.isSafeInteger(n) && Math.abs(n)<100000000;
const dateDay=value=>Date.parse(value)/dayMs;

function dayInAccount(day,account){
  if(!validDay(day))return !account.since && !account.until;
  return (!account.since || day>=dateDay(account.since)) && (!account.until || day<=dateDay(account.until));
}

function normalizeRanges(ranges) {
  const merged=[];
  if(!Array.isArray(ranges))return merged;
  const valid=ranges.filter(r=>Array.isArray(r) && r.length===2 && r.every(validDay) && r[0]<r[1]);
  for(const [start,end] of valid.sort((a,b)=>a[0]-b[0])){
    const last=merged.at(-1);
    if(last && start<=last[1])last[1]=Math.max(last[1],end);
    else merged.push([start,end]);
  }
  return merged;
}
function addRange(ranges,start,end) {
  return normalizeRanges([...normalizeRanges(ranges),[start,end]]);
}
function subtractRange(ranges,start,end) {
  const valid=normalizeRanges(ranges);
  if(!validDay(start) || !validDay(end) || start>=end)return valid;
  return valid.flatMap(([a,b])=>end<=a || start>=b ? [[a,b]] :
    [[a,start],[end,b]].filter(([l,r])=>l<r));
}
function subtractPendingDays(ranges,pending=[]) {
  let result=normalizeRanges(ranges);
  for(const day of new Set(pending.map(p=>p?.day))){
    if(!validDay(day))return [];
    result=subtractRange(result,day,day+1);
  }
  return result;
}
function closedRanges(ranges,today=calendarDay(Date.now())) {
  return normalizeRanges(ranges).filter(([a])=>a<today).map(([a,b])=>[a,Math.min(b,today)]);
}
function rangeContains(previous,requested) {
  if(!previous || !requested)return false;
  const bounds=r=>[r.since==null?-Infinity:dateDay(r.since),r.until==null?Infinity:dateDay(r.until)];
  const [a,b]=bounds(previous),[c,d]=bounds(requested);
  return a<=c && c<=d && d<=b;
}
function coverageIdentity(root,account,accountId) {
  if(!root?.real || root.dev==null || root.ino==null || !account?.key ||
     typeof accountId!=='string' || !/^\d+$/.test(accountId))return null;
  return createHash('sha256').update(JSON.stringify([root.real,root.dev,root.ino,account.key,accountId])).digest('hex');
}

function listingCoverage(scope,{stop='end',pages=0,resolved=0,failed=0,skippedForeign=0,
  seen=resolved+failed+skippedForeign,failedIds=[],reachedEnd=stop==='end',errors=[]}={}) {
  const complete=reachedEnd && !errors.length && !failed && seen===resolved+skippedForeign;
  const state=stop==='stopped'?'stopped':complete?(seen?'verified':'empty'):resolved?'partial':'unverified';
  return {scope,state,stop,pages,seen,resolved,failed,skippedForeign,failedIds,reachedEnd};
}

// Legacy ranges prove enumeration only. Never infer coverage of an empty day
// from the age of a neighbouring post.
function readCoverage(store,root,account,accountId,{verifiedDays=[],pending=[],today=calendarDay(Date.now())}={}) {
  const hash=coverageIdentity(root,account,accountId);
  const key=hash && 'backupCoverageV1.'+hash;
  const prior=key && store.get(key);
  const valid=prior?.version===1 && prior.accountId===accountId;
  const legacy=!prior && hash && account.platform==='X' ? store.get('xHistoryHK.'+hash,[]) : [];
  const searched=closedRanges(valid?prior.xHistory?.searched:legacy,today);
  const proven=valid ? closedRanges(prior.xHistory?.complete,today) :
    normalizeRanges(verifiedDays.filter(day=>searched.some(([a,b])=>a<=day && day<b)).map(day=>[day,day+1]));
  const items=new Map();
  const prefix=account.platform+':'+accountId+':';
  if(!prior && searched.length && Array.isArray(account.result?.postIssues)){
    for(const issue of account.result.postIssues){
      const match=/^https:\/\/x\.com\/(\w+)\/status\/(\d+)$/.exec(issue?.url);
      if(!match || match[1].toLowerCase()!==account.handle?.toLowerCase() || !(issue.failed || issue.limited))continue;
      const key=prefix+match[2];
      items.set(key,{key,day:null,scope:'posts',mediaIds:[],issues:['unavailable']});
    }
  }
  for(const item of [...(valid && Array.isArray(prior.pending)?prior.pending:[]),...pending]){
    if(typeof item?.key!=='string' || !item.key.startsWith(prefix) || !/^\d+$/.test(item.key.slice(prefix.length)))continue;
    const mediaIds=Array.isArray(item.mediaIds)?item.mediaIds.filter(id=>typeof id==='string' && /^[\w.-]{1,128}$/.test(id)):[];
    const issues=Array.isArray(item.issues)?item.issues.filter(v=>['unavailable','media-rate-limit','post-incomplete','media-invalid','media-unverified','quality-upgrade-failed','content-unverified','audio-unverified','video-quality-unverified'].includes(v)):[];
    items.set(item.key,{key:item.key,day:validDay(item.day)?item.day:null,scope:'posts',mediaIds,
      ...(Number.isSafeInteger(item.missingSlots) && item.missingSlots>0?{missingSlots:item.missingSlots}:{}),
      issues:issues.length?issues:['unavailable']});
  }
  const gaps=[...items.values()];
  return {key,value:{version:1,accountId,verifiedRange:valid?prior.verifiedRange:null,scopes:valid?prior.scopes||{}:{},
    xHistory:{searched,complete:subtractPendingDays(proven,gaps)},pending:gaps}};
}

module.exports={normalizeRanges,addRange,subtractRange,subtractPendingDays,closedRanges,rangeContains,
  coverageIdentity,readCoverage,calendarDay,dayInAccount,dayMs,listingCoverage};
