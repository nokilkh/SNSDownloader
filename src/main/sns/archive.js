const fs = require('node:fs/promises');
const {createReadStream} = require('node:fs');
const {isUtf8}=require('node:buffer');
const {openVerifiedFile,readBoundedFile}=require('./safeFile');
const path = require('node:path');
const {randomUUID,createHash} = require('node:crypto');
const {target, command, toolIssue} = require('./sources');
const {ytFlags,canonicalPostURL}=require('./toolPolicy');
const {limits,monitorStaging,exceeded}=require('./workBudget');
const {downloadMedia}=require('./mediaDownload');
const {mapLimit}=require('./concurrency');
const {calendarDay}=require('./coverage');
const {createCounts,hasRetryableGap:gap,summarizeRecord}=require('./backupResult');
const {mergeTextField,mergeAltField,contentChanged}=require('./contentMerge');
const {compareVideo,videoQuality,videoEvidence,sameVideoOffer,reusableVideo,betterVideoOffer,sameVideoStreams,
  toolVideoFormat,matchesTopFormat,matchesSize,videoEvidenceVersion,
  validateMediaFile,integrityVersion,compareResolution,meetsResolution,shouldAttemptUpgrade,isSafeReplacement}=require('./mediaQuality');

const {CURRENT_MARKDOWN_VERSION,markdownProjection,markdownDigest,renderMarkdownV2:renderArchiveMarkdown,
  classifyExistingMarkdown}=require('./archiveMarkdown');
const {extensions,fileName,validateRecord,MAX_METADATA_BYTES}=require('./recordSchema');
const {isDeepStrictEqual:same}=require('node:util');
const inside = (root,file) => {
  const rel = path.relative(root,file);
  return Boolean(rel) && !rel.startsWith('..'+path.sep) && rel!=='..' && !path.isAbsolute(rel);
};

function dateParts(value) {
  const day=typeof value==='string' && /^\d{4}-\d\d-\d\d/.exec(value)?.[0];
  if(!day || !Number.isFinite(Date.parse(value)) || !Number.isFinite(Date.parse(day)) ||
    new Date(day).toISOString().slice(0,10)!==day)return ['unknown-year','unknown-month','unknown-date'];
  const iso = new Date(Date.parse(value)+8*3600000).toISOString();
  return [iso.slice(0,4),iso.slice(5,7),iso.slice(0,10)+'_'+iso.slice(11,19).replaceAll(':','')];
}

// A canonical HK folder with matching identity is evidence left by a
// completed move. Never infer dates from the directory's filesystem time.
function recoveredDate(record) {
  if(!record)return null;
  if(dateParts(record.date)[0]!=='unknown-year')return record.date;
  const [year,month,name]=record.folder.split(path.sep).slice(-3);
  const match=/^(\d{4}-\d\d-\d\d)_(\d\d)(\d\d)(\d\d)__(\d+)$/.exec(name);
  if(!match || match[5]!==record.id)return null;
  const value=match[1]+'T'+match[2]+':'+match[3]+':'+match[4]+'+08:00';
  const [y,m,stamp]=dateParts(value);
  return year===y && month===m && name===stamp+'__'+record.id?new Date(value).toISOString():null;
}

const archiveError=code=>Object.assign(new Error(code),{code});
const samePost=(a,b)=>a.platform===b.platform && a.accountId===b.accountId && a.id===b.id;
const absent=error=>{if(error.code!=='ENOENT')throw error;return null;};

async function directory(root,parts,{create=true}={}) {
  let here=root;
  for(const name of parts){
    if(!name || /[\\/]/.test(name) || name==='.' || name==='..')throw archiveError('archive-conflict');
    here=path.join(here,name);
    if(!inside(root,here))throw archiveError('archive-conflict');
    if(create){
      try{await fs.mkdir(here);}catch(error){if(error.code!=='EEXIST')throw error;}
    }
    const stat=await fs.lstat(here);
    if(!stat.isDirectory() || stat.isSymbolicLink())throw archiveError('archive-conflict');
  }
  if(await fs.realpath(here)!==here)throw archiveError('archive-conflict');
  return here;
}

async function checkFolder(root,folder,post) {
  const parts=path.relative(root,folder).split(path.sep);
  if(!inside(root,folder) || parts.length!==5 || parts[0]!==post.platform ||
    !parts[4].endsWith('__'+post.id))throw archiveError('archive-conflict');
  await directory(root,parts,{create:false});
  return parts;
}

async function readRecord(folder,onRead) {
  const file=path.join(folder,'metadata.json');
  // Directory scans use Node's link checks and canonical path validation.
  // Avoid starting a separate Windows helper process for every JSON record.
  const expected=await fs.lstat(file);
  let opened,value;
  try{
    opened=await openVerifiedFile(file,{expected,maxBytes:MAX_METADATA_BYTES,canonical:true,checkReparse:false});
    const data=await readBoundedFile(opened.handle,{snapshot:opened.snapshot,maxBytes:MAX_METADATA_BYTES});
    if(!isUtf8(data))throw archiveError('archive-inconsistent');
    onRead?.(expected,data);
    value=JSON.parse(data.toString('utf8'));
  }catch(error){
    if(error.code && !['ELOOP','ENOENT'].includes(error.code))throw error;
    throw archiveError('archive-inconsistent');
  }finally{await opened?.handle.close();}
  const {status,record}=validateRecord(value);
  if(!record)throw Object.assign(archiveError('archive-inconsistent'),{kind:status});
  return {...record,folder};
}

async function reconcileArchiveFolder(root,previous,post,{accountFolder,signal,fsAdapter=fs,guard}={}) {
  signal?.throwIfAborted();
  const [year,month,date]=dateParts(post.date);
  const name=date+'__'+post.id;
  if(!previous)return directory(root,[post.platform,accountFolder || post.account,year,month,name]);
  if(!previous.folder || !samePost(previous,post))throw archiveError('archive-conflict');
  const source=previous.folder;
  const parts=await checkFolder(root,source,post);
  const disk=await readRecord(source);
  if(!samePost(disk,post))throw archiveError('archive-conflict');
  const unknown=parts[2]==='unknown-year' || parts[3]==='unknown-month' || parts[4].startsWith('unknown-date__');
  if(year==='unknown-year' || (!unknown && dateParts(disk.date)[0]!=='unknown-year'))return source;
  const parent=await directory(root,[post.platform,parts[1],year,month]);
  const target=path.join(parent,name);
  // A previous rename may have finished before the metadata commit.
  if(source===target)return target;
  const original=await fs.lstat(source);
  if(original.dev!==(await fs.lstat(parent)).dev)throw archiveError('archive-conflict');
  await guard?.();
  await checkFolder(root,source,post);
  await directory(root,[post.platform,parts[1],year,month],{create:false});
  if(!samePost(await readRecord(source),post) || await fs.lstat(target).catch(absent))throw archiveError('archive-conflict');
  signal?.throwIfAborted();
  try{await (fsAdapter.rename || fs.rename)(source,target);}
  catch(error){
    if(['EXDEV','EEXIST','ENOTEMPTY'].includes(error.code))throw archiveError('archive-conflict');
    throw error;
  }
  await checkFolder(root,target,post);
  const moved=await fs.lstat(target);
  if(original.dev!==moved.dev || original.ino!==moved.ino || !samePost(await readRecord(target),post)){
    throw archiveError('archive-inconsistent');
  }
  return target;
}

