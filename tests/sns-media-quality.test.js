const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {png}=require('./sns-fixtures');

const date='2026-01-31T16:00:00Z';
const post={platform:'X',account:'example',accountId:'21',id:'12345678901234567890',kind:'post',
  date,text:'original',media:[]};
async function fixture(t){
  const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'sns-phase2-')));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const transfer=async(_item,file)=>{
    await fs.writeFile(file,png());
    return {quality:'best',ext:'png',width:1,height:1};
  };
  return {root,signal:new AbortController().signal,transfer};
}

const {sample}=require('./sns-fixtures');
const {createHash}=require('node:crypto');
const {archive,transfer}=require('../src/main/sns/archive');
const {validateMediaFile,compareResolution,shouldAttemptUpgrade,isSafeReplacement,integrityVersion}=require('../src/main/sns/mediaQuality');
const hash=value=>createHash('sha256').update(value).digest('hex');

test('rejects header-only PNG, missing IEND/EOI, fake WebP, truncated GIF and incomplete BMP',async t=>{
  const {root,signal}=await fixture(t);
  const file=path.join(root,'image.part');
  const webp=Buffer.alloc(30);
  webp.write('RIFF');webp.writeUInt32LE(22,4);webp.write('WEBPVP8X',8);webp.writeUInt32LE(10,16);
  for(const data of [png().subarray(0,24),png().subarray(0,-12),sample('mjpeg').subarray(0,-2),
    webp,sample('gif').subarray(0,-1),sample('bmp').subarray(0,-1)]){
    await fs.writeFile(file,data);
    const result=await validateMediaFile(file,{type:'image',signal});
    assert.equal(result.error,'media-invalid');
  }
});

test('a matching header or a decoder error cannot authorize a transfer',async t=>{
  const {root,signal}=await fixture(t);
  const file=path.join(root,'output.part');
  const media={id:'1',type:'image',width:1,height:1,urls:['synthetic']};
  for(const data of [png().subarray(0,24),png()]){
    await assert.rejects(transfer(media,file,signal,null,{
      download:async(_url,dest)=>fs.writeFile(dest,data),
      commandRunner:async()=>({stdout:'',stderr:'invalid data'})
    }),{code:'media-invalid'});
    await assert.rejects(fs.stat(file),{code:'ENOENT'});
  }
});

test('chunk boundaries, compressed payload and WebP decoding are verified on disk',async t=>{
  const {root,signal}=await fixture(t);
  const file=path.join(root,'payload.part');
  const validate=async data=>{
    await fs.writeFile(file,data);
    return validateMediaFile(file,{type:'image',signal});
  };
  const pixels=require('node:crypto').randomBytes(513*512);
  for(let i=0;i<pixels.length;i+=513)pixels[i]=0;
  const image=png(512,512,pixels);
  assert.ok(image.length>65536);
  assert.equal((await validate(image)).valid,true);
  // Complete PNG chunks and CRCs, but an invalid filter in the actual scanline.
  assert.equal((await validate(png(1,1,Buffer.from([255,0])))).valid,false);
  const webp=Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA','base64');
  assert.equal((await validate(webp)).codec,'webp');
  webp.writeUInt32LE(100,4);
  assert.equal((await validate(webp)).valid,false);
});

test('MP4 requires movie metadata, media payload and readable nonempty video frames',async t=>{
  const {root,signal}=await fixture(t);
  const file=path.join(root,'movie.part');
  const bytes=sample();
  for(const data of [bytes.subarray(0,bytes.indexOf('moof')-4),bytes.subarray(0,bytes.indexOf('mdat')+6)]){
    await fs.writeFile(file,data);
    assert.equal((await validateMediaFile(file,{type:'video',signal})).valid,false);
  }
  await fs.writeFile(file,bytes);
  const commandRunner=async()=>({stdout:JSON.stringify({streams:[{codec_type:'video',codec_name:'mpeg4',
    width:32,height:24,nb_read_frames:'0'}],format:{duration:1,format_name:'mov'}})});
  assert.equal((await validateMediaFile(file,{type:'video',signal,commandRunner})).valid,false);
});

test('real PNG, JPEG, GIF, BMP and audio MP4 decode in temporary files without extensions',async t=>{
  const {root,signal}=await fixture(t);
  const file=path.join(root,'sample.part');
  for(const [data,codec] of [[png(32,24),'png'],[sample('mjpeg'),'mjpeg'],[sample('gif'),'gif'],
      [sample('bmp'),'bmp'],[sample(),'mpeg4']]){
    const video=codec==='mpeg4';
    await fs.writeFile(file,data);
    const result=await validateMediaFile(file,{type:video?'video':'image',signal});
    assert.equal(result.valid,true,codec);
    assert.equal(result.integrity,'verified');
    assert.equal(result.width,32);
    assert.equal(result.height,24);
    assert.equal(result.bytes,data.length);
    assert.equal(result.codec,codec);
    if(video){
      assert.ok(result.duration>0);
      assert.equal(result.hasAudio,true);
    }
  }
});

