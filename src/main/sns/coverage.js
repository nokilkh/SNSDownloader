const {createHash}=require('node:crypto');
const fs=require('node:fs/promises');
const path=require('node:path');
const {mapLimit}=require('./concurrency');

const dayMs=86400000;
const calendarDay=time=>Math.floor((time+28800000)/dayMs);
const validDay=n=>Number.isSafeInteger(n) && Math.abs(n)<100000000;
const dateDay=value=>Date.parse(value)/dayMs;

function dayInAccount(day,account){
  if(!validDay(day))return !account.since && !account.until;
  return (!account.since || day>=dateDay(account.since)) && (!account.until || day<=dateDay(account.until));
}

function qualityOnly(item){
  return validDay(item.day) && !item.missingSlots && item.mediaIds?.length>0 && item.issues?.length>0 &&
    item.issues.every(code=>['audio-unverified','video-quality-unverified','quality-upgrade-failed'].includes(code));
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
  skippedOutside=0,unknownDate=0,rangeStart=null,
  seen=resolved+failed+skippedForeign+skippedOutside+unknownDate,failedIds=[],reachedEnd=stop==='end',errors=[],
  requireEmptyEvidence=false,identityVerified=false,operationVerified=false,paginationVerified=false,emptyVerified=false}={}) {
  const proof=requireEmptyEvidence && !seen ?
    {requireEmptyEvidence,identityVerified,operationVerified,paginationVerified,emptyVerified}:null;
  const boundary=stop==='date-cutoff' && ['posts','reels'].includes(scope) && pages>0 &&
    skippedOutside>0 && Number.isFinite(Date.parse(rangeStart));
  const complete=(!proof || (stop==='end' && pages>0 && Object.values(proof).every(value=>value===true))) &&
    (reachedEnd || boundary) && !errors.length && !failed && !unknownDate && seen===resolved+skippedForeign+skippedOutside;
  const state=stop==='stopped'?'stopped':complete?(seen?'verified':'empty'):resolved?'partial':'unverified';
  return {scope,state,stop,pages,seen,resolved,failed,skippedForeign,failedIds,reachedEnd,...proof,
    ...(rangeStart || skippedOutside || unknownDate?{rangeStart,skippedOutside,unknownDate}:{})};
}

const journalKey='coverageInvalidationV1';
const coverageKey=hash=>'backupCoverageV1.'+hash;
const rootDigest=({real,dev,ino,birthtimeMs})=>createHash('sha256')
  .update(JSON.stringify([real,dev,ino,birthtimeMs])).digest('hex');

// A handle may change or collide. Only derive keys for the scanned stable ID
// and the physical Library volume, never for a similarly named backup root.
function planCoverageInvalidation(targets,{root,accounts=[],activeRoot=false}){
  const changes=[];
  for(const target of targets){
    const {platform,account,accountFolder,accountId,postId,rootIdentity,exportId}=target;
    if(platform!=='X' || !rootIdentity || !root?.real ||
      ['dev','ino','birthtimeMs'].some(k=>rootIdentity[k]!==root[k]) ||
      typeof accountId!=='string' || !/^\d+$/.test(accountId) || !/^\d+$/.test(postId))continue;
    const keys=new Set(accounts.filter(a=>a.platform==='X' && a.accountId===accountId).map(a=>a.key));
    const suffix='__'+accountId;
    const old=accountFolder!==account && accountFolder?.endsWith(suffix)?accountFolder.slice(0,-suffix.length):accountFolder;
    for(const name of [account,old])if(typeof name==='string' && /^\w{1,15}$/.test(name))keys.add('X:'+name.toLowerCase());
    const hashes=[...keys].map(key=>coverageIdentity(root,{key},accountId)).filter(Boolean);
    if(!hashes.length)continue;
    const location=target.folder && path.relative(root.real,target.folder).split(path.sep);
    changes.push({exportId,accountId,location,postKey:'X:'+accountId+':'+postId,
      day:validDay(target.calendarDay)?target.calendarDay:null,hashes,activeRoot});
  }
  return changes;
}

// An interrupted batch may include failed or undispatched items. Reconcile
// only its recorded relative paths, without scanning or changing any files.
async function resolveCoverageIntent(journal,library,backup){
  const root=await fs.realpath(library);
  const checkRoot=async()=>{
    if(rootDigest({real:root,...await fs.stat(root)})!==journal.prepared)throw Error('storage');
  };
  await checkRoot();
  const activeRoot=await fs.realpath(backup).catch(()=>null)===root;
  if(!Array.isArray(journal.changes) || journal.changes.length>250)throw Error('storage');
  const results=await mapLimit(journal.changes,8,async({location,...change})=>{
    if(!Array.isArray(location) || location.length!==5 || location[0]!=='X' ||
      location.some(name=>typeof name!=='string' || !/^[\w-]+$/.test(name)) ||
      !location[4].endsWith('__'+change.postKey.split(':')[2]))return null;
    let folder=root;
    for(const name of location){
      folder=path.join(folder,name);
      const stat=await fs.lstat(folder).catch(error=>{
        if(error.code==='ENOENT')return null;
        throw error;
      });
      if(!stat)return {...change,activeRoot};
      if(!stat.isDirectory() || stat.isSymbolicLink())return null;
    }
    return null;
  });
  await checkRoot();
  return {version:1,changes:results.filter(Boolean)};
}

