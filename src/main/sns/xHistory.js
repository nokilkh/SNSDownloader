const {calendarDay,dayMs,addRange,closedRanges,subtractPendingDays,qualityOnly}=require('./coverage');
const {isCoverageComplete}=require('./backupResult');
const firstDay=Date.parse('2006-03-21')/dayMs;
const cooldownMs=900000;
const iso=day=>new Date(day*dayMs).toISOString().slice(0,10);

function dateSearchUrl(handle,from,until) {
  const query=encodeURIComponent(`from:${handle} since:${from} until:${until}`);
  return 'https://x.com/search?q='+query+'&f=live';
}

async function runXWithCooldown({read,save,signal,waitUntilRunning,ensureStorage,onCooldown,onResume,wait}) {
  while(true){
    signal?.throwIfAborted();
    await waitUntilRunning?.();
    await ensureStorage?.();
    signal?.throwIfAborted();
    const result=await read();
    const saved=await save(result.posts,result);
    const batch=Array.isArray(saved)?{errors:saved}:saved || {};
    const errors=[...new Set([...result.errors,...(batch.errors||[])])];
    if(!wait || errors.length!==1 || errors[0]!=='rate-limit')return {...result,batch,errors};
    onCooldown?.(cooldownMs);
    try{await wait(cooldownMs);}
    finally{onResume?.();}
  }
}

// Only a successful listing proves "searched". Unresolved content reopens
// individual days, including items omitted entirely by a subsequent search.
async function scanHistory({ranges=[],searchedRanges=ranges,reopened=[],pending=[],search,save,commit,commitCoverage,
  report=()=>{},now=Date.now(),floor=firstDay,until,wait,accountFloor=()=>firstDay,
  signal,waitUntilRunning,ensureStorage,onResume}){
  const today=calendarDay(now);
  let end=Math.min(until??today+1,today+1),days=Infinity;
  const remaining=new Map(pending.map(p=>[p.key,p]));
  const gaps=()=>[...remaining.values()].filter(p=>!qualityOnly(p));
  const relevant=()=>gaps().filter(p=>p.day==null ||
    (p.day>=floor && p.day<(until??today+1)));
  ranges=subtractPendingDays(closedRanges(ranges,today),[...gaps(),...reopened.map(day=>({day}))]);
  searchedRanges=closedRanges(searchedRanges,today);
  while(end>Math.max(floor,accountFloor())){
    const covered=ranges.find(([a,b])=>a<end && end<=b);
    if(covered){end=covered[0];continue;}
    const prior=ranges.filter(([,b])=>b<end).at(-1);
    const monthStart=Date.parse(iso(end-1).slice(0,7)+"-01")/dayMs;
    const start=Math.max(monthStart,floor,accountFloor(),end-days,prior?.[1]??floor);
    const window={from:iso(start),through:iso(end-1)};
    const result=await runXWithCooldown({
      signal,wait,waitUntilRunning,ensureStorage,onResume,
      onCooldown:()=>report({...window,state:'cooldown'}),
      read:async()=>{
        report({...window,state:'searching'});
        const listing=await search(iso(start-1),iso(end));
        const errors=new Set(listing.errors);
        if(!errors.size && listing.coverage && !isCoverageComplete(listing.coverage))errors.add('x-date-unverified');
        const posts=listing.posts.filter(post=>{
          const time=Date.parse(post.date);
          if(Number.isFinite(time))return calendarDay(time)>=start && calendarDay(time)<end;
          errors.add('x-date-unverified');
          return false;
        });
        return {posts,errors:[...errors],size:listing.posts.length};
      },
      save:async posts=>{
        const batch=await save(posts);
        for(const key of batch?.resolvedKeys||[])remaining.delete(key);
        for(const p of batch?.pending||[])remaining.set(p.key,p);
        return batch;
      }
    });
    const unresolved=[...remaining.values()];
    if(result.errors.length){
      if(unresolved.length)await commitCoverage?.({searchedRanges,completeRanges:subtractPendingDays(ranges,gaps()),pending:unresolved});
      report({...window,state:'pending'});
      return result.errors;
    }
    if(result.size>=200 && end-start===1){
      report({...window,state:'pending'});
      return ['x-date-unverified'];
    }
    if(result.size>=200){
      days=Math.ceil((end-start)/2);
      continue;
    }
    const sealedEnd=Math.min(end,today);
    searchedRanges=addRange(searchedRanges,start,sealedEnd);
    ranges=subtractPendingDays(addRange(ranges,start,sealedEnd),gaps());
    signal?.throwIfAborted();
    await commitCoverage?.({searchedRanges,completeRanges:ranges,pending:unresolved});
    await commit?.(ranges);
    end=start;
    days=Infinity;
  }
  if(relevant().length){report({state:'pending'});return ['history-pending'];}
  report({state:'searched'});
  return [];
}
module.exports={scanHistory,dateSearchUrl,runXWithCooldown,getCooldownMs:()=>cooldownMs};
