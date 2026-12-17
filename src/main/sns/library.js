const {randomUUID,createHash}=require('node:crypto');
const fs=require('node:fs/promises');
const path=require('node:path');
const {scan,fileName,validateArchiveTarget,trashPostFolders}=require('./archive');
const {mapLimit}=require('./concurrency');

const pageSize=60;
const normalize=text=>String(text||'').normalize('NFKC').toLowerCase();
const expired=()=>Error('selection-expired');
const identity=post=>JSON.stringify([post.platform,post.accountId || post.account.toLowerCase()]);
const dated=time=>Number.isFinite(time)?new Date(time+28800000).toISOString().slice(0,10):'';
const categories=['image','video','text','story'];

function summarize(record){
  const {platform,account,accountId,id,date,kind,media,contentMissing,missing}=record;
  const timestamp=Date.parse(date),archiveDay=dated(timestamp);
  const story=platform==='IG' && (kind==='story'||/^https:\/\/(?:www\.)?instagram\.com\/stories\//i.test(record.url));
  const mediaTypes=[...new Set(media.map(m=>m.type).filter(t=>t==='image'||t==='video'))];
  const textOnly=!media.length && !contentMissing && !missing && Boolean(record.text?.trim());
  const types=story?['story']:textOnly?['text']:mediaTypes;
  const card={exportId:record.snapshot.exportId,platform,account,accountId,id,date,kind,timestamp,archiveDay,
    story,textOnly,textPreview:(record.text||'').trim().slice(0,500),mediaTypes,missing,
    hasAlt:media.some(m=>m.altState==='present'),hasError:Boolean(contentMissing || media.some(m=>m.error || m.upgradeError)),
    highlightTitles:[...new Set((record.memberships||[]).map(m=>m?.title).filter(Boolean))],
    versionCount:record.versionCount??record.versions.length};
  const search=normalize([record.text,...media.map(m=>m.alt)].filter(Boolean).join('\n'));
  return {card,types,search,key:identity(record),snapshot:record.snapshot,
    files:media.map(({file,type})=>({file,type}))};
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

async function createLibraryIndex(root,{rootGen,signal,read=scan,onScan,validate=validateArchiveTarget}={}){
  const generation=randomUUID(),paths=new Map(),exports=new Map(),byId=new Map();
  let query,selection;
  const raw=await read(root,{signal,rootGen,omitVersions:true});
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
    return {generation,accounts:[...accounts.values()],size:byId.size};
  }
  async function present(folder,item){
    const file=fileName(item.file) && path.join(folder,item.file);
    if(!file || !await fs.lstat(file).then(s=>s.isFile(),()=>false))return {...item,available:false};
    const key=createHash('sha256').update('media:'+file).digest('hex').slice(0,32);
    paths.set(key,file);
    return {...item,available:true,href:'sns-media://archive/'+key};
  }
  async function cardView({snapshot,card,files}){
    let preview,hasError=card.hasError;
    for(const file of files){
      const item=await present(snapshot.folder,file);
      if(!item.available)hasError=true;
      else preview ||= {type:item.type,href:item.href};
    }
    return {...card,hasError,preview};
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
    const {platform,account,accountId,id,kind,date,observed,url,contentMissing,missing,memberships,versions}=record;
    const current={platform,account,accountId,id,kind,date,observed,url,contentMissing,missing,memberships,exportId,
      archiveDay:dated(Date.parse(date))};
    const value=version===-1?record:versions[version];
    const media=await mapLimit(value.media,8,m=>present(snapshot.folder,m),{signal});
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
    for(const [key,file] of paths)if(folders.has(path.dirname(file)))paths.delete(key);
    query?.controller.abort(expired());
    query=null;selection=null;
  }
  return {generation,paths,exports,summary,queryLibrary,getPostDetail,prepareSelection,consumeSelection,remove};
}

async function deleteBatches(root,targets,{trash=trashPostFolders,onProgress,...options}){
  const result={deleted:[],missing:[],failed:[],unprocessed:targets.length};
  for(let i=0;i<targets.length && !options.signal?.aborted;i+=250){
    const chunk=targets.slice(i,i+250);
    onProgress?.({current:i+1,total:targets.length});
    const batch=await trash(root,chunk,{...options,onItem:offset=>{
      if(offset && (offset%25===0 || offset===chunk.length-1))onProgress?.({current:i+offset+1,total:targets.length});
    }});
    for(const field of ['deleted','missing','failed']){
      result[field].push(...batch[field]);
      result.unprocessed-=batch[field].length;
    }
  }
  return result;
}
module.exports={createLibraryIndex,deleteBatches};