async function scan(input, { platforms,onIssue,signal,rootGen,omitVersions } = {}) {
  const root=await fs.realpath(input);
  const allowed=new Set(platforms && [...platforms].length ? platforms : ['X','IG','TikTok']);
  const postFolders=[];
  function report(folder,kind){
    const [platform,accountFolder='']=path.relative(root,folder).split(path.sep);
    onIssue?.({platform,accountFolder,kind,code:kind==='unavailable'?'storage':'archive-inconsistent'});
  }
  const rootIdentity=rootGen==null?null:dirIdentity(await fs.lstat(root));
  async function walk(folder,depth) {
    if (depth===5) {
      postFolders.push(folder);
      return;
    }
    let entries;
    try{entries=await fs.readdir(folder,{withFileTypes:true});}
    catch(error){
      if(!depth || !onIssue || rootGen==null)throw error;
      report(folder,'unavailable');
      return;
    }
    if(onIssue)for(const entry of entries){
      if(entry.isSymbolicLink() && (depth!==0 || allowed.has(entry.name)))report(path.join(folder,entry.name),'unavailable');
    }
    const dirs=entries.filter(entry=>entry.isDirectory() && (depth!==0 || allowed.has(entry.name)));
    await mapLimit(dirs,16,entry=>walk(path.join(folder,entry.name),depth+1),{signal});
  }
  await walk(root,0);
  const loaded=await mapLimit(postFolders,32,async folder=>{
    try{
      const record=rootGen==null ? await readRecord(folder) : await scanArchiveTarget(root,folder,rootGen,rootIdentity);
      if(rootGen!=null && onIssue){
        const names=new Set();
        for(const version of [record,...record.versions])for(const item of version.media){
          if(item.file)names.add(item.file);
          else report(folder,'missing');
        }
        for(const name of names){
          signal?.throwIfAborted();
          try{if(!(await fs.lstat(path.join(folder,name))).isFile())report(folder,'unavailable');}
          catch(error){report(folder,error.code==='ENOENT'?'missing':'unavailable');}
        }
      }
      if(omitVersions){record.versionCount=record.versions.length;delete record.versions;}
      return record;
    }
    catch(error){
      signal?.throwIfAborted();
      if(rootGen==null && ['EACCES','ENOSPC','EIO','ESTALE'].includes(error.code))throw error;
      const kind=error.kind || (error.code==='ENOENT'?'missing':error.code==='archive-inconsistent'?'corrupt':'unavailable');
      report(folder,kind);
      return null;
    }
  },{signal});
  const results=loaded.filter(Boolean);
  return results.sort((a,b)=>String(b.date||'').localeCompare(String(a.date||'')));
}

