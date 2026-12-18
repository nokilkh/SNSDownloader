const {randomUUID,createHash}=require('node:crypto');
const fs=require('node:fs/promises');
const path=require('node:path');
const {scan,fileName,validateArchiveTarget,trashPostFolders}=require('./archive');
const {mapLimit}=require('./concurrency');
const {sourceURL}=require('./recordSchema');

const pageSize=60;
const normalize=text=>String(text||'').normalize('NFKC').toLowerCase();
const expired=()=>Error('selection-expired');
const identity=post=>JSON.stringify([post.platform,post.accountId || post.account.toLowerCase()]);
const dated=time=>Number.isFinite(time)?new Date(time+28800000).toISOString().slice(0,10):'';
const categories=['image','video','text','story'];

// Only return known categories. A stored tool error can contain arbitrary text.
function cardIssues(record){
  const issues=new Set();
  const {media,missing=0,expected}=record;
  if(missing || expected>media.length)issues.add('media-missing');
  if(expected!=null && expected!==media.length+missing)issues.add('metadata-corrupt');
  if(record.contentMissing || record.textState==='unknown')issues.add('content-unverified');
  for(const item of media){
    if(!item.file)issues.add('media-missing');
    if(record.platform==='X' && item.type==='image' && item.altState==='unknown')issues.add('alt-unverified');
    if(item.integrity==='invalid')issues.add('media-invalid');
    if(item.integrity==='unverified')issues.add('media-unverified');
    if(item.upgradeError)issues.add('quality-upgrade-failed');
    for(const reason of [item.error,item.qualityIssue]){
      if(!reason)continue;
      if(['media-invalid','media-unverified','audio-unverified','video-quality-unverified',
        'quality-upgrade-failed','storage','media-missing'].includes(reason))issues.add(reason);
      else if(reason==='archive-inconsistent')issues.add('metadata-corrupt');
      else if(reason==='unavailable' && !item.file)issues.add('media-missing');
      else issues.add('unknown');
    }
    if(item.quality==='limited' && !item.qualityIssue && !item.upgradeError && !item.error &&
      item.file && item.integrity!=='invalid')issues.add(item.type==='video'?'video-quality-unverified':'quality-unverified');
  }
  return [...issues];
}

