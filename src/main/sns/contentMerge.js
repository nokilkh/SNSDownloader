// Evidence only ranks observations from the current enumeration.
const evidence=Symbol('field evidence');
const variants=Symbol('media variants');
const ranks={playlist:1,fallback:1,embed:2,listing:3,web:4,detail:5};

function sourceText(value,{sourceKind='listing',confirmedEmpty=false}={}) {
  if(typeof value==='string' && value.length)return {text:value,textState:'present'};
  return {text:'',textState:confirmedEmpty && ranks[sourceKind]>=3?'empty':'unknown'};
}

function state(record,field) {
  const explicit=record?.[field+'State'];
  if(explicit==='unknown' || explicit==='na')return 'unknown';
  if(explicit==='empty')return record.contentVerified===false || ranks[record.sourceKind]<3?'unknown':'empty';
  return typeof record?.[field]==='string' && record[field].length?'present':'unknown';
}

function priority(record) {
  const rank=ranks[record?.sourceKind] || 3;
  return [record?.contentVerified===false?Math.min(2,rank):rank,Number(record?.observedSequence)||0];
}

function prefer(a,b) {
  const left=priority(a),right=priority(b);
  return right[0]>left[0] || (right[0]===left[0] && right[1]>=left[1]);
}

function choose(a,b,field,context) {
  const sa=state(a,field),sb=state(b,field);
  if(sa==='unknown' && sb==='unknown')return !a || prefer(a,b)?b:a;
  if(sb==='unknown')return a || b;
  if(sa==='unknown' || context?.archived)return b;
  const left=a[evidence] || context?.existing || a;
  const right=b[evidence] || context?.incoming || b;
  return prefer(left,right)?b:a;
}

function mergeTextField(existing,incoming,context) {
  const value=choose(existing,incoming,'text',context);
  const textState=state(value,'text');
  return {text:textState==='present'?value.text:'',textState};
}

function mergeAltField(existing,incoming,context={}) {
  if((context.platform && context.platform!=='X') || (incoming.type && incoming.type!=='image'))return {altState:'na'};
  const value=choose(existing,incoming,'alt',context);
  const altState=state(value,'alt');
  return altState==='present'?{altState,alt:value.alt}:{altState};
}

function fieldEvidence(value,parent) {
  if(value?.[evidence])return value[evidence];
  const {sourceKind,observedSequence,contentVerified}=parent;
  return {sourceKind,observedSequence,contentVerified};
}

// Keep each source's own fallback ordering, including X's orig-first URLs.
// Ranking only the winner would let worker timing reorder the remaining URLs.
function mergeVariants(previous,item,old,next) {
  const groups=(media,parent)=>media?.[variants] || (media?[{
    urls:media.urls || [],area:(media.width||0)*(media.height||0),
    direct:Boolean(media.directBest),priority:priority(parent)
  }]:[]);
  const ordered=[...groups(previous,old),...groups(item,next)].sort((a,b)=>
    b.area-a.area || b.direct-a.direct || b.priority[0]-a.priority[0] ||
    b.priority[1]-a.priority[1] || JSON.stringify(a.urls).localeCompare(JSON.stringify(b.urls)));
  const seen=new Set(),unique=[];
  for(const group of ordered){
    if(group.urls.every(url=>seen.has(url)))continue;
    unique.push(group);
    for(const url of group.urls)seen.add(url);
  }
  return {urls:[...seen],[variants]:unique};
}