async function digest(file) {
  const hash=createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function verified(folder,media,{fast=false}={}) {
  if (!fileName(media.file) || !media.sha256) return false;
  const file=path.join(folder,media.file);
  try {
    const stat=await fs.lstat(file);
    if (!stat.isFile() || stat.size!==media.bytes) return false;
    if (fast && typeof media.mtimeMs==='number' && Math.abs(stat.mtimeMs-media.mtimeMs)<1) return true;
    const matched=await digest(file)===media.sha256.toLowerCase();
    if (matched && typeof media.mtimeMs!=='number') media.mtimeMs=stat.mtimeMs;
    return matched;
  } catch(error) {
    if (error.code==='ENOENT') return false;
    throw error;
  }
}

async function markdownState(folder) {
  const file=path.join(folder,'index.md');
  const stat=await fs.lstat(file).catch(absent);
  if(!stat)return null;
  if(!stat.isFile())throw archiveError('archive-conflict');
  return {dev:stat.dev,ino:stat.ino,size:stat.size,mtimeMs:stat.mtimeMs,digest:await digest(file)};
}

async function checkMarkdown(folder,record) {
  const expected=markdownDigest(renderArchiveMarkdown(record));
  return record.markdownVersion===CURRENT_MARKDOWN_VERSION && record.markdownSha256===expected &&
    (await markdownState(folder))?.digest===expected;
}

async function preserveDifference(folder,old,expected,adapter) {
  const current=await markdownState(folder);
  const kind=classifyExistingMarkdown(old,current);
  if(kind==='unsupported')throw archiveError('archive-inconsistent');
  if(kind==='different' && current.digest!==expected){
    const copy=path.join(folder,'index-difference-'+randomUUID()+'.md');
    await (adapter.copyFile || fs.copyFile)(path.join(folder,'index.md'),copy,fs.constants.COPYFILE_EXCL);
    if(!(await fs.lstat(copy)).isFile() || await digest(copy)!==current.digest ||
      !same(current,await markdownState(folder)))throw archiveError('archive-inconsistent');
  }
  return current;
}

async function writeSynced(file,text,temps,adapter) {
  const handle=await (adapter.open || fs.open)(file,'wx',0o600);
  temps.push(file);
  try{await handle.writeFile(text,'utf8');await handle.sync();}
  finally{await handle.close();}
}

// JSON is authoritative. A failure after its rename leaves enough information
// for the next manual run to regenerate Markdown without replaying a revision.
async function commitArchiveRecord(folder,record,{signal,fsAdapter=fs,guard,markdownOnly=false,previous}={}) {
  const {text:md,markdownSha256:expected}=markdownProjection(record);
  record.markdownSha256=expected;
  record.markdownVersion=CURRENT_MARKDOWN_VERSION;
  const {folder:ignored,...data}=record;
  const metadata=JSON.stringify(data,null,2)+'\n';
  if(Buffer.byteLength(metadata)>MAX_METADATA_BYTES || !validateRecord(data).record)throw archiveError('archive-inconsistent');
  const jsonFile=path.join(folder,'metadata.json'),mdFile=path.join(folder,'index.md');
  const jsonTmp=jsonFile+'.'+randomUUID()+'.part',mdTmp=mdFile+'.'+randomUUID()+'.part';
  const temps=[];
  const rename=fsAdapter.rename || fs.rename;
  try{
    signal?.throwIfAborted();
    await guard?.();
    const old=await readRecord(folder).catch(absent);
    if(old && !samePost(old,record))throw archiveError('archive-conflict');
    if(previous!==undefined && !same(old,previous))throw archiveError('archive-inconsistent');
    if(markdownOnly && (old?.markdownVersion!==CURRENT_MARKDOWN_VERSION || old.markdownSha256!==expected ||
      !same(stableRecordSnapshot(old),stableRecordSnapshot(record))))throw archiveError('archive-inconsistent');
    const priorMarkdown=await preserveDifference(folder,old,expected,fsAdapter);
    if(!markdownOnly)await writeSynced(jsonTmp,metadata,temps,fsAdapter);
    await writeSynced(mdTmp,md,temps,fsAdapter);
    await guard?.();
    signal?.throwIfAborted();
    if(!same(old,await readRecord(folder).catch(absent)))throw archiveError('archive-inconsistent');
    if(!same(priorMarkdown,await markdownState(folder)))throw archiveError('archive-inconsistent');
    signal?.throwIfAborted();
    if(!markdownOnly)await rename(jsonTmp,jsonFile);
    await guard?.();
    signal?.throwIfAborted();
    if(!same(priorMarkdown,await markdownState(folder)))throw archiveError('archive-inconsistent');
    await rename(mdTmp,mdFile);
    if((!markdownOnly && await digest(jsonFile)!==markdownDigest(metadata)) || !await checkMarkdown(folder,record)){
      throw archiveError('archive-inconsistent');
    }
  }catch(error){
    signal?.throwIfAborted();
    if(error.code==='archive-conflict')throw error;
    throw archiveError('archive-inconsistent');
  }finally{
    for(const file of temps)await fs.rm(file,{force:true}).catch(()=>{});
  }
}

async function repairMarkdown(folder,record,options={}) {
  const old=options.previous || await readRecord(folder);
  const known=old.markdownVersion===CURRENT_MARKDOWN_VERSION && old.markdownSha256===markdownDigest(renderArchiveMarkdown(record));
  if(known && await checkMarkdown(folder,old))return false;
  await commitArchiveRecord(folder,record,{...options,previous:old,markdownOnly:known});
  return true;
}

function stableRecordSnapshot(record) {
  if(!record)return null;
  const {folder,observed,markdownVersion,markdownSha256,...rest}=record;
  return JSON.parse(JSON.stringify(rest));
}

const validatedTransfers=new WeakMap();

async function requireValid(file,options) {
  const actual=await validateMediaFile(file,options);
  if(!actual.valid)throw archiveError(actual.error);
  return actual;
}

async function inspectMedia(folder,media,{signal,toolLimiter,verifiedSet,commandRunner,retry=false}={}) {
  signal?.throwIfAborted();
  if(!fileName(media.file))return false;
  const file=path.join(folder,media.file);
  const stat=await fs.lstat(file).catch(absent);
  if(!stat?.isFile() || !stat.size)return false;
  const current=(media.type!=='video' || Number.isFinite(media.fps)) && media.integrity==='verified' && media.integrityVersion===integrityVersion;
  const cached=current && media.sha256 && stat.size===media.bytes && Math.abs(stat.mtimeMs-media.mtimeMs)<1;
  if(cached && (!retry || verifiedSet?.has(file)))return true;
  if(media.bytes!=null && media.bytes!==stat.size)return false;
  const sha256=await digest(file);
  if(media.sha256 && media.sha256.toLowerCase()!==sha256)return false;
  if(!current || !media.sha256){
    const actual=await validateMediaFile(file,{type:media.type,signal,toolLimiter,commandRunner});
    if(!actual.valid)return actual.integrity==='unverified'?null:false;
    const {width,height,codec,hasAudio,duration,fps,bitrate,audioCodec}=actual;
    Object.assign(media,{width,height,codec,hasAudio,duration,fps,bitrate,audioCodec,integrity:'verified',integrityVersion,
      sourceWidth:media.sourceWidth || width,sourceHeight:media.sourceHeight || height});
    if(!meetsResolution(media,{width:media.sourceWidth,height:media.sourceHeight}))media.quality='limited';
    // A pre-Phase 5 dimension-only result lacks a confirmed source variant.
    if(media.type==='video' && !media.expectedAudio){
      media.quality='limited';
      media.qualityIssue=hasAudio?'video-quality-unverified':'audio-unverified';
    }
  }
  Object.assign(media,{sha256,bytes:stat.size,mtimeMs:stat.mtimeMs});
  if(retry)verifiedSet?.add(file);
  return true;
}

async function inspectRecordCompleteness(record,options={}) {
  const {folder=record.folder,verification=new Map()}=options;
  record.media=[...new Map(record.media.map(m=>[m.id,m])).values()];
  await mapLimit(record.media,4,async media=>{
    const processed=verification.has(media.id);
    if(processed && verification.get(media.id)!==true)return;
    // A sibling download can run for minutes after this file was verified.
    // Recheck its stat before commit without decoding or hashing twice.
    const ok=await inspectMedia(folder,media,processed?{...options,retry:false}:options);
    verification.set(media.id,ok);
    if(!media.file){
      if(media.quality==='best')media.quality='limited';
      return;
    }
    if(ok===false){
      media.integrity='invalid';
      media.quality='limited';
      media.error='media-invalid';
    }else if(ok===null){
      media.integrity='unverified';
      media.error='media-unverified';
    }else if(['media-unverified','media-invalid'].includes(media.error))delete media.error;
  },{signal:options.signal});
  record.expected=Math.max(record.media.length,record.expected ?? (record.media.length+(record.missing||0)));
  record.missing=record.expected-record.media.length;
  return {...summarizeRecord(record,verification),verification};
}

// A manual account update may skip already covered X days. Check those
// local files as well, without asking the source to transfer anything.
async function inspectSavedRecord(record,{root,signal,toolLimiter,verifiedSet,retry}) {
  const {folder}=record;
  async function guard(){
    signal.throwIfAborted();
    const stat=await fs.lstat(root.real);
    if(stat.dev!==root.dev || stat.ino!==root.ino)throw Error('storage');
    await checkFolder(root.real,folder,record);
  }
  await guard();
  // Only the bounded inspection workers need history, and a metadata repair
  // must commit the complete record, including every archived version.
  const compact=record;
  if(!record.versions && Number.isSafeInteger(record.versionCount)){
    record=await readRecord(folder);
    if(!samePost(compact,record))throw archiveError('archive-conflict');
  }
  const previous=structuredClone(record);
  record.date=recoveredDate(record);
  const result=await inspectRecordCompleteness(record,{folder,signal,toolLimiter,verifiedSet,retry});
  record.markdownVersion=CURRENT_MARKDOWN_VERSION;
  record.markdownSha256=markdownDigest(renderArchiveMarkdown(record));
  const options={signal,guard,previous};
  if(!same(stableRecordSnapshot(record),stableRecordSnapshot(previous))){
    // Retry discovery must not migrate unrelated metadata. The selected
    // records are rechecked by archive() immediately before publication.
    if(!retry)await commitArchiveRecord(folder,record,options);
  }else if(!retry || previous.markdownVersion===CURRENT_MARKDOWN_VERSION){
    await repairMarkdown(folder,record,options);
  }
  if(record!==compact){
    const {versions,...latest}=record;
    Object.assign(compact,latest,{versionCount:versions.length});
  }
  return result;
}

async function publishMedia(tmp,folder,id,sha256,ext,prior) {
  // A corrupted prior may occupy the original hash-derived path. Keep the
  // damaged bytes untouched and use a second deterministic name for recovery.
  for(const suffix of ['',':repair']){
    const fingerprint=createHash('sha256').update(id+':'+sha256+suffix).digest('hex').slice(0,16);
    const file='media-'+fingerprint+'.'+ext;
    const dest=path.join(folder,file);
    try{
      try{await fs.link(tmp,dest);}
      catch(error){
        if(!['ENOTSUP','EOPNOTSUPP','EPERM','ENOSYS'].includes(error.code))throw error;
        await fs.copyFile(tmp,dest,fs.constants.COPYFILE_EXCL);
      }
    }catch(error){
      if(error.code!=='EEXIST')throw error;
      if(!(await fs.lstat(dest)).isFile())throw archiveError('archive-conflict');
      if(await digest(dest)!==sha256){
        if(prior?.file===file && prior.sha256===sha256)continue;
        throw archiveError('archive-conflict');
      }
    }
    return {file,mtimeMs:(await fs.lstat(dest)).mtimeMs};
  }
  throw archiveError('archive-conflict');
}

async function saveMedia(input,prior,options) {
  const {folder,signal,transfer,counts,errors,verification,guard}=options;
  if(prior?.file && prior.type && prior.type!==input.type)throw archiveError('archive-conflict');
  const media={...prior,id:input.id,type:input.type,order:input.order ?? prior?.order};
  delete media.alt;
  Object.assign(media,mergeAltField(prior,input,{platform:options.platform,archived:true}));
  const good=prior?await inspectMedia(folder,media,options):false;
  const video=input.type==='video' && ['X','TikTok'].includes(options.platform);
  let recheckFormat,better=false,renewEvidence=false;
  verification.set(input.id,good);
  if(good===null){
    media.integrity='unverified';
    media.error='media-unverified';
    errors.add(media.error);
    return media;
  }
  if(good){
    if(['media-invalid','media-unverified'].includes(media.error))delete media.error;
    const sameOffer=video && sameVideoOffer(media,input);
    renewEvidence=video && media.quality==='limited' && media.qualityIssue==='video-quality-unverified' &&
      (!media.videoEvidence || media.videoEvidenceVersion!==videoEvidenceVersion);
    const higher=shouldAttemptUpgrade(media,input) || video && !sameOffer &&
      (media.toolMismatch || media.upgradeError || media.quality==='best' && media.toolEvidence ||
        renewEvidence || !matchesSize(media,input.variants?.[0]));
    const confirmed=input.type==='image'?meetsResolution(media,input):!videoQuality(media,input,input.variantVerified);
    if(sameOffer){
      if(!input.videoUseTool || input.variantVerified && media.quality!=='best'){
        counts.skipped++;
        return media;
      }
      recheckFormat=media.toolEvidence;
    }
    better=video && higher && betterVideoOffer(media,input);
    if(input.type==='video' && (input.expectedAudio==='required' && !media.hasAudio ||
        input.expectedAudio!=='none' && !media.hasAudio && !media.expectedAudio))media.quality='limited';
    const altOnly=options.retry && media.quality==='best' && !media.error && !media.upgradeError;
    if(altOnly || (!recheckFormat && !higher && (media.quality==='best' || confirmed && !(video && media.toolMismatch)))){
      if(confirmed && !altOnly && !shouldAttemptUpgrade(media,{width:media.sourceWidth,height:media.sourceHeight})){
        media.quality='best';
        if(input.type==='video')media.expectedAudio=input.expectedAudio||'unknown';
        delete media.qualityIssue;
        delete media.error;
        delete media.upgradeError;
      }
      counts.skipped++;
      return media;
    }
  }else if(prior?.file || media.quality==='best'){
    media.integrity='invalid';
    media.quality='limited';
  }

  if(options.allowedMedia && !options.allowedMedia.has(input.id))return media;
  const tmp=path.join(folder,'.media-'+randomUUID()+'.part');
  try {
    signal.throwIfAborted();
    if(errors.has('rate-limit'))throw archiveError('rate-limit');
    const result=await transfer(recheckFormat || renewEvidence?{...input,recheckFormat,renewEvidence}:input,tmp,signal);
    if(result.rateLimited)errors.add('rate-limit');
    if(result.stderrTruncated)errors.add('extractor');
    if(result.workLimited)errors.add('unverified');
    signal.throwIfAborted();
    if(recheckFormat && result.unchangedFormat===recheckFormat){
      counts.skipped++;
      return media;
    }
    const stat=await fs.lstat(tmp);
    if(!stat.isFile() || !extensions.has(result.ext))throw archiveError('media-invalid');
    const trusted=validatedTransfers.get(result);
    const actual=trusted?.file===tmp && trusted.mtimeMs===stat.mtimeMs && trusted.bytes===stat.size?
      trusted:await requireValid(tmp,{...options,type:input.type,expected:input});
    const sha256=await digest(tmp);
    if((result.sha256 && sha256!==result.sha256) || (result.bytes && result.bytes!==stat.size))throw archiveError('media-invalid');
    const proven=video && actual===trusted && actual.topFormat && result.quality==='best';
    const issue=input.type==='video' && !proven?result.qualityIssue || videoQuality(actual,
      {...input,width:input.width||actual.width,height:input.height||actual.height},result.quality==='best'):null;
    const quality=result.quality==='best' && !issue && (compareResolution(actual,input)===null || meetsResolution(actual,input))?'best':'limited';
    const selected=result.toolFormat;
    const betterTool=good && video && betterVideoOffer(media,selected);
    better ||= betterTool;
    const reusable=video && selected?.ranked===undefined && !result.formatMismatch &&
      issue==='video-quality-unverified' && !result.rateLimited && !result.stderrTruncated &&
      !result.workLimited && !result.candidateError && reusableVideo(actual,input,selected);
    const advertised=input.variantVerified?input:selected||input;
    const evidence=video?{
      videoEvidenceVersion:reusable || proven?videoEvidenceVersion:undefined,
      videoEvidence:reusable || proven?videoEvidence(input,sha256):undefined,
      toolEvidence:(reusable || proven) && selected?videoEvidence(selected):undefined,
      toolMismatch:!proven && (result.formatMismatch || selected?.ranked!==undefined ||
        selected && !reusable && videoQuality(actual,selected,true))?true:undefined,
      sourceBitrate:Number.isFinite(advertised.bitrate) && advertised.bitrate>0?advertised.bitrate:undefined,
      sourceFps:Number.isFinite(advertised.fps) && advertised.fps>0?advertised.fps:undefined
    }:{};
    if(good){
      const sameMux=proven && options.platform==='X' && media.sha256!==sha256 &&
        selected.sourceVariantId.includes('+') && media.codec===actual.codec && media.audioCodec===actual.audioCodec &&
        media.fps===actual.fps && matchesTopFormat({...media,valid:true},input,selected,options.platform) &&
        await sameVideoStreams(path.join(folder,media.file),tmp,options);
      if(video && (media.sha256===sha256 || sameMux)){
        if(sameMux)evidence.videoEvidence=videoEvidence(input,media.sha256);
        if(proven && better && media.sourceVariantId && media.sourceVariantId!==selected.sourceVariantId &&
          !(options.platform==='TikTok' && selected.listingKey &&
            media.sourceVariantId.replace(/-\d+$/,'')===selected.listingKey) &&
          (media.quality==='best' || media.source==='yt-dlp' || betterVideoOffer(media,input)))
          throw archiveError('quality-upgrade-failed');
        // A revised rate for the very same rendition can invalidate a
        // previous best claim without establishing a failed upgrade.
        const sameRendition=reusable && media.sourceVariantId &&
          media.sourceVariantId===advertised.sourceVariantId &&
          (!betterTool || selected.sourceVariantId===media.sourceVariantId) &&
          compareResolution(media,advertised)===0 && (advertised.fps||0)===(media.sourceFps||0);
        if(quality!=='best' && !sameRendition && (better || media.quality==='best'))throw archiveError('quality-upgrade-failed');
        Object.assign(media,evidence,{quality,qualityIssue:issue,expectedAudio:input.expectedAudio||'unknown'});
        if(proven)media.sourceVariantId=selected.sourceVariantId;
        delete media.upgradeError;
        delete media.error;
        counts.skipped++;
        return media;
      }
      if(!isSafeReplacement(media,{...actual,quality}))throw archiveError('quality-upgrade-failed');
      if(!proven && compareResolution(actual,media)===0 && (input.type!=='video' || compareVideo(actual,{...media,valid:true})===0)){
        // A tool can prove the highest resolution without changing the bytes.
        if(quality!=='best' || shouldAttemptUpgrade(media,input))throw archiveError('quality-upgrade-failed');
        media.quality='best';
        if(input.type==='video')media.expectedAudio=input.expectedAudio||'unknown';
        delete media.qualityIssue;
        delete media.error;
        delete media.upgradeError;
        return media;
      }
    }
    await guard();
    signal.throwIfAborted();
    const published=await publishMedia(tmp,folder,input.id,sha256,result.ext,prior);
    const {width,height,codec,hasAudio,duration,bytes,fps,bitrate,audioCodec}=actual;
    const source=['direct','yt-dlp'].includes(result.source)?result.source:undefined;
    Object.assign(media,published,evidence,{sha256,bytes,width,height,codec,hasAudio,duration,quality,source,ext:result.ext,
      ...(input.type==='video'?{fps,bitrate,audioCodec,expectedAudio:input.expectedAudio||'unknown',
        sourceVariantId:/^[\w.+-]{1,128}$/.test(result.sourceVariantId||'')?result.sourceVariantId:undefined,qualityIssue:issue}:{}),
      integrity:'verified',integrityVersion,sourceWidth:input.width || width,sourceHeight:input.height || height});
    delete media.error;
    delete media.upgradeError;
    verification.set(input.id,true);
    if(good)counts.upgraded++;
  }catch(error){
    if(signal.aborted || error.name==='AbortError' || error.code==='archive-conflict')throw error;
    if(isStorageError(error))throw new Error('storage');
    const issue=toolIssue(error);
    if(!good || issue==='rate-limit')errors.add(issue);
    if(good && video && !better && media.quality!=='best' && issue!=='rate-limit'){
      delete media.videoEvidence;
      errors.add(issue);
    }else if(good){
      media.upgradeError=issue==='rate-limit'?issue:'quality-upgrade-failed';
      if(issue!=='rate-limit')errors.add(media.upgradeError);
      if(shouldAttemptUpgrade(media,input) && input.width && input.height){
        media.sourceWidth=input.width;
        media.sourceHeight=input.height;
      }
    }else media.error=issue;
  }finally{await fs.rm(tmp,{force:true}).catch(()=>{});}
  return media;
}

async function archive(post,options) {
  const {previous,accountFolder,retry=false,mediaConcurrency=4,signal=new AbortController().signal,fsAdapter}=options;
  signal.throwIfAborted();
  const root=await fs.realpath(options.root);
  const identity=options.rootIdentity || await fs.stat(root);
  async function checkRoot(){
    const current=await fs.lstat(root);
    if(!current.isDirectory() || identity.dev!==current.dev || identity.ino!==current.ino)throw Error('storage');
  }
  target(post.platform,post.account);
  if(typeof post.accountId!=='string' || typeof post.id!=='string' || !/^\d+$/.test(post.accountId) || !/^\d+$/.test(post.id))throw new Error('invalid-account');
  await checkRoot();
  const folder=await reconcileArchiveFolder(root,previous,post,{accountFolder,signal,fsAdapter,guard:checkRoot});
  const original=await fs.lstat(folder);
  async function guard(){
    await checkRoot();
    await checkFolder(root,folder,post);
    const current=await fs.lstat(folder);
    if(original.ino!==current.ino || original.dev!==current.dev)throw Error('storage');
  }
  const old=await readRecord(folder).catch(absent);
  if(old && !samePost(old,post))throw archiveError('archive-conflict');
  if(previous && !old)throw archiveError('archive-inconsistent');
  const counts=createCounts(),errors=new Set(),verification=new Map();
  const incoming=mergeTextField(null,post);
  const preserveText=retry && old && !options.refreshContent;
  const text=preserveText?mergeTextField(null,old):mergeTextField(old,post,{archived:true});
  const contentMissing=Boolean(post.contentMissing || (old?.contentMissing && preserveText) ||
    (!preserveText && incoming.textState==='unknown' && (old?.contentMissing || old?.textState==='present')));
  const record={...old,schema:1,platform:post.platform,account:post.account,accountId:post.accountId,id:post.id,
    date:dateParts(post.date)[0]==='unknown-year'?recoveredDate(old):post.date,
    kind:post.kind || old?.kind,...text,url:post.url || old?.url || null,parent:post.parent || old?.parent || null,
    memberships:[...new Map([...(old?.memberships||[]),...(post.memberships||[])].map(v=>[v.id,v])).values()],
    media:[],versions:old?.versions || [],observed:new Date().toISOString(),missing:0,contentMissing};
  delete record.folder;
  const prior=new Map((old?.media||[]).map(m=>[m.id,m]));
  const album=post.platform==='TikTok' && post.url?.endsWith('/photo/'+post.id) && old?.url?.endsWith('/video/'+post.id) &&
    post.media.length && post.media.every(m=>m.type==='image');
  if(album)for(const [id,item] of prior)if(item.type==='video' && !item.file && item.error)prior.delete(id);
  const context={...options,signal,counts,errors,verification,guard,folder,platform:post.platform};
  const inputs=[...new Map(post.media.map(m=>[m.id,m])).values()];
  record.media=await mapLimit(inputs,Math.max(1,mediaConcurrency),input=>saveMedia(input,prior.get(input.id),context),{signal});
  for(const item of prior.values())if(!verification.has(item.id))record.media.push({...item});
  record.media.sort((a,b)=>(a.order||0)-(b.order||0));
  record.expected=Math.max(post.expected||0,old?.expected||0,record.media.length);
  const summary=await inspectRecordCompleteness(record,context);
  counts.failed=summary.failed;
  counts.limited=summary.limited;
  for(const issue of summary.pending?.issues||[]){
    if(['audio-unverified','video-quality-unverified','media-invalid','media-unverified','quality-upgrade-failed','content-unverified'].includes(issue))errors.add(issue);
  }
  if(old && contentChanged(old,record)){
    record.versions=[{text:old.text,textState:old.textState,media:old.media,observed:old.observed},...old.versions];
    counts.versions++;
  }
  record.markdownVersion=CURRENT_MARKDOWN_VERSION;
  record.markdownSha256=markdownDigest(renderArchiveMarkdown(record));
  signal.throwIfAborted();
  await guard();
  const commit={signal,fsAdapter,guard,previous:old};
  if(old && same(stableRecordSnapshot(old),stableRecordSnapshot(record))){
    record.observed=old.observed;
    await repairMarkdown(folder,record,commit);
  }else await commitArchiveRecord(folder,record,commit);
  if(!old)counts.added++;
  return {record:{...record,folder},counts,errors:[...errors],pending:summary.pending};
}

const storageErrors=new Set(['ENOSPC','EDQUOT','EACCES','EPERM','EROFS','ENODEV','EIO','ENOTDIR','ESTALE','EEXIST','ELOOP','ENXIO','ENOENT']);
function isStorageError(error) {
  return ((error.code!=='ENOENT' || !error.toolError) && storageErrors.has(error.code)) || error.message==='storage' || toolIssue(error)==='storage';
}
function mustStopTransfer(error,signal) {
  return signal.aborted || error.name==='AbortError' || error.code==='ABORT_ERR' ||
    isStorageError(error) || ['rate-limit','media-unverified'].includes(toolIssue(error));
}
async function transfer(media,file,signal,credentials,{directLimiter,toolLimiter,gate={},request:fetchMedia,post,staging,download=downloadMedia,runTool=command,commandRunner=command}={}) {
  const verify=path=>requireValid(path,{type:media.type,expected:media,signal,toolLimiter,commandRunner});
  function completed(actual,extra){
    const result={...actual,...extra,bytes:actual.bytes};
    validatedTransfers.set(result,{...actual,file});
    return result;
  }
  async function dispatch(request) {
    signal.throwIfAborted();
    if(gate.limited)throw Object.assign(new Error('rate-limit'),{code:'rate-limit'});
    try{return await request();}
    catch(error){
      if(toolIssue(error)==='rate-limit')gate.limited=true;
      throw error;
    }
  }
  const tool=media.videoUseTool && media.postUrl;
  const checkFormats=media.type==='video' && ['X','TikTok'].includes(post?.platform);
  const base=file+'.'+randomUUID();
  let winner,lastError,toolFormat,rateLimited=false,stderrTruncated=false,workLimited=false,formatMismatch=false;
  async function consider(candidate,info,expected,confirmed,selected,variant){
    const actual=await verify(candidate);
    if(info.bytes && info.bytes!==actual.bytes)throw archiveError('media-invalid');
    const video=media.type==='video';
    let qualityIssue=video?videoQuality(actual,expected,confirmed) ||
      (selected?videoQuality(actual,selected,confirmed):null):null;
    let topFormat=false;
    if(checkFormats){
      const topDirect=variant && variant===media.variants?.[0];
      const sameBytes=toolFormat?.ranked && winner && winner.extra.source!==info.source &&
        winner.entry.bytes===actual.bytes && await digest(winner.file)===await digest(candidate);
      const bound=selected || (topDirect && sameBytes && winner.extra.source==='yt-dlp');
      topFormat=Boolean(bound && !rateLimited && !stderrTruncated &&
        matchesTopFormat(actual,media,toolFormat,post.platform,sameBytes && (topDirect || winner.topDirect)));
      if(topFormat){
        qualityIssue=null;
        info.sourceVariantId=toolFormat.sourceVariantId;
        if(sameBytes){
          winner.entry.confirmed=winner.entry.topFormat=true;
          Object.assign(winner.extra,{quality:'best',qualityIssue:null,sourceVariantId:toolFormat.sourceVariantId});
          await fs.rm(candidate,{force:true});
          return;
        }
      }else if(toolFormat?.ranked!==undefined || !matchesSize(actual,variant) || !matchesSize(actual,selected)){
        formatMismatch=true;
        qualityIssue=qualityIssue||'video-quality-unverified';
      }
    }
    const ext=video?info.ext:({mjpeg:'jpg',png:'png',webp:'webp',gif:'gif',av1:'avif',hevc:'heic',bmp:'bmp'})[actual.codec]||info.ext;
    if(!extensions.has(ext))throw archiveError('media-invalid');
    const best=video?!qualityIssue:confirmed && meetsResolution(actual,media);
    const entry={...actual,confirmed:best,topFormat};
    if(!winner || compareVideo(entry,winner.entry,media)>0){
      if(winner)await fs.rm(winner.file,{force:true});
      winner={entry,file:candidate,topDirect:Boolean(variant && variant===media.variants?.[0]),
        extra:{...info,ext,quality:best?'best':'limited',qualityIssue}};
    }else await fs.rm(candidate,{force:true});
  }
  async function readTool(probe){
    const url=canonicalPostURL(post,media.postUrl,credentials);
    const fields=checkFormats?'width,height,fps,vbr,tbr,filesize,vcodec,acodec,format_id,duration':
      'width,height,fps,vbr,acodec,format_id,duration';
    const args=[...ytFlags,'--max-filesize','4G','--no-playlist','--no-progress','--no-warnings','--socket-timeout','25','--retries','0','--extractor-retries','0','--fragment-retries','0',
      '--format-sort-force','-S','res,fps,vbr,tbr','-f','bv*+ba/b',
      ...(checkFormats?['--print','%(formats.:.{'+fields+',abr,has_drm})j']:[]),
      ...(probe?['--simulate','--print','%(.{'+fields+'})j']:
        ['--no-simulate','-o',base+'.tool.%(ext)s','--print','after_move:%(.{filepath,'+fields+'})j'])];
    const observe=result=>{
      if(result?.rateLimited || toolIssue(result)==='rate-limit')rateLimited=gate.limited=true;
      if(result?.stderrTruncated)stderrTruncated=gate.stderrTruncated=true;
    };
    const run=cookieFile=>dispatch(()=>monitorStaging(base,signal,async stop=>{
      // Close the gate before the next staging check, jar cleanup or semaphore release.
      if(gate.limited)throw archiveError('rate-limit');
      try{
        const result=await runTool('yt-dlp',[...args,...(cookieFile?['--cookies',cookieFile]:[]),'--',url],stop,300000);
        observe(result);
        return result;
      }catch(error){observe(error);throw error;}
    },staging));
    const execTool=()=>credentials && !gate.limited?credentials.withWritableFile(run):run(null);
    const {stdout}=toolLimiter ? await toolLimiter.run(execTool,signal) : await execTool();
    const lines=stdout.trim().split('\n');
    const selected=JSON.parse(lines.at(-1));
    const formats=checkFormats && lines.length>1?JSON.parse(lines.at(-2)):selected.formats;
    toolFormat=toolVideoFormat(selected,checkFormats?formats:undefined,media);
    return selected;
  }
  async function tryTool(){
    const selected=await readTool(false);
    const final=selected.filepath;
    if(typeof final!=='string' || !final.startsWith(base+'.tool.') || path.dirname(final)!==path.dirname(file))
      throw archiveError('media-invalid');
    const stat=await fs.lstat(final).catch(error=>{if(error.code!=='ENOENT')throw error;});
    if(!stat?.isFile())throw archiveError('media-invalid');
    if(stat.size>limits.media)throw exceeded();
    const expected={...media,width:media.width||selected.width,height:media.height||selected.height,
      fps:media.fps||selected.fps,bitrate:media.bitrate||Number(selected.vbr)*1000,
      duration:media.duration||selected.duration,
      expectedAudio:selected.acodec && selected.acodec!=='none'?'required':media.expectedAudio};
    await consider(final,{source:'yt-dlp',ext:path.extname(final).slice(1),sourceVariantId:selected.format_id},
      expected,Boolean(selected.width && selected.height),
      toolFormat);
    if(winner?.file===final){
      const accepted=base+'.verified';
      await fs.rename(final,accepted);
      winner.file=accepted;
    }
  }
  async function direct(url,index){
    const candidate=base+'.direct-'+index;
    const request=()=>dispatch(()=>download(url,candidate,signal,{gate,request:fetchMedia,platform:post?.platform}));
    const dl=directLimiter ? await directLimiter.run(request,signal) : await request();
    const variant=media.variants?.find(v=>v.urls.includes(url));
    const confirmed=media.type==='image'?index===0:Boolean(media.variantVerified && !(media.renewEvidence && tool) &&
      (variant?variant===media.variants[0]:index===0 && !media.variants?.length));
    await consider(candidate,{source:'direct',ext:String(media.ext||'').toLowerCase(),
      sha256:dl?.sha256,bytes:dl?.bytes,sourceVariantId:variant?.sourceVariantId},media,confirmed,undefined,variant);
  }
  const candidates=[...new Set(media.urls||[])].map((url,i)=>()=>direct(url,i));
  const checkToolFirst=post?.platform==='X' && media.renewEvidence && !media.variants?.length ||
    post?.platform==='TikTok' && Boolean(media.variants?.[0]?.toolFormatId);
  if(tool)candidates[media.directBest && !checkToolFirst?'push':'unshift'](tryTool);
  try{
    if(tool && media.recheckFormat){
      await readTool(true);
      if(rateLimited)throw archiveError('rate-limit');
      if(stderrTruncated)throw archiveError('unverified');
      if(videoEvidence(toolFormat)===media.recheckFormat)return {unchangedFormat:media.recheckFormat};
    }
    for(const attempt of candidates){
      try{await attempt();}
      catch(error){
        if(rateLimited && !signal.aborted && !isStorageError(error)){
          if(winner)break;
          if(toolIssue(error)!=='rate-limit')throw archiveError('rate-limit');
        }
        if(winner && error.message==='work-limit'){workLimited=true;break;}
        if(mustStopTransfer(error,signal) || error.message==='work-limit' || error.message==='invalid-post-link')throw error;
        lastError=error;
      }
      if(gate.limited && winner)break;
      if(winner && (media.type==='image'||winner.entry.confirmed))break;
    }
    if(!winner)throw lastError || Error('No supported media URL');
    signal.throwIfAborted();
    await fs.rename(winner.file,file);
    return completed(winner.entry,{...winner.extra,rateLimited,stderrTruncated,toolFormat,formatMismatch,
      ...(lastError?{candidateError:true}:{}),...(workLimited?{workLimited}:{})});
  }finally{
    const dir=path.dirname(base),prefix=path.basename(base)+'.';
    for(const name of await fs.readdir(dir).catch(()=>[]))if(name.startsWith(prefix))
      await fs.rm(path.join(dir,name),{force:true}).catch(()=>{});
  }
}

const allowedPlatforms=new Set(['X','IG','TikTok']);
const dirIdentity=({dev,ino,birthtimeMs})=>({dev,ino,birthtimeMs});
const changed=()=>archiveError('archive-changed');

async function scanArchiveTarget(root,folder,rootGen,rootIdentity){
  const dir=await fs.lstat(folder);
  if(!dir.isDirectory())throw changed();
  let metadataIdentity;
  const record=await readRecord(folder,(stat,data)=>{
    metadataIdentity={dev:stat.dev,ino:stat.ino,size:stat.size,mtimeMs:stat.mtimeMs,digest:createHash('sha256').update(data).digest('hex')};
  });
  const timestamp=Date.parse(record.date);
  const snapshot={exportId:randomUUID(),rootGen,platform:record.platform,account:record.account,accountId:record.accountId,
    calendarDay:Number.isFinite(timestamp)?calendarDay(timestamp):null,
    postId:record.id,accountFolder:path.relative(root,folder).split(path.sep)[1],folder,
    rootIdentity:rootIdentity || dirIdentity(await fs.lstat(root)),dirIdentity:dirIdentity(dir),metadataIdentity};
  // Keep the internal binding out of stored records and renderer views.
  Object.defineProperty(record,'snapshot',{value:snapshot});
  return record;
}

async function validateArchiveTarget(inputRoot,snapshot,{expectedRootGen,includeRecord}={}){
  const {folder,rootGen,platform,accountId,postId,accountFolder}=snapshot;
  if(!snapshot.exportId || !snapshot.dirIdentity || !snapshot.metadataIdentity || rootGen==null ||
    rootGen!==expectedRootGen || !allowedPlatforms.has(platform) || !/^\d+$/.test(accountId) ||
    !/^\d+$/.test(postId) || typeof folder!=='string')throw changed();
  const root=await fs.realpath(inputRoot);
  const rootStat=await fs.lstat(inputRoot);
  if(!rootStat.isDirectory() || !same(dirIdentity(rootStat),snapshot.rootIdentity))throw changed();
  const parts=path.relative(root,folder).split(path.sep);
  const [site,account,year,month,name]=parts;
  if(!inside(root,folder) || parts.length!==5 || path.join(root,...parts)!==folder ||
     site!==platform || account!==accountFolder || !/^(?:\d{4}|unknown-year)$/.test(year) ||
     !/^(?:0[1-9]|1[0-2]|unknown-month)$/.test(month) || !name.endsWith('__'+postId))throw changed();
  const parents=[];
  let here=root;
  for(const segment of parts){
    here=path.join(here,segment);
    const stat=await fs.lstat(here);
    if(!stat.isDirectory() || stat.isSymbolicLink())throw changed();
    if(here===folder){
      if(!same(dirIdentity(stat),snapshot.dirIdentity))throw changed();
    }else parents.push({folder:here,identity:dirIdentity(stat)});
  }
  if(await fs.realpath(folder)!==folder)throw changed();
  let record;
  try{record=await scanArchiveTarget(root,folder,rootGen);}catch{throw changed();}
  const [y,m,date]=dateParts(record.date);
  if(record.platform!==platform || record.accountId!==accountId || record.id!==postId ||
    y!==year || m!==month || name!==date+'__'+postId ||
    !same(record.snapshot.metadataIdentity,snapshot.metadataIdentity))throw changed();
  // Handles can change. Bind the scanned directory and the stable ID, including
  // any collision suffix, instead of looking up the current display handle.
  if(target(platform,record.account).handle!==record.account)throw changed();
  const suffix=account!==record.account && /^(.*)__(\d+)$/.exec(account);
  if(suffix && suffix[2]!==accountId)throw changed();
  const handle=suffix?suffix[1]:account;
  if(target(platform,handle).handle!==handle)throw changed();
  const meta=await fs.lstat(path.join(folder,'metadata.json')).catch(()=>null);
  const identity=snapshot.metadataIdentity;
  if(!meta?.isFile() || ['dev','ino','size','mtimeMs'].some(field=>meta[field]!==identity[field]))throw changed();
  const final=await fs.lstat(folder);
  if(!final.isDirectory() || !same(dirIdentity(final),snapshot.dirIdentity) ||
     await fs.realpath(folder)!==folder)throw changed();
  return {folder,parents:parents.slice(-2).reverse(),...(includeRecord?{record}:{})};
}

async function pruneParents(parents){
  for(const parent of parents){
    try{
      const stat=await fs.lstat(parent.folder);
      if(!stat.isDirectory() || !same(dirIdentity(stat),parent.identity) ||
        await fs.realpath(parent.folder)!==parent.folder || (await fs.readdir(parent.folder)).length)break;
      await fs.rmdir(parent.folder);
    }catch{break;}
  }
}

async function trashPostFolders(inputRoot,targets,{trashItem,expectedRootGen,signal,onItem}={}) {
  if(typeof trashItem!=='function')throw new Error('storage');
  const deleted=[],missing=[],failed=[];
  for(const [offset,entry] of (targets||[]).entries()){
    if(signal?.aborted)break;
    onItem?.(offset);
    const id=entry?.exportId || entry?.id;
    let checked;
    try{
      checked=await validateArchiveTarget(inputRoot,entry,{expectedRootGen});
    }catch(error){
      if(error.code==='ENOENT' && error.path===entry?.folder)missing.push(id);
      else failed.push({id,reason:'archive-changed'});
      continue;
    }
    if(signal?.aborted)break;
    try{
      await trashItem(checked.folder);
      deleted.push(id);
      await pruneParents(checked.parents);
    }catch(error){
      if(error?.code==='ENOENT' && await fs.lstat(checked.folder).catch(e=>e.code==='ENOENT'?null:false)===null)missing.push(id);
      else failed.push({id,reason:'trash-failed'});
    }
  }
  return {deleted,missing,failed};
}

module.exports={validateArchiveTarget,scanArchiveTarget,mustStopTransfer,archive,scan,transfer,gap,verified,fileName,markdown:renderArchiveMarkdown,dateParts,inside,trashPostFolders,
  renderArchiveMarkdown,markdownDigest,checkMarkdown,commitArchiveRecord,repairMarkdown,inspectRecordCompleteness,inspectSavedRecord,reconcileArchiveFolder};
