const {mapLimit}=require('./concurrency');
const {calendarDay,dayInAccount}=require('./coverage');
const {hasBlockingGap,hasRetryableGap,isRetryableIssue}=require('./backupResult');

const emptySummary=()=>({failed:0,missing:0,lowQuality:0,unknownAlt:0});
const keyOf=p=>[p.platform,p.accountId,p.id].join(':');
const unresolvedAlt=(m,platform)=>platform==='X' && m.type==='image' &&
  !['present','empty','na'].includes(m.altState) && !m.alt;
const slotCount=value=>Number.isSafeInteger(value) && value>0?value:0;

// records and pending must come from the same root identity. Local evidence
// takes precedence over an older pending entry for the same post.
async function buildRetryPlan(account,records,previousPending=[],{signal,verify}={}){
  const posts=new Map(),days=new Set(),summary=emptySummary();
  const plan={posts,days,summary,hasWork:false};
  if(!/^\d+$/.test(account.accountId || ''))return plan;
  const prefix=account.platform+':'+account.accountId+':';
  const seen=new Set();
  function add(key,day,entry){
    posts.set(key,{...entry,day});
    if(Number.isSafeInteger(day))days.add(day);
    plan.hasWork=true;
  }
  await mapLimit([...records],8,async record=>{
    const key=keyOf(record);
    if(record.platform!==account.platform || record.accountId!==account.accountId ||
      !/^\d+$/.test(record.id) || seen.has(key))return;
    seen.add(key);
    const day=calendarDay(Date.parse(record.date));
    if(!dayInAccount(day,account))return;
    const checked=await verify?.(record);
    const verification=checked?.verification || checked;
    const mediaIds=new Set(),altIds=new Set();
    const media=new Map(record.media.map(m=>[m.id,m]));
    for(const item of media.values()){
      const valid=verification?.get(item.id);
      if(valid===false || valid===null || hasBlockingGap(item)){
        mediaIds.add(item.id);
        if(valid===false || item.error || item.integrity==='invalid')summary.failed++;
        else if(!item.file)summary.missing++;
        else summary.lowQuality++;
      }else if(unresolvedAlt(item,account.platform)){
        altIds.add(item.id);
        summary.unknownAlt++;
      }
    }
    const missingSlots=Math.max(slotCount(record.missing),slotCount(record.expected)-media.size);
    const refreshContent=Boolean(record.contentMissing);
    summary.missing+=missingSlots+Number(refreshContent);
    const allowAlbumRecovery=record.platform==='TikTok' && record.media.some(m=>m.type==='video' && m.error && !m.file);
    if(mediaIds.size || altIds.size || missingSlots || refreshContent){
      add(key,day,{mediaIds,missingSlots,altIds,refreshAlt:Boolean(altIds.size),refreshContent,allowAlbumRecovery});
    }
  },{signal});
  for(const item of previousPending){
    if(!item.key?.startsWith(prefix) || !/^\d+$/.test(item.key.slice(prefix.length)) || seen.has(item.key) ||
      !dayInAccount(item.day,account) || !item.issues?.some(isRetryableIssue))continue;
    const mediaIds=new Set(item.mediaIds || []);
    const missingSlots=slotCount(item.missingSlots);
    summary.failed+=mediaIds.size;
    summary.missing+=missingSlots || Number(!mediaIds.size);
    add(item.key,item.day,{mediaIds,missingSlots,altIds:new Set(),refreshAlt:false,
      refreshContent:!mediaIds.size && !missingSlots,allowAlbumRecovery:false});
  }
  return plan;
}

function retrySnapshot(post,prior,entry){
  const existing=new Map((prior?.media || []).map(m=>[m.id,m]));
  const offered=new Map(post.media.map(m=>[m.id,m]));
  const allowed=new Set(),selected=[];
  const album=entry.allowAlbumRecovery && post.platform==='TikTok' && post.url?.endsWith('/photo/'+post.id) &&
    prior?.url?.endsWith('/video/'+post.id) && post.media.length && post.media.every(m=>m.type==='image');
  const fresh=[...offered.keys()].filter(id=>!existing.has(id) && !entry.mediaIds.has(id));
  const slots=Math.min(entry.missingSlots,prior?.missing ?? entry.missingSlots);
  // Do not guess which files fill a gap if a listing replaces known IDs
  // or has grown beyond the confirmed number of slots.
  const fill=slots>0 && fresh.length<=slots && (!prior || !post.expected || post.expected<=prior.expected) &&
    [...existing.keys()].every(id=>offered.has(id));
  for(const item of offered.values()){
    const old=existing.get(item.id);
    if(old && !hasRetryableGap(old,post.platform))continue;
    if(entry.mediaIds.has(item.id) || (!old && (album || fill))){
      allowed.add(item.id);
      selected.push(item);
    }else if(old && entry.altIds.has(item.id) && unresolvedAlt(old,post.platform)){
      selected.push(item);
    }
  }
  if(!selected.length && (!entry.refreshContent || (!prior && offered.size)))return null;
  return {post:{...post,media:selected,expected:album?post.expected:prior?.expected ?? (entry.mediaIds.size+entry.missingSlots),
    contentMissing:entry.refreshContent && post.contentMissing},allowed};
}

function invalidateRetryCache(cache,accounts,changes){
  const affected=new Set(changes.filter(c=>c.activeRoot).map(c=>c.accountId));
  for(const row of accounts)if(row.platform==='X' && affected.has(row.accountId))cache.delete(row.key);
}

function retryState(account,summary){
  const result=account.result;
  if(!summary && !result?.rangeChanged){
    summary=result?.retrySummary;
    if(!summary){
      summary=emptySummary();
      for(const issue of result?.postIssues || []){
        if(!issue.url)continue;
        summary.failed+=slotCount(issue.failed);
        summary.missing+=slotCount(issue.limited);
      }
      if(result?.retryable && !summary.failed && !summary.missing && account.platform==='X' &&
        !result.reasons?.length)summary.unknownAlt=1;
    }
  }
  const retrySummary=summary || emptySummary();
  return {...account,retrySummary,canRetry:Object.values(retrySummary).some(v=>v>0)};
}

module.exports={invalidateRetryCache,buildRetryPlan,retrySnapshot,retryState};