const at=size=>({...post,media:[{type:'image',id:'a',order:1,width:size,height:size,altState:'unknown'}]});
async function setup(t){
  const options=await fixture(t);
  const calls=[];
  options.transfer=async(media,file)=>{
    calls.push(media.width);
    await fs.writeFile(file,png(media.width,media.height));
    return {ext:'png',quality:'best',width:media.width,height:media.height};
  };
  const {record}=await archive(at(100),options);
  assert.ok(record.media[0].file);
  return {options:{...options,previous:record},old:record.media[0],calls};
}

test('best 100 to 500 transfers once, keeps old version bytes, skips equal, lower and unknown sizes',async t=>{
  const {options,old,calls}=await setup(t);
  const first=await archive({...at(500),text:'edited'},options);
  const current=first.record.media[0];
  assert.equal(first.counts.upgraded,1);
  assert.equal(current.width,500);
  assert.equal(current.sourceWidth,500);
  assert.equal(current.integrityVersion,integrityVersion);
  assert.equal(current.quality,'best');
  assert.equal(first.record.versions[0].media[0].file,old.file);
  assert.deepEqual(await fs.readFile(path.join(first.record.folder,old.file)),png(100,100));
  for(const size of [500,100,0]){
    const repeat=await archive({...at(size),text:'edited'},{...options,previous:first.record});
    assert.equal(repeat.counts.upgraded,0);
    assert.equal(repeat.counts.skipped,1);
    assert.equal(repeat.record.media[0].sha256,current.sha256);
  }
  assert.deepEqual(calls,[100,500]);
});

test('a corrupt, lower resolution or rate-limited candidate leaves the verified original and a retryable gap',async t=>{
  const {options,old}=await setup(t);
  for(const mode of ['corrupt','lower','rate-limit']){
    const transfer=async(_media,file)=>{
      if(mode==='rate-limit')throw Object.assign(Error('limited'),{code:'rate-limit'});
      await fs.writeFile(file,mode==='corrupt'?png().subarray(0,24):png(50,50));
      return {ext:'png',quality:'best',width:500,height:500};
    };
    const result=await archive(at(500),{...options,transfer});
    const current=result.record.media[0];
    assert.equal(current.sha256,old.sha256);
    assert.equal(current.file,old.file);
    assert.equal(current.width,100);
    assert.deepEqual(await fs.readFile(path.join(result.record.folder,current.file)),png(100,100));
    assert.equal(result.counts.upgraded,0);
    assert.equal(result.counts.limited,1);
    assert.ok(result.errors.includes(mode==='rate-limit'?mode:'quality-upgrade-failed'));
    assert.deepEqual(result.pending.mediaIds,['a']);
  }
  const repaired=await archive(at(500),{...options,retry:true});
  assert.equal(repaired.counts.upgraded,1);
  assert.equal(repaired.pending,null);
});

test('equal top dimensions can confirm a limited image with no download or upgrade count',async t=>{
  const {options,calls}=await setup(t);
  const file=path.join(options.previous.folder,'metadata.json');
  const saved=JSON.parse(await fs.readFile(file));
  saved.media[0].quality='limited';
  await fs.writeFile(file,JSON.stringify(saved));
  const result=await archive(at(100),options);
  assert.equal(result.record.media[0].quality,'best');
  assert.equal(result.counts.upgraded,0);
  assert.equal(result.counts.skipped,1);
  assert.equal(result.pending,null);
  assert.deepEqual(calls,[100]);
});

test('ALT-only retries never fetch a higher resolution candidate until the next normal update',async t=>{
  const {options,calls}=await setup(t);
  const next=at(500);
  Object.assign(next.media[0],{altState:'present',alt:'caption'});
  const retry=await archive(next,{...options,retry:true});
  assert.equal(retry.record.media[0].alt,'caption');
  assert.equal(retry.counts.versions,0);
  assert.deepEqual(calls,[100]);
  assert.equal((await archive(next,options)).counts.upgraded,1);
  assert.deepEqual(calls,[100,500]);
});