function summarize(record){
  const {platform,account,accountId,id,date,kind,media,contentMissing,missing}=record;
  const timestamp=Date.parse(date),archiveDay=dated(timestamp);
  const story=platform==='IG' && (kind==='story'||/^https:\/\/(?:www\.)?instagram\.com\/stories\//i.test(record.url));
  const mediaTypes=[...new Set(media.map(m=>m.type).filter(t=>t==='image'||t==='video'))];
  const textOnly=!media.length && !contentMissing && !missing && Boolean(record.text?.trim());
  const types=story?['story']:textOnly?['text']:mediaTypes;
  const issues=cardIssues(record);
  const card={exportId:record.snapshot.exportId,platform,account,accountId,id,date,kind,timestamp,archiveDay,
    story,textOnly,textPreview:(record.text||'').trim().slice(0,500),mediaTypes,missing,
    hasAlt:media.some(m=>m.altState==='present'),hasError:issues.length>0,issues,
    highlightTitles:[...new Set((record.memberships||[]).map(m=>m?.title).filter(Boolean))],
    versionCount:record.versionCount??record.versions.length};
  const search=normalize([record.text,...media.map(m=>m.alt)].filter(Boolean).join('\n'));
  return {card,types,search,key:identity(record),snapshot:record.snapshot,
    files:media.map(({file,type,id,bytes,sha256,integrity})=>({file,type,id,bytes,sha256,integrity}))};
}

function matches({card,types,search,key},filters,term){
  const {platform,account,from,to,alt}=filters;
  if(filters.invalid || platform && platform!==card.platform || account && account!==key)return false;
  if((from||to) && (!card.archiveDay || from && card.archiveDay<from || to && card.archiveDay>to))return false;
  if(alt && !card.hasAlt)return false;
  if(filters.types && !categories.every(t=>filters.types.includes(t)) && !types.some(t=>filters.types.includes(t)))return false;
  return !term || search.includes(term);
}
function compare(oldest){
  return (a,b)=>{
    const x=a.card,y=b.card;
    if(Boolean(x.archiveDay)!==Boolean(y.archiveDay))return x.archiveDay?-1:1;
    if(x.archiveDay && x.timestamp!==y.timestamp)return (oldest?1:-1)*(x.timestamp-y.timestamp);
    return a.snapshot.folder.localeCompare(b.snapshot.folder);
  };
}

async function createLibraryIndex(root,{rootGen=0,signal,read=scan,onScan,validate=validateArchiveTarget}={}){
  const generation=randomUUID(),paths=new Map(),exports=new Map(),byId=new Map();
  let query,selection;
  const issues={corrupt:0,unsupported:0,missing:0,unavailable:0};
  const raw=await read(root,{signal,rootGen,omitVersions:true,onIssue:issue=>{
    const kind=Object.hasOwn(issues,issue.kind)?issue.kind:'unavailable';
    issues[kind]++;
  }});
  onScan?.(raw);
  for(const record of raw){
    const row=summarize(record),id=row.card.exportId;
    exports.set(id,row.snapshot);
    byId.set(id,row);
  }
  function summary(){
    const accounts=new Map();
    for(const {card:{platform,account,accountId},key} of byId.values()){
      if(!accounts.has(key))accounts.set(key,{platform,account,accountId});
    }
    return {generation,issues:{...issues},accounts:[...accounts.values()],size:byId.size};
  }
  async function present(snapshot,item,version=-1){
    const file=fileName(item.file) && path.join(snapshot.folder,item.file);
    const unavailable=issue=>({available:false,issue});
    if(!file)return unavailable(item.file?'metadata-corrupt':'media-missing');
    let identity;
    try{identity=await fs.lstat(file);}
    catch(error){return unavailable(error.code==='ENOENT'?'media-missing':'storage');}
    if(!identity.isFile() || identity.nlink!==1 || exports.get(snapshot.exportId)!==snapshot)
      return unavailable('storage');
    if(item.integrity==='invalid' || !identity.size || (item.bytes!=null && item.bytes!==identity.size)){
      return unavailable('media-invalid');
    }
    const key=createHash('sha256').update(JSON.stringify([snapshot.exportId,version,item.id,file])).digest('hex').slice(0,32);
    if(!paths.has(key))paths.set(key,{snapshot,file,identity,mediaId:item.id,version,type:item.type,
      bytes:item.bytes,sha256:item.sha256});
    return {available:true,href:'sns-media://archive/'+key};
  }
  async function cardView({snapshot,card,files}){
    const issues=new Set(card.issues);
    let preview;
    // Corrupt records are normally skipped by scan. A record can also change
    // between pages, in which case retain only its last validated summary.
    const saved=snapshot.metadataIdentity;
    if(saved){
      try{
        const current=await fs.lstat(path.join(snapshot.folder,'metadata.json'));
        if(!current.isFile() || current.nlink!==1 || ['dev','ino','size','mtimeMs'].some(k=>saved[k]!==current[k]))
          issues.add('metadata-changed');
      }catch(error){issues.add(error.code==='ENOENT'?'metadata-missing':'storage');}
      if(issues.has('metadata-changed') || issues.has('metadata-missing') || issues.has('storage'))
        return {...card,issues:[...issues],hasError:true};
    }
    for(const file of files){
      const item=await present(snapshot,file);
      if(!item.available)issues.add(item.issue);
      else preview ||= {type:file.type,href:item.href};
    }
    return {...card,issues:[...issues],hasError:issues.size>0,preview};
  }
  async function queryLibrary({generation:gen,filters={},offset=0,limit=pageSize,queryId,retain=[],includeAccounts=false}){
    if(gen!==generation || !Number.isSafeInteger(offset) || offset<0 || !Number.isInteger(limit) || limit<1 || limit>pageSize ||
      !Array.isArray(retain) || retain.length>50000 || retain.some(id=>typeof id!=='string'||id.length>64))throw expired();
    if(!queryId){
      if(!filters || offset || filters.types && (!Array.isArray(filters.types) || filters.types.length>4 ||
          filters.types.some(t=>!categories.includes(t))) ||
        typeof filters.query!=='undefined' && (typeof filters.query!=='string'||filters.query.length>65536))throw expired();
      const term=normalize(filters.query).trim();
      const rows=[...byId.values()].filter(row=>matches(row,filters,term)).sort(compare(filters.oldest));
      query?.controller.abort(expired());
      query={id:randomUUID(),controller:new AbortController(),rows,ids:new Set(rows.map(r=>r.card.exportId))};
      selection=null;
    }else if(queryId!==query?.id)throw expired();
    const current=query;
    const pageSignal=current.controller.signal;
    const records=await mapLimit(current.rows.slice(offset,offset+limit),8,cardView,
      {signal:signal?AbortSignal.any([signal,pageSignal]):pageSignal});
    if(query!==current)throw expired();
    return {generation,queryId:current.id,total:current.rows.length,records,offset,...(includeAccounts?summary():{}),retained:retain.filter(id=>current.ids.has(id))};
  }
  async function getPostDetail({generation:gen,exportId,version=-1}){
    const snapshot=exports.get(exportId);
    if(gen!==generation || !snapshot || !Number.isSafeInteger(version) || version< -1)throw expired();
    const {record}=await validate(root,snapshot,{expectedRootGen:rootGen,includeRecord:true});
    if(exports.get(exportId)!==snapshot || version>=record.versions.length)throw expired();
    const {platform,account,accountId,id,kind,date,observed,contentMissing,missing,memberships,versions}=record;
    const current={platform,account,accountId,id,kind,date,observed,url:sourceURL(record),contentMissing,missing,
      memberships:memberships?.map(({id,title})=>({id,title})),exportId,
      archiveDay:dated(Date.parse(date))};
    const value=version===-1?record:versions[version];
    const media=await mapLimit(value.media,8,async m=>{
      const {id,file,type,alt,altState,width,height,quality,qualityIssue,integrity,error,upgradeError}=m;
      const {available,href}=await present(snapshot,m,version);
      return {id,file,type,alt,altState,width,height,quality,qualityIssue,integrity,error,upgradeError,available,href};
    },{signal});
    return {current,versionSummaries:versions.map(({observed},index)=>({index,observed})),
      selectedVersion:{text:value.text,media,observed:value.observed}};
  }
  function prepareSelection(input){
    const {mode,queryId}=input;
    if(input.generation!==generation || !query || query.id!==queryId || !['matching','explicit'].includes(mode))throw expired();
    const list=mode==='matching'?input.excludedIds:input.ids;
    if(!Array.isArray(list)||list.length>50000 || list.some(id=>typeof id!=='string'||!query.ids.has(id)))throw expired();
    const unique=new Set(list);
    const ids=mode==='matching'?[...query.ids].filter(id=>!unique.has(id)):[...unique];
    if(!ids.length || ids.length!==input.count)throw expired();
    const receipt={generation,queryId,count:ids.length,selectionId:randomUUID()};
    selection={receipt,ids};
    return {...receipt,single:ids.length===1?byId.get(ids[0]).card:undefined};
  }
  function cancelSelection(receipt){
    if(!selection || Object.keys(selection.receipt).some(k=>receipt?.[k]!==selection.receipt[k]))return false;
    selection=null;
    return true;
  }
  function consumeSelection(receipt){
    if(!selection || !query || receipt.queryId!==query.id ||
      Object.keys(selection.receipt).some(k=>receipt[k]!==selection.receipt[k]))throw expired();
    const {ids}=selection;
    selection=null;
    if(ids.some(id=>!exports.has(id)))throw expired();
    return ids;
  }
  function remove(ids){
    const folders=new Set();
    for(const id of ids){
      folders.add(exports.get(id)?.folder);
      byId.delete(id);exports.delete(id);
    }
    for(const [key,{snapshot}] of paths)if(folders.has(snapshot.folder))paths.delete(key);
    query?.controller.abort(expired());
    query=null;selection=null;
  }
  return {generation,paths,exports,summary,queryLibrary,getPostDetail,prepareSelection,cancelSelection,consumeSelection,remove};
}

async function deleteBatches(root,targets,{trash=trashPostFolders,onProgress,beforeBatch,afterBatch,...options}){
  const result={deleted:[],missing:[],failed:[],unprocessed:targets.length};
  for(let i=0;i<targets.length && !options.signal?.aborted;i+=250){
    const chunk=targets.slice(i,i+250);
    onProgress?.({current:i+1,total:targets.length});
    const intent=beforeBatch?.(chunk);
    const batch=await trash(root,chunk,{...options,onItem:offset=>{
      if(offset && (offset%25===0 || offset===chunk.length-1))onProgress?.({current:i+offset+1,total:targets.length});
    }});
    afterBatch?.(intent,batch);
    for(const field of ['deleted','missing','failed']){
      result[field].push(...batch[field]);
      result.unprocessed-=batch[field].length;
    }
  }
  return result;
}
module.exports={createLibraryIndex,deleteBatches};
