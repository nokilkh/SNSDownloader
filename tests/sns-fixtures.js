const {crc32,deflateSync}=require('node:zlib');
const {execFileSync}=require('node:child_process');

// Real, locally generated grayscale pixels and short audiovisual streams.
// No filesystem or Internet input is required.
function png(width=1,height=1,pixels=Buffer.alloc((width+1)*height)){
  function chunk(type,data){
    const bytes=Buffer.alloc(data.length+12);
    bytes.writeUInt32BE(data.length);
    bytes.write(type,4);
    data.copy(bytes,8);
    bytes.writeUInt32BE(crc32(bytes.subarray(4,-4)),bytes.length-4);
    return bytes;
  }
  const header=Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height,4);
  header[8]=8;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',header),
    chunk('IDAT',deflateSync(pixels)),chunk('IEND',Buffer.alloc(0))]);
}

function sample(format='mp4',width=32,height=24){
  const args=['-nostdin','-v','error','-f','lavfi','-i','color=blue:size='+width+'x'+height+':rate=5:duration=0.4'];
  if(format==='mp4')args.push('-f','lavfi','-i','anullsrc=d=0.4','-c:v','mpeg4','-c:a','aac',
    '-movflags','frag_keyframe+empty_moov','-f','mp4');
  else args.push('-frames:v','1','-c:v',format,'-f','image2pipe');
  return execFileSync('ffmpeg',[...args,'pipe:1'],{timeout:15000});
}

// Junctions exercise real directory redirection on Windows without developer mode.
// For restricted Windows file symlinks emulate only the link's lstat response.
async function fixtureLink(t,target,link){
  const fs=require('node:fs/promises'),path=require('node:path');
  const directory=(await fs.stat(target)).isDirectory();
  if(directory)return fs.symlink(target,link,process.platform==='win32'?'junction':'dir');
  try{await fs.symlink(target,link,'file');}
  catch(error){
    if(process.platform!=='win32'||!['EPERM','EACCES'].includes(error.code))throw error;
    await fs.copyFile(target,link);
    const lstat=fs.lstat;
    t.mock.method(fs,'lstat',async(file,...args)=>{
      const info=await lstat(file,...args);
      if(info && path.resolve(file)===path.resolve(link)){
        info.isFile=()=>false;
        info.isSymbolicLink=()=>true;
      }
      return info;
    });
  }
}
async function seedLibrarySamples(root){
  const fs=require('node:fs/promises');
  const {archive,commitArchiveRecord,scan}=require('../src/main/sns/archive');
  for(const post of [
    {platform:'IG',account:'Boss',id:'124',date:'2024-08-27T16:00:00Z',text:'跨午夜混合媒體',media:[
      {id:'a',type:'image',order:1,alt:'IG 圖片描述',altState:'present'},{id:'b',type:'video',order:2}
    ]},
    {platform:'TikTok',account:'ArchiveOnly',id:'125',date:'2024-08-27T15:59:59Z',text:'最後一秒影片',media:[
      {id:'a',type:'video',order:1}
    ]},
    {platform:'IG',account:'NoDate',id:'126',date:null,text:'無日期純文字',media:[]},
    {platform:'X',account:'Incomplete',id:'127',date:null,text:'媒體資料未取得',expected:1,media:[]}
  ]){
    const {record}=await archive({...post,accountId:post.id,kind:'post'},{
      root,signal:new AbortController().signal,
      transfer:async (media,file)=>{
        if(media.type==='video')throw new Error('fixture video unavailable');
        await fs.writeFile(file,png());
        return {ext:'png',quality:'best',width:1,height:1};
      }
    });
    // New IG captures do not supply X ALT. Keep the existing UI regression
    // for older library metadata which already carries a description.
    if(post.id==='124'){
      const previous=(await scan(root,{platforms:['IG']})).find(row=>row.folder===record.folder);
      if(!previous)throw Error('missing-sample');
      Object.assign(record.media[0],{alt:post.media[0].alt,altState:'present'});
      await commitArchiveRecord(record.folder,record,{previous});
    }
  }
}
function createSmokeTrash(fixture){
  const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
  const realpath=fs.realpathSync.native || fs.realpathSync;
  let paused=false;
  const trash={folders:[],fail:false,async trashItem(targetFolder){
    if(trash.fail)throw new Error('trash-unavailable');
    if(!paused){
      paused=true;
      await new Promise(resolve=>{trash.release=resolve;});
    }
    const relative=path.relative(realpath(fixture),realpath(targetFolder));
    assert.ok(relative.startsWith('SNSDownloader'+path.sep));
    trash.folders.push(targetFolder);
    fs.rmSync(targetFolder,{recursive:true,force:false,maxRetries:10,retryDelay:50});
  }};
  return trash;
}
module.exports={png,sample,fixtureLink,seedLibrarySamples,createSmokeTrash};