test('a legacy best is checked locally and a missing decoder preserves the file without attempting a download',async t=>{
  const {options,old,calls}=await setup(t);
  const file=path.join(options.previous.folder,'metadata.json');
  const legacy=JSON.parse(await fs.readFile(file));
  legacy.media[0].integrityVersion=1;
  await fs.writeFile(file,JSON.stringify(legacy));
  const unavailable=await archive(at(100),{...options,commandRunner:async()=>{throw Object.assign(Error(),{code:'ENOENT'});}});
  assert.equal(unavailable.record.media[0].sha256,old.sha256);
  assert.equal(unavailable.record.media[0].integrity,'unverified');
  assert.equal(unavailable.counts.limited,1);
  assert.ok(unavailable.errors.includes('media-unverified'));
  const checked=await archive(at(100),options);
  assert.equal(checked.record.media[0].integrityVersion,integrityVersion);
  assert.equal(checked.pending,null);
  assert.deepEqual(calls,[100]);
});

test('a legacy header-only best is re-fetched even with matching SHA, size and mtime',async t=>{
  const {options,old,calls}=await setup(t);
  const file=path.join(options.previous.folder,'metadata.json');
  const legacy=JSON.parse(await fs.readFile(file));
  const data=png(100,100).subarray(0,24);
  legacy.media[0].file='media-'+hash('a:'+hash(data)).slice(0,16)+'.png';
  const mediaFile=path.join(options.previous.folder,legacy.media[0].file);
  await fs.writeFile(mediaFile,data);
  Object.assign(legacy.media[0],{integrityVersion:1,sha256:hash(data),bytes:data.length,mtimeMs:(await fs.stat(mediaFile)).mtimeMs});
  await fs.writeFile(file,JSON.stringify(legacy));
  const repaired=await archive(at(100),options);
  assert.deepEqual(calls,[100,100]);
  assert.equal(repaired.counts.upgraded,0);
  assert.equal(repaired.record.media[0].integrity,'verified');
  assert.equal(repaired.record.media[0].sha256,old.sha256);
});

test('collision at the candidate destination is never overwritten and identical orphan is reusable',async t=>{
  const {options,old}=await setup(t);
  const data=png(500,500);
  const file='media-'+hash('a:'+hash(data)).slice(0,16)+'.png';
  const target=path.join(options.previous.folder,file);
  await fs.writeFile(target,'different');
  await assert.rejects(archive(at(500),options),{code:'archive-conflict'});
  assert.equal(await fs.readFile(target,'utf8'),'different');
  assert.equal(JSON.parse(await fs.readFile(path.join(options.previous.folder,'metadata.json'))).media[0].file,old.file);
  await fs.writeFile(target,data);
  const before=await fs.stat(target);
  assert.equal((await archive(at(500),options)).record.media[0].file,file);
  assert.equal((await fs.stat(target)).ino,before.ino);
});

test('resolution orientation, both sides, audio and validation constrain replacement',()=>{
  const prior={width:1920,height:1080,quality:'best',hasAudio:true};
  const larger={...prior,width:2160,height:3840,valid:true,integrity:'verified'};
  assert.equal(compareResolution(prior,{width:1080,height:1920}),0);
  assert.equal(shouldAttemptUpgrade(prior,larger),true);
  assert.equal(shouldAttemptUpgrade(prior,{}),false);
  assert.equal(isSafeReplacement(prior,larger),true);
  for(const change of [{hasAudio:false},{valid:false},{width:600},{quality:'limited'}]){
    assert.equal(isSafeReplacement(prior,{...larger,...change}),false);
  }
});