function invalidateDeletedCoverage(previous,changes){
  const matches=changes.filter(c=>c.accountId===previous.accountId);
  if(!matches.length)return previous;
  const removed=new Set(matches.map(c=>c.postKey));
  const scopes={...previous.scopes};
  delete scopes.posts;
  const reopened=[...new Set([...(previous.reopened||[]),...matches.map(c=>c.day)])];
  return {...previous,verifiedRange:null,listingRange:null,scopes,reopened,
    pending:(previous.pending||[]).filter(item=>!removed.has(item.key)),
    xHistory:{...previous.xHistory,complete:subtractPendingDays(previous.xHistory?.complete,matches)}};
}

function recoverCoverageInvalidations(store,{journal=store.get(journalKey),save=(key,value)=>store.set(key,value)}={}){
  if(!journal)return;
  if(journal.version!==1 || !Array.isArray(journal.changes))throw Error('storage');
  const groups=new Map(),affected=new Set();
  for(const change of journal.changes){
    if(change.activeRoot)affected.add(change.accountId);
    for(const hash of change.hashes){
      if(!/^[a-f0-9]{64}$/.test(hash))throw Error('storage');
      if(!groups.has(hash))groups.set(hash,[]);
      groups.get(hash).push(change);
    }
  }
  for(const [hash,changes] of groups){
    const key=coverageKey(hash),prior=store.get(key);
    const {accountId}=changes[0];
    const legacy=!prior && store.get('xHistoryHK.'+hash);
    if(!prior && !Array.isArray(legacy))continue;
    if(prior && (prior.version!==1 || prior.accountId!==accountId))continue;
    const previous=prior || {version:1,accountId,legacyProof:true,xHistory:{searched:normalizeRanges(legacy),complete:[]}};
    save(key,invalidateDeletedCoverage(previous,changes));
  }
  if(affected.size){
    const rows=store.get('accounts')||[];
    let changed=false;
    const next=rows.map(row=>{
      if(row.platform!=='X' || !row.result || !affected.has(row.accountId))return row;
      changed=true;
      return {...row,result:{...row.result,rangeChanged:true}};
    });
    if(changed)save('accounts',next);
  }
  save(journalKey,null);
}

// Legacy ranges prove enumeration only. Never infer coverage of an empty day
// from the age of a neighbouring post.
function readCoverage(store,root,account,accountId,{verifiedDays=[],pending=[],today=calendarDay(Date.now())}={}) {
  const hash=coverageIdentity(root,account,accountId);
  const key=hash && coverageKey(hash);
  const prior=key && store.get(key);
  const valid=prior?.version===1 && prior.accountId===accountId;
  const legacy=!prior && hash && account.platform==='X' ? store.get('xHistoryHK.'+hash,[]) : [];
  const searched=closedRanges(valid?prior.xHistory?.searched:legacy,today);
  // Recovery runs before the archive has been scanned. On the first normal
  // read, retain legacy evidence for unaffected days only.
  const fromLegacy=valid && prior.legacyProof===true;
  const proven=valid && !fromLegacy ? closedRanges(prior.xHistory?.complete,today) :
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
  // Older versions subtracted even quality-only days. Restore only closed
  // dates actually searched, keeping deletions and real gaps authoritative.
  const restored=valid && !fromLegacy?gaps.filter(item=>qualityOnly(item) &&
    searched.some(([a,b])=>a<=item.day && item.day<b)).map(({day})=>[day,day+1]):[];
  const excluded=gaps.filter(item=>!qualityOnly(item));
  if(valid && Array.isArray(prior.reopened))excluded.push(...prior.reopened.map(day=>({day})));
  const value={version:1,accountId,verifiedRange:valid?prior.verifiedRange:null,scopes:valid?prior.scopes||{}:{},
    listingRange:valid?prior.listingRange:null,
    ...(valid && Array.isArray(prior.reopened)?{reopened:prior.reopened}:{}),
    xHistory:{searched,complete:subtractPendingDays([...proven,...restored],excluded)},pending:gaps};
  const journal=hash && store.get(journalKey);
  const changes=journal?.changes?.filter(c=>c.hashes.includes(hash))||[];
  return {key,value:invalidateDeletedCoverage(value,changes)};
}

module.exports={normalizeRanges,addRange,subtractRange,subtractPendingDays,closedRanges,rangeContains,qualityOnly,
  journalKey,rootDigest,resolveCoverageIntent,planCoverageInvalidation,invalidateDeletedCoverage,recoverCoverageInvalidations,
  coverageIdentity,readCoverage,calendarDay,dayInAccount,dayMs,listingCoverage};
