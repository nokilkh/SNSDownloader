const {target}=require('./sources');
const {postLink}=require('./postLink');
const {shortcodeId}=require('./instagramWeb');

const MAX_METADATA_BYTES=32*1024*1024;
const extensions=new Set(['jpg','jpeg','png','webp','gif','avif','heic','bmp','mp4','mkv','webm','mov','m4v']);
const fileName=file=>typeof file==='string' && /^media-[a-f0-9]{16}\.[a-z0-9]+$/.test(file) &&
  extensions.has(file.slice(file.lastIndexOf('.')+1));
const object=value=>Boolean(value && typeof value==='object' && !Array.isArray(value));
const decimal=value=>typeof value==='string' && /^\d{1,128}$/.test(value);
const count=value=>Number.isSafeInteger(value) && value>=0;
const sha=value=>typeof value==='string' && /^[0-9a-f]{64}$/i.test(value);
const optional=(value,test)=>value===undefined || test(value);
const oneOf=(value,...allowed)=>value===undefined || allowed.includes(value);
const label=value=>typeof value==='string' && value!=='.' && value!=='..' && /^[\w.+-]{1,128}$/.test(value);
const list=(items,max)=>Array.isArray(items) && items.length<=max;

function validDate(value){
  if(typeof value!=='string' || !/^\d{4}-\d\d-\d\d(?:[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)?)?$/.test(value))return false;
  const day=value.slice(0,10);
  return Number.isFinite(Date.parse(value)) && Number.isFinite(Date.parse(day)) &&
    new Date(day).toISOString().slice(0,10)===day;
}

// Invalid or unbound links never become a clickable source. Keep the original
// string on disk so older records can still be read and compared to Markdown v1.
function sourceURL(record){
  const {url,platform,id,account}=record;
  if(typeof url!=='string' || url.length>2048 || /[\s\\\x00-\x1f\x7f]/.test(url))return null;
  try{
    const link=postLink(url);
    if(link.platform!==platform || (link.account && link.account.handle.toLowerCase()!==account.toLowerCase()))return null;
    if(platform==='IG' && link.kind!=='story'){
      if(record.kind==='story' || shortcodeId(link.id)!==id)return null;
    }else if(link.id!==id)return null;
    return link.url;
  }catch{return null;}
}

function validateMediaEntry(item,{platform,files=new Map()}={}){
  if(!object(item) || !label(item.id) || !['image','video'].includes(item.type))return false;
  const {file,bytes,sha256,alt,altState}=item;
  if(file && typeof file!=='string')return false;
  if(file && (item.type==='video')!==/\.(?:mp4|mkv|webm|mov|m4v)$/.test(file))return false;
  if(!optional(file,fileName) || !optional(bytes,count) || !optional(sha256,sha) ||
    !optional(item.ext,v=>extensions.has(v) && (!file || file.endsWith('.'+v))) ||
    !optional(item.order,count) || !optional(item.integrityVersion,v=>[1,2].includes(v)) ||
    !oneOf(item.quality,'best','limited') || !oneOf(item.integrity,'verified','invalid','unverified') ||
    !oneOf(item.source,'direct','yt-dlp') || !oneOf(item.expectedAudio,'required','none','unknown') ||
    !oneOf(item.qualityIssue,null,'video-quality-unverified','audio-unverified','quality-upgrade-failed'))return false;
  if(!optional(alt,v=>typeof v==='string') || !oneOf(altState,'present','unknown','empty','na') ||
    (altState==='present' && !alt) || (alt && altState && altState!=='present'))return false;
  // Some legacy IG images carry a description. New captures only use X ALT.
  if(item.type!=='image' || platform!=='X'){
    const legacy=platform==='IG' && item.type==='image' && alt && (!altState || altState==='present');
    if(!legacy && (alt || !oneOf(altState,'na')))return false;
  }
  for(const key of ['width','height','sourceWidth','sourceHeight']){
    if(!optional(item[key],v=>count(v) && v<=1000000))return false;
  }
  if(!optional(item.videoEvidence,sha) || !optional(item.toolEvidence,sha) ||
    !oneOf(item.videoEvidenceVersion,2))return false;
  for(const key of ['fps','duration','bitrate','mtimeMs','sourceBitrate','sourceFps']){
    if(!optional(item[key],v=>Number.isFinite(v) && v>=0))return false;
  }
  for(const key of ['variantVerified','hasAudio','directBest','toolMismatch']){
    if(!optional(item[key],v=>typeof v==='boolean'))return false;
  }
  for(const key of ['audioCodec','codec','error','upgradeError','sourceVariantId']){
    if(!optional(item[key],label))return false;
  }
  if(file){
    const prior=files.get(file);
    if(prior && (prior.type!==item.type || (prior.bytes!=null && bytes!=null && prior.bytes!==bytes) ||
      (prior.sha256 && sha256 && prior.sha256!==sha256.toLowerCase())))return false;
    files.set(file,{type:item.type,bytes:bytes??prior?.bytes,sha256:sha256?.toLowerCase()??prior?.sha256});
  }
  return true;
}