const {compareVideo,videoQuality}=require('../src/main/sns/mediaQuality');
test('audio evidence precedes resolution, then FPS and bitrate determine quality',()=>{
  const hd={width:1920,height:1080,valid:true,integrity:'verified',fps:30,bitrate:2000000,hasAudio:false};
  const audible={...hd,width:1280,height:720,hasAudio:true};
  assert.equal(compareVideo(audible,hd,{expectedAudio:'required'}),1);
  for(const expectedAudio of ['required','unknown'])
    assert.equal(videoQuality(hd,{...hd,expectedAudio},true),'audio-unverified');
  assert.equal(videoQuality(hd,{...hd,expectedAudio:'none'},true),null);
  assert.equal(videoQuality(audible,audible,false),'video-quality-unverified');
  assert.equal(compareVideo({...audible,fps:60,bitrate:1000000},audible),1);
  assert.equal(compareVideo({...audible,bitrate:3000000},audible),1);
  assert.equal(isSafeReplacement({...audible,type:'video'},{...audible,fps:24}),false);
});
test('a worse tool result cannot erase the higher resolution direct candidate',async t=>{
  const {root,signal}=await fixture(t);
  const file=path.join(root,'video.part'),better=sample('mp4',128,72),lower=sample('mp4',64,36);
  let calls=0;
  const result=await transfer({type:'video',ext:'mp4',directBest:true,videoUseTool:true,urls:['direct'],
    width:128,height:72,postUrl:'https://x.com/example/status/'+post.id,expectedAudio:'required'},file,signal,null,{
    post,download:async(_,dest)=>fs.writeFile(dest,better),
    runTool:async(_,args)=>{
      calls++;
      const filepath=args[args.indexOf('-o')+1].replace('%(ext)s','mp4');
      await fs.writeFile(filepath,lower);
      return {stdout:JSON.stringify({filepath,width:64,height:36})};
    }
  });
  assert.equal(calls,1);
  assert.equal(result.source,'direct');
  assert.equal(result.quality,'limited');
  assert.ok(result.fps>0 && result.bitrate>0 && result.audioCodec==='aac');
  assert.deepEqual(await fs.readFile(file),better);
  assert.deepEqual(await fs.readdir(root),['video.part']);
});
test('a low direct result continues to the next URL and a silent source is accepted only with evidence',async t=>{
  const {root,signal}=await fixture(t);
  const file=path.join(root,'video.part');
  const bytes=require('node:child_process').execFileSync('ffmpeg',['-nostdin','-v','error','-f','lavfi',
    '-i','color=blue:size=128x72:rate=5:duration=0.4','-c:v','mpeg4','-movflags','frag_keyframe+empty_moov','-f','mp4','pipe:1']);
  const calls=[];
  const media={type:'video',ext:'mp4',directBest:true,urls:['one','two'],width:128,height:72,variantVerified:true,
    variants:[{urls:['one','two']}],expectedAudio:'none'};
  const result=await transfer(media,file,signal,null,{download:async(url,dest)=>{
    calls.push(url);
    await fs.writeFile(dest,url==='one'?sample('mp4',64,36):bytes);
  }});
  assert.deepEqual(calls,['one','two']);
  assert.equal(result.hasAudio,false);
  assert.equal(result.quality,'best');
  const limited=await transfer({...media,expectedAudio:'required'},file+'2',signal,null,{
    download:async(_,dest)=>fs.writeFile(dest,bytes)});
  assert.equal(limited.quality,'limited');
  assert.equal(limited.qualityIssue,'audio-unverified');
});
test('TikTok retains per-variant URLs, dimensions, FPS and bitrate',()=>{
  const {accountPage}=require('../src/main/sns/tiktokWeb');
  const author={id:'17',uniqueId:'example'};
  const bitrateInfo=[30,60].map(FPS=>({FPS,Bitrate:FPS===60?3000000:4000000,
    PlayAddr:{Width:1080,Height:1920,UrlList:['https://cdn.tiktokcdn.com/'+FPS+'.mp4']}}));
  const result=accountPage({platform:'TikTok',handle:'example'},{hasMore:false,statusCode:0,
    itemList:[{author,id:'1',createTime:1234,video:{bitrateInfo,hasAudio:true}}]});
  const [media]=result.posts[0].media;
  assert.deepEqual(media.variants.map(v=>v.fps),[60,30]);
  assert.equal(media.bitrate,3000000);
  assert.equal(media.expectedAudio,'required');
  assert.equal(media.urls.length,2);
});

test('merging repeated source observations keeps the strongest audio and FPS evidence',()=>{
  const {mergePost,postSignature}=require('../src/main/sns/contentMerge');
  function listing(fps,bitrate,expectedAudio){
    const variant={urls:[String(fps)],width:1280,height:720,fps,bitrate};
    return {...post,media:[{...variant,type:'video',id:'v',variants:[variant],variantVerified:true,expectedAudio}]};
  }
  const high=listing(60,1800000,'unknown'),low=listing(30,2000000,'required');
  const merged=mergePost(high,low);
  const [media]=merged.media;
  assert.equal(media.fps,60);
  assert.equal(media.expectedAudio,'required');
  assert.deepEqual(media.variants.map(v=>v.fps),[60,30]);
  assert.equal(postSignature(merged),postSignature(mergePost(low,high)));
  assert.deepEqual(media.urls,['60','30']);
  for(const change of [{fps:59},{bitrate:1799999}]){
    assert.equal(videoQuality({...media,...change,hasAudio:true},media,true),'video-quality-unverified');
  }
});
test('a selected tool format is checked even when the listing reports a smaller size',async t=>{
  const {root,signal}=await fixture(t);
  const result=await transfer({type:'video',videoUseTool:true,width:64,height:36,postUrl:'https://x.com/example/status/'+post.id,expectedAudio:'required'},
    path.join(root,'tool.part'),signal,null,{post,runTool:async(_,args)=>{
      const filepath=args[args.indexOf('-o')+1].replace('%(ext)s','mp4');
      await fs.writeFile(filepath,sample('mp4',64,36));
      return {stdout:JSON.stringify({filepath,width:128,height:72,acodec:'aac'})};
    }});
  assert.equal(result.quality,'limited');
  assert.equal(result.qualityIssue,'video-quality-unverified');
});