function mergePost(existing,incoming,context={}) {
  const next={...incoming,observedSequence:incoming.observedSequence ?? context.observedSequence ?? 0};
  const old=existing || {};
  if(existing && ['id','platform','accountId'].some(k=>old[k]!==next[k]))throw Error('identity');
  const [secondary,primary]=!existing || prefer(old,next)?[old,next]:[next,old];
  const selected=choose(existing,next,'text');
  const post={...secondary,...primary,...mergeTextField(existing,next),
    [evidence]:fieldEvidence(selected,selected),
    kind:[old.kind,next.kind].includes('reel')?'reel':primary.kind,
    date:primary.date || secondary.date || null,url:primary.url || secondary.url,
    expected:Math.max(old.expected||0,next.expected||0),
    memberships:[...new Map([...(secondary.memberships||[]),...(primary.memberships||[])].map(m=>[m.id,m])).values()]
      .sort((a,b)=>String(a.id).localeCompare(String(b.id)))};
  const items=new Map((old.media||[]).map(m=>[m.id,{...m}]));
  for(const item of next.media||[]){
    const previous=items.get(item.id);
    const fields={platform:post.platform,existing:old,incoming:next};
    const chosen=choose(previous,item,'alt',fields);
    const area=m=>(m?.width||0)*(m?.height||0);
    const ranking=previous && (area(item)-area(previous) ||
      (item.fps||0)-(previous.fps||0) || (item.bitrate||0)-(previous.bitrate||0) ||
      Number(!!item.variantVerified)-Number(!!previous.variantVerified) ||
      Number(!!item.directBest)-Number(!!previous.directBest));
    const useNew=!previous || ranking>0 || (!ranking && primary===next);
    const [first,other]=useNew?[item,previous]:[previous,item];
    const media={...other,...first,...mergeVariants(previous,item,old,next),
      directBest:Boolean(first.directBest),
      order:first.order || other?.order || 0,ext:first.ext || other?.ext,
      videoUseTool:Boolean(first.videoUseTool || other?.videoUseTool),
      [evidence]:fieldEvidence(chosen,chosen===item?next:old)};
    if(item.type==='video' && previous){
      // Never lose positive audio evidence to an incomplete later listing.
      const audio=[previous.expectedAudio,item.expectedAudio];
      media.expectedAudio=audio.includes('required')?'required':audio.includes('none')?'none':'unknown';
      media.variantVerified=Boolean(first.variantVerified);
      media.variants=[...new Map([...(first.variants||[]),...(other.variants||[])].map(v=>[JSON.stringify(v),v])).values()];
      media.urls=[...new Set([...(first.urls||[]),...media.urls])];
    }
    delete media.alt;
    Object.assign(media,mergeAltField(previous,item,fields));
    items.set(item.id,media);
  }
  post.media=[...items.values()].sort((a,b)=>a.order-b.order || String(a.id).localeCompare(String(b.id)));
  if(post.media.filter(m=>m.type==='video').length>1)for(const m of post.media)m.videoUseTool=false;
  post.contentMissing=Boolean(selected.contentMissing);
  return post;
}

function revisionValue(record) {
  const alt=Object.create(null);
  if(record.platform==='X')for(const m of record.media){
    if(m.type==='image' && state(m,'alt')!=='unknown')alt[m.id]=state(m,'alt')==='empty'?'':m.alt;
  }
  return {...mergeTextField(null,record),alt};
}

function contentChanged(before,after) {
  const a=revisionValue(before),b=revisionValue(after);
  return (a.textState!=='unknown' && b.textState!=='unknown' && a.text!==b.text) ||
    Object.keys(a.alt).some(id=>Object.hasOwn(b.alt,id) && b.alt[id]!==a.alt[id]);
}

function postSignature(post) {
  return JSON.stringify([post.kind,post.date,post.url,post.parent,post.expected||0,Boolean(post.contentMissing),
    mergeTextField(null,post),post.sourceKind,post.contentVerified,
    (post.memberships||[]).map(m=>[m.id,m.title]).sort(),
    post.media.map(m=>[m.id,m.order,m.type,m.ext,m.altState,m.alt,m.width,m.height,m.sourceWidth,m.sourceHeight,
      Boolean(m.directBest),Boolean(m.videoUseTool),m.urls,m.fps,m.bitrate,m.expectedAudio,m.duration,
      m.codec,m.audioCodec,m.sourceVariantId,m.variantVerified,m.variants])]);
}

module.exports={sourceText,mergePost,mergeTextField,mergeAltField,revisionValue,contentChanged,postSignature};