function validateRevision(value,context){
  if(!object(value) || !list(value.media,10000) || !optional(value.observed,validDate) ||
    !optional(value.text,text=>typeof text==='string') || !oneOf(value.textState,'present','empty','unknown') ||
    (value.textState && Boolean(value.text)!==(value.textState==='present')))return false;
  const ids=new Set();
  for(const item of value.media){
    if(!validateMediaEntry(item,context) || ids.has(item.id))return false;
    ids.add(item.id);
  }
  return true;
}

function normalizeLegacyRecord(value){
  return {...value,text:value.text??'',textState:value.textState??(value.text?'present':'unknown'),
    expected:value.expected??value.media.length+(value.missing||0)};
}

function validateRecord(value,{omitVersions=false}={}){
  const corrupt={status:'corrupt'};
  if(!object(value) || !count(value.schema) || !value.schema)return corrupt;
  if(value.schema!==1 || (count(value.markdownVersion) && value.markdownVersion>2))return {status:'unsupported'};
  if(!['X','IG','TikTok'].includes(value.platform) || typeof value.account!=='string' ||
    !decimal(value.accountId) || !decimal(value.id) || (value.parent!=null && !decimal(value.parent)) ||
    (value.date!=null && value.date!=='unknown-date' && !validDate(value.date)) || !oneOf(value.kind,'post','reply','story','reel') ||
    !optional(value.expected,count) || !optional(value.missing,count) || !oneOf(value.contentMissing,true,false) ||
    !oneOf(value.markdownVersion,1,2) || !optional(value.markdownSha256,sha) ||
    (value.url!=null && typeof value.url!=='string') || !list(value.versions,10000))return corrupt;
  try{if(target(value.platform,value.account).handle!==value.account)return corrupt;}catch{return corrupt;}
  if(value.memberships!==undefined && (!list(value.memberships,10000) ||
    !value.memberships.every(m=>object(m) && typeof m.id==='string' && /^(?:highlight:|h)?\d{1,128}$/.test(m.id) &&
      typeof m.title==='string' && m.title.length<=65536)))return corrupt;
  const context={platform:value.platform,files:new Map()};
  if(!validateRevision(value,context) || !value.versions.every(v=>validateRevision(v,context)))return corrupt;
  const record=normalizeLegacyRecord(value);
  const repairable=value.date==='unknown-date' || !value.textState || value.expected==null || !value.markdownSha256 ||
    value.media.some(m=>m.file && (!m.quality || !m.sha256 || m.bytes==null)) || (value.url && !sourceURL(value));
  if(omitVersions){record.versionCount=record.versions.length;delete record.versions;}
  return {status:repairable?'repairable':'valid',record,files:context.files};
}

module.exports={validateMediaEntry,validateRevision,validateRecord,normalizeLegacyRecord,validDate,
  extensions,fileName,MAX_METADATA_BYTES,sourceURL};
