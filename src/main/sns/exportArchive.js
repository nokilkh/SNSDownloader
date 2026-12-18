const fs=require('node:fs/promises');
const path=require('node:path');
const {validateRecord,fileName,MAX_METADATA_BYTES}=require('./recordSchema');
const {markdownProjection}=require('./archiveMarkdown');
const {validateMediaFile}=require('./mediaQuality');
const {openVerifiedFile,assertPathUnchanged,hashHandle,readBoundedFile}=require('./safeFile');

const changed=()=>Error('archive-changed');
const invalid=()=>Error('invalid-path');
const identity=stat=>[stat.dev,stat.ino,stat.birthtimeMs].join(':');

async function directoryIdentity(folder){
  const stat=await fs.lstat(folder);
  if(!stat.isDirectory() || stat.isSymbolicLink() || await fs.realpath(folder)!==folder)throw invalid();
  return identity(stat);
}

async function destination(input,roots){
  const parent=await fs.realpath(input);
  const id=await directoryIdentity(parent);
  for(const root of roots){
    const real=await fs.realpath(root).catch(error=>{
      if(error.code!=='ENOENT')throw error;
      return path.resolve(root);
    });
    const relative=path.relative(real,parent);
    if(!path.isAbsolute(relative) && relative!=='..' && !relative.startsWith('..'+path.sep))throw invalid();
  }
  return {parent,check:async()=>{
    if(await directoryIdentity(parent)!==id)throw changed();
  }};
}

async function requireAbsent(file){
  try{await fs.lstat(file);}
  catch(error){if(error.code==='ENOENT')return;throw error;}
  throw invalid();
}

async function verifyCopy(file,{bytes,sha256},signal){
  const opened=await openVerifiedFile(file,{canonical:true,maxBytes:bytes});
  try{
    if(opened.snapshot.size!==bytes || await hashHandle(opened,{signal})!==sha256)throw changed();
  }finally{await opened.handle.close();}
}

async function copyMedia(opened,dest,media,signal){
  const {size:bytes}=opened.snapshot;
  if(!bytes || (media.bytes!=null && bytes!==media.bytes) || media.integrity==='invalid')throw changed();
  const output=await fs.open(dest,'wx',0o600);
  let sha256;
  try{
    sha256=await hashHandle(opened,{output,signal});
    if(media.sha256 && media.sha256.toLowerCase()!==sha256)throw changed();
    await output.sync();
  }finally{await output.close();}
  // Legacy files have no historical digest. Decode the private staged copy
  // before attaching a new digest to the export, never to the source.
  if(!media.sha256 && !(await validateMediaFile(dest,{type:media.type,signal})).valid)throw changed();
  return {bytes,sha256};
}

async function saveMediaCopy({opened,media,chosen,roots,signal,validate}){
  const {parent,check}=await destination(path.dirname(chosen),roots);
  const dest=path.join(parent,path.basename(chosen));
  await requireAbsent(dest);
  const directory=await fs.mkdtemp(path.join(parent,'.sns-save-'));
  const id=await directoryIdentity(directory);
  const stage=path.join(directory,path.basename(media.file));
  try{
    const evidence=await copyMedia(opened,stage,media,signal);
    await verifyCopy(stage,evidence,signal);
    await validate();
    await assertPathUnchanged(opened.snapshot);
    await check();
    signal?.throwIfAborted();
    // link publishes without replacing a pre-existing destination.
    if(await directoryIdentity(directory)!==id)throw changed();
    await fs.link(stage,dest);
  }finally{
    if(await directoryIdentity(directory).catch(()=>null)===id)await fs.rm(directory,{recursive:true,force:true});
  }
}

function references(data){
  const refs=new Map();
  for(const version of [data,...data.versions]){
    if(version.missing || version.expected>version.media.length)throw changed();
    for(const item of version.media){
      if(!fileName(item.file) || item.integrity==='invalid')throw changed();
      if(!refs.has(item.file))refs.set(item.file,[]);
      refs.get(item.file).push(item);
    }
  }
  return refs;
}

async function verifyExport(stage,expected,signal){
  const opened=await openVerifiedFile(path.join(stage,'metadata.json'),{canonical:true,maxBytes:MAX_METADATA_BYTES});
  let data;
  try{
    const bytes=await readBoundedFile(opened.handle,{snapshot:opened.snapshot,maxBytes:MAX_METADATA_BYTES});
    if(bytes.toString('utf8')!==expected)throw changed();
    data=JSON.parse(bytes);
  }finally{await opened.handle.close();}
  const {record,files}=validateRecord(data);
  if(!record)throw changed();
  const md=markdownProjection(record);
  if(md.markdownSha256!==data.markdownSha256 || md.markdownVersion!==data.markdownVersion)throw changed();
  await verifyCopy(path.join(stage,'index.md'),{sha256:md.markdownSha256,bytes:Buffer.byteLength(md.text)},signal);
  const refs=references(data);
  if((await fs.readdir(stage)).length!==refs.size+2)throw changed();
  for(const name of refs.keys())await verifyCopy(path.join(stage,name),files.get(name),signal);
}

async function exportArchive({record,parent:input,roots,validate,signal}){
  const {folder,...source}=record;
  const data=structuredClone(source);
  const {record:valid,files}=validateRecord(data);
  if(!valid)throw changed();
  const refs=references(data);
  const {parent,check}=await destination(input,[...roots,folder]);
  const dest=path.join(parent,path.basename(folder));
  await requireAbsent(dest);
  const stage=await fs.mkdtemp(path.join(parent,'.sns-export-'));
  const id=await directoryIdentity(stage);
  const checkStage=async()=>{
    signal?.throwIfAborted();
    await check();
    if(await directoryIdentity(stage)!==id)throw changed();
  };
  let published=false;
  try{
    const sources=[];
    for(const [name,items] of refs){
      await checkStage();
      const opened=await openVerifiedFile(path.join(folder,name),{canonical:true});
      try{
        const evidence=await copyMedia(opened,path.join(stage,name),files.get(name),signal);
        for(const item of items)Object.assign(item,evidence);
        sources.push(opened.snapshot);
      }finally{await opened.handle.close();}
    }
    const {text,markdownVersion,markdownSha256}=markdownProjection(data);
    Object.assign(data,{markdownVersion,markdownSha256});
    const metadata=JSON.stringify(data,null,2)+'\n';
    if(Buffer.byteLength(metadata)>MAX_METADATA_BYTES)throw changed();
    await checkStage();
    for(const [name,content] of [['metadata.json',metadata],['index.md',text]]){
      await fs.writeFile(path.join(stage,name),content,{flag:'wx',mode:0o600,flush:true});
    }
    await verifyExport(stage,metadata,signal);
    await validate();
    for(const snapshot of sources)await assertPathUnchanged(snapshot);
    await checkStage();
    await requireAbsent(dest);
    await fs.rename(stage,dest);
    published=true;
  }finally{
    if(!published && await directoryIdentity(stage).catch(()=>null)===id){
      await fs.rm(stage,{recursive:true,force:true});
    }
  }
}

module.exports={exportArchive,saveMediaCopy};
