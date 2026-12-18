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

async function videoRun(t,platform,{toolOnly=false}={}){
  const {root,signal}=await fixture(t);
  const account={platform,handle:post.account};
  const bytes=sample();
  const probe=path.join(root,'probe');
  await fs.writeFile(probe,bytes);
  const {bitrate,fps}=await validateMediaFile(probe,{type:'video',signal});
  const source={bytes,bitrate:bitrate+1,width:32,height:24,fps,id:'top'};
  const calls={direct:0,tool:0,checks:0};
  let previous,sequence=0;
  const run=async(retry=false)=>{
    const {width,height,bitrate,fps,id}=source;
    const url='https:'+'//video.'+(platform==='X'?'twimg':'tiktokcdn')+'.com/movie.mp4?rotate='+ ++sequence;
    const author={id:post.accountId,name:post.account,uniqueId:post.account};
    const variants=toolOnly?[]:[{width,height,bitrate,fps,id,url}];
    const [entry]=platform==='X'?require('../src/main/sns/sources').normalize(account,'posts',[
      [3,url,{author,tweet_id:post.id,media_id:'v',extension:'mp4',width:source.noSize?0:width,
        height:source.noSize?0:height,date,hasAudio:true,variants}]
    ]):require('../src/main/sns/tiktokWeb').accountPage(account,{statusCode:0,hasMore:false,itemList:[
      {author,id:post.id,createTime:Date.parse(date)/1000,video:{hasAudio:true,width,height,bitrate,fps,playAddr:url,
        bitrateInfo:toolOnly?[]:[
        {GearName:id,Bitrate:bitrate,FPS:fps,PlayAddr:{Width:width,Height:height,UrlList:[url],DataSize:source.size}}
      ]}}
    ]}).posts;
    Object.assign(entry.media[0],source.listing);
    const result=await archive(entry,{root,signal,previous,retry,transfer:(media,file)=>transfer(media,file,signal,null,{
      post:entry,download:async(_,dest)=>{
        calls.direct++;
        if(source.error)throw Object.assign(Error(),{code:source.error});
        await fs.writeFile(dest,source.bytes);
      },
      runTool:async(_,args)=>{
        const format={width,height,fps,vbr:bitrate/1000,acodec:'aac',format_id:id,...source.tool};
        const output=selected=>{
          const lines=[];
          if(source.ranked && args.includes('res,fps,vbr,tbr') && args.some(arg=>arg.includes('formats.:.')))
            lines.push(JSON.stringify(source.formats||[format]));
          return {stdout:[...lines,JSON.stringify(selected)].join('\n')};
        };
        if(args.includes('--simulate')){
          calls.checks++;
          return output(format);
        }
        calls.tool++;
        const filepath=args[args.indexOf('-o')+1].replace('%(ext)s','mp4');
        await fs.writeFile(filepath,source.toolBytes||source.bytes);
        return output({...format,filepath});
      }
    })});
    previous=result.record;
    return result;
  };
  return {run,calls,source,bitrate,account:{...account,accountId:post.accountId}};
}

for(const platform of ['X','TikTok']){
  test('R061 '+platform+' renews R060 evidence, verifies the ranked download and rechecks without a transfer',async t=>{
    const {run,source,calls,bitrate}=await videoRun(t,platform,{toolOnly:platform==='X'});
    const first=await run();
    const file=path.join(first.record.folder,'metadata.json');
    const old=JSON.parse(await fs.readFile(file));
    const m=old.media[0];
    assert.ok(m.videoEvidence && m.toolEvidence);
    delete m.videoEvidenceVersion;
    // R060 stored unversioned hashes of both the offer and the tool result.
    const format=['top',32,24,source.fps,source.bitrate,null,null];
    const variants=platform==='X'?[]:[JSON.stringify(format)];
    const offer=platform==='X'?[null,32,24,0,0,null,null]:format;
    m.videoEvidence=hash(JSON.stringify([m.sha256,m.id,offer,'required',0,platform!=='X',true,true,variants]));
    m.toolEvidence=hash(JSON.stringify([null,null,[...format.slice(0,6),'aac'],'required',null,false,false,false,[]]));
    await fs.writeFile(file,JSON.stringify(old));
    source.ranked=true;
    source.tool={filesize:source.bytes.length,vcodec:'mpeg4',duration:0.4};
    const result=await run();
    assert.equal(result.pending,null);
    assert.equal(result.record.media[0].bitrate,bitrate);
    assert.equal(result.record.media[0].sha256,m.sha256);
    assert.equal(result.counts.upgraded,0);
    assert.equal(result.record.media[0].quality,'best');
    assert.equal(result.record.media[0].sourceVariantId,'top');
    const before={...calls};
    assert.equal((await run()).pending,null);
    assert.equal((await run(true)).pending,null);
    assert.equal(calls.tool,before.tool);
    assert.equal(calls.direct,before.direct);
    assert.doesNotMatch(JSON.stringify(result.record.media),/https:|rotate/);
    source.tool={...source.tool,format_id:'higher',width:64,height:48};
    assert.ok((await run()).pending);
    assert.ok(calls.tool>before.tool);
  });
}

test('R062 X can verify a paired top video and audio, then recheck the pair without a new transfer',async t=>{
  const {run,source,calls}=await videoRun(t,'X',{toolOnly:true});
  const v={format_id:'hls-video',width:32,height:24,vcodec:'mpeg4',acodec:'none',fps:source.fps,vbr:source.bitrate/1000};
  const a={format_id:'hls-audio',vcodec:'none',acodec:'aac',tbr:128};
  source.ranked=true;
  source.tool={format_id:'hls-video+hls-audio',vcodec:'mpeg4',tbr:v.vbr+128};
  for(const formats of [[v],[a,v,a],[a,v,{...v,width:64,height:48,format_id:'high'}],
    [{...a,has_drm:true},v],[a,v,{...a,tbr:256,format_id:'better'}],[a,{...v,acodec:'aac'}]]){
    source.formats=formats;
    assert.ok((await run()).pending);
  }
  source.formats=[a,v];
  const ok=await run();
  assert.equal(ok.pending,null);
  assert.equal(ok.counts.upgraded,0);
  assert.equal(ok.record.media[0].sourceVariantId,'hls-video+hls-audio');
  const transfers=calls.tool+calls.direct;
  assert.equal((await run()).pending,null);
  assert.equal(calls.tool+calls.direct,transfers);
  assert.equal(calls.checks,1);
});

test('R062 remuxing the identical X streams keeps the prior file without counting an upgrade',async t=>{
  const {run,source,calls}=await videoRun(t,'X',{toolOnly:true});
  const first=await run();
  const file=path.join(first.record.folder,'metadata.json');
  const old=JSON.parse(await fs.readFile(file));
  delete old.media[0].videoEvidenceVersion;
  await fs.writeFile(file,JSON.stringify(old));
  const v={format_id:'hls-video',width:32,height:24,vcodec:'mpeg4',acodec:'none',fps:source.fps,vbr:source.bitrate/1000};
  source.ranked=true;
  source.formats=[{format_id:'hls-audio',vcodec:'none',acodec:'aac',tbr:128},v];
  source.tool={format_id:'hls-video+hls-audio',vcodec:'mpeg4',tbr:v.vbr+128};
  source.toolBytes=Buffer.concat([source.bytes,Buffer.from([0,0,0,8,102,114,101,101])]);
  const next=await run();
  assert.equal(next.pending,null);
  assert.equal(next.counts.upgraded,0);
  assert.equal(next.counts.skipped,1);
  assert.equal(next.record.media[0].sha256,old.media[0].sha256);
  assert.equal(next.record.media[0].file,old.media[0].file);
  const transfers=calls.tool+calls.direct;
  assert.equal((await run()).pending,null);
  assert.equal(calls.tool+calls.direct,transfers);
});

test('R062 streamhash compares both complete tracks even when FFmpeg defaults to format 2',async()=>{
  const {sameVideoStreams}=require('../src/main/sns/mediaQuality');
  const signal=new AbortController().signal;
  const video='0,v,SHA256='+hash('video'),audio='1,a,SHA256='+hash('audio');
  const pair=video+'\n'+audio;
  const compare=(first,second)=>sameVideoStreams('old','new',{signal,commandRunner:async(_,args)=>{
    const file=args[args.indexOf('-i')+1];
    const version=args[args.indexOf('-format_version')+1];
    const stdout=version==='1'?(file==='old'?first:second):
      '#format: stream checksums\n#version: 2\n#hash: SHA256\n0, 120, '+hash('video')+'\n1, 80, '+hash('audio');
    return {stdout,stderr:''};
  }});
  assert.equal(await compare(pair,video+'\r\n'+audio+'\r\n'),true);
  assert.equal(await compare(pair,'0,v,SHA256='+hash('other')+'\n'+audio),false);
  assert.equal(await compare(pair,video+'\n1,a,SHA256='+hash('other')),false);
  for(const invalid of [video,audio,pair.slice(0,-1)])assert.equal(await compare(invalid,invalid),false);
});

test('R062 unlabelled HLS audio requires both a ranked audio stream and decoded sound',()=>{
  const {toolVideoFormat,matchesTopFormat}=require('../src/main/sns/mediaQuality');
  const input={expectedAudio:'unknown',width:720,height:1280};
  const v={width:720,height:1280,vcodec:'avc1.640020',acodec:'none',format_id:'hls-video',vbr:1200};
  const a={vcodec:'none',tbr:128,format_id:'hls-sound'};
  const s={...v,acodec:undefined,format_id:'hls-video+hls-sound'};
  const actual={...input,valid:true,integrity:'verified',codec:'h264',hasAudio:true,audioCodec:'aac',fps:30,duration:4};
  const format=toolVideoFormat(s,[a,v],input);
  assert.ok(matchesTopFormat(actual,input,format,'X'));
  assert.ok(!matchesTopFormat({...actual,hasAudio:false},input,format,'X'));
  for(const bad of [{...a,tbr:undefined},{...a,acodec:'none'},{...a,format_id:'other'}])
    assert.ok(!toolVideoFormat(s,[bad,v],input).ranked);
});

test('R061 TikTok accepts rounded listing seconds with a verified progressive stream and no variants',async t=>{
  const {run,source,calls}=await videoRun(t,'TikTok',{toolOnly:true});
  source.ranked=true;
  source.listing={duration:1,bitrate:900000};
  source.tool={duration:1,filesize:source.bytes.length,vcodec:'mpeg4',vbr:null,tbr:800};
  const result=await run();
  assert.equal(result.pending,null);
  assert.equal(result.record.media[0].quality,'best');
  assert.equal(calls.direct,0);
  assert.equal((await run()).counts.upgraded,0);
  assert.equal(calls.tool,1);
});

test('R061 TikTok joins different gear names only with matching top bytes and consistent exact sizes',async t=>{
  const {run,source,calls}=await videoRun(t,'TikTok');
  source.ranked=true;
  source.tool={format_id:'progressive',duration:0.4};
  source.size=source.bytes.length+1;
  assert.ok((await run()).pending);
  source.size=source.bytes.length;
  const verified=await run();
  assert.equal(verified.pending,null);
  assert.equal(verified.counts.upgraded,0);
  assert.equal(verified.record.media[0].sourceVariantId,'progressive');
  const downloads=calls.tool;
  await run();
  assert.equal(calls.tool,downloads);
});

test('R061 a new higher format ID returning old bytes stays retryable',async t=>{
  const {run,source,calls}=await videoRun(t,'X',{toolOnly:true});
  source.ranked=true;
  assert.equal((await run()).pending,null);
  source.id='higher';
  source.bitrate+=1000;
  const failed=await run();
  assert.ok(failed.pending);
  assert.equal(failed.counts.upgraded,0);
  const count=calls.tool;
  await run(true);
  assert.ok(calls.tool>count);
});

test('R061 unversioned evidence cannot be promoted by the listing when the tool offers more',async t=>{
  const {run,source,calls,bitrate}=await videoRun(t,'TikTok');
  const first=await run();
  const file=path.join(first.record.folder,'metadata.json');
  const old=JSON.parse(await fs.readFile(file));
  delete old.media[0].videoEvidenceVersion;
  await fs.writeFile(file,JSON.stringify(old));
  source.bitrate=bitrate;
  source.ranked=true;
  source.tool={width:64,height:48};
  const count=calls.tool;
  const next=await run();
  assert.ok(calls.tool>count);
  assert.ok(next.pending);
});

test('R061 a mismatched size, higher candidate or wrong format never certifies matching bytes',async t=>{
  const {run,source,calls,bitrate}=await videoRun(t,'TikTok');
  source.ranked=true;
  source.bitrate=bitrate+1000;
  const top={width:32,height:24,fps:source.fps,vbr:source.bitrate/1000,acodec:'aac',format_id:'top'};
  for(const [tool,formats] of [
    [{filesize:source.bytes.length+1},null],
    [{},[top,{...top,format_id:'better',vbr:top.vbr+1}]],
    [{format_id:'lower'},[top]],
    [{vcodec:'h264'},null],
    [{duration:3},null],
    [{fps:source.fps+1},null]
  ]){
    source.tool=tool;
    source.formats=formats;
    const count=calls.tool;
    const result=await run();
    assert.ok(calls.tool>count);
    assert.ok(result.pending);
    assert.equal(result.counts.upgraded,0);
  }
});

for(const platform of ['X','TikTok']){
  test('R060 '+platform+' keeps byte-identical verified video when only its nominal rate changes',async t=>{
    const {run,calls,source,bitrate}=await videoRun(t,platform);
    source.bitrate=bitrate;
    const first=await run();
    const prior=first.record.media[0];
    assert.equal(prior.quality,'best');
    source.bitrate=bitrate+1;
    const checked=await run();
    const attempts={...calls};
    for(const result of [checked,await run(),await run(true)]){
      const media=result.record.media[0];
      assert.equal(media.sha256,prior.sha256);
      assert.equal(media.file,prior.file);
      assert.equal(media.quality,'limited');
      assert.equal(media.upgradeError,undefined);
      assert.deepEqual(result.errors,['video-quality-unverified']);
      assert.equal(result.counts.upgraded,0);
      assert.equal(result.record.versions.length,0);
    }
    assert.deepEqual(calls,attempts);
    source.bitrate=bitrate;
    const corrected=await run();
    assert.equal(corrected.pending,null);
    assert.equal(corrected.counts.upgraded,0);
    assert.deepEqual(calls,attempts);
    source.id='other';
    source.bitrate=bitrate+500;
    const higher=await run();
    assert.deepEqual(higher.errors,['quality-upgrade-failed']);
    assert.equal(higher.record.media[0].sha256,prior.sha256);
    const count=calls.direct;
    await run(true);
    assert.ok(calls.direct>count);
  });

  test('R060 '+platform+' keeps measured and advertised rates separate on repeat and retry',async t=>{
    const {run,calls,source,bitrate,account}=await videoRun(t,platform);
    const first=await run();
    assert.equal(first.record.media[0].bitrate,bitrate);
    assert.deepEqual(first.errors,['video-quality-unverified']);
    const original={...calls};
    for(const retry of [false,true]){
      const next=await run(retry);
      assert.deepEqual(calls,original);
      assert.equal(next.counts.skipped,1);
      assert.equal(next.counts.upgraded,0);
      assert.equal(next.counts.limited,1);
      assert.equal(next.record.media[0].quality,'limited');
      assert.deepEqual(next.pending.issues,['video-quality-unverified']);
      assert.equal(next.record.media[0].sha256,hash(source.bytes));
      assert.doesNotMatch(JSON.stringify(next.record.media),/rotate|https:/);
      const plan=await require('../src/main/sns/retry').buildRetryPlan(account,[next.record]);
      assert.equal(plan.summary.lowQuality,1);
    }
    source.bitrate=bitrate;
    const verified=await run();
    assert.equal(verified.pending,null);
    assert.deepEqual(calls,original);
    assert.equal(verified.counts.upgraded,0);
  });
}

test('R060 rechecks a tool-only format without downloading it and detects a new selection',async t=>{
  const {run,calls,source}=await videoRun(t,'X',{toolOnly:true});
  await run();
  const before={...calls};
  const next=await run();
  assert.equal(calls.direct,before.direct);
  assert.equal(calls.tool,before.tool);
  assert.equal(calls.checks,1);
  assert.deepEqual(next.errors,['video-quality-unverified']);
  source.id='new';
  source.bitrate+=500;
  const failed=await run();
  assert.deepEqual(failed.pending.issues,['quality-upgrade-failed']);
  assert.ok(calls.tool>before.tool);
});

test('R060 a verified tool correction clears uncertainty without counting identical bytes as an upgrade',async t=>{
  const {run,source,bitrate}=await videoRun(t,'X',{toolOnly:true});
  source.noSize=true;
  assert.deepEqual((await run()).errors,['video-quality-unverified']);
  source.bitrate=bitrate;
  const result=await run();
  assert.equal(result.pending,null);
  assert.equal(result.counts.upgraded,0);
  assert.equal(result.record.media[0].quality,'best');
});

test('R060 a higher selected format cannot be hidden by weaker listing dimensions on a repeat',async t=>{
  const {run,source,calls}=await videoRun(t,'X');
  source.tool={width:64,height:48,format_id:'larger'};
  await run();
  const result=await run();
  assert.equal(calls.tool,2);
  assert.equal(result.record.media[0].quality,'limited');
  assert.ok(result.pending);
});

test('R060 legacy evidence is renewed once, and damage, a better format and a 429 force another attempt',async t=>{
  const {run,calls,source}=await videoRun(t,'X');
  const {record}=await run();
  const file=path.join(record.folder,'metadata.json');
  const legacy=JSON.parse(await fs.readFile(file));
  const item=legacy.media[0];
  delete item.videoEvidence;
  item.upgradeError='quality-upgrade-failed';
  await fs.writeFile(file,JSON.stringify(legacy));
  assert.deepEqual((await run()).errors,['video-quality-unverified']);
  assert.equal(calls.direct,2);
  await run();
  assert.equal(calls.direct,2);
  await fs.writeFile(path.join(record.folder,item.file),Buffer.alloc(item.bytes));
  assert.equal((await run(true)).record.media[0].integrity,'verified');
  assert.equal(calls.direct,3);
  Object.assign(source,{width:64,height:48,id:'larger',bitrate:1});
  const low=await run();
  assert.deepEqual(low.errors,['quality-upgrade-failed']);
  assert.equal(low.record.media[0].sha256,item.sha256);
  source.error='rate-limit';
  assert.ok((await run()).errors.includes('rate-limit'));
  delete source.error;
  source.bytes=sample('mp4',64,48);
  const upgraded=await run(true);
  assert.equal(upgraded.counts.upgraded,1);
  assert.equal(upgraded.pending,null);
  assert.equal((await run()).counts.upgraded,0);
  assert.equal(calls.direct,6);
});

test('R060 low resolution and missing audio remain eligible even with matching source identifiers',async t=>{
  const {run,source,calls}=await videoRun(t,'TikTok');
  source.width=64;
  source.height=48;
  await run();
  await run();
  assert.equal(calls.direct,2);
  source.bytes=require('node:child_process').execFileSync('ffmpeg',['-nostdin','-v','error','-f','lavfi',
    '-i','color=blue:size=64x48:rate=5:duration=0.4','-c:v','mpeg4','-movflags','frag_keyframe+empty_moov','-f','mp4','pipe:1']);
  const silent=await run();
  assert.equal(silent.record.media[0].hasAudio,true);
  assert.equal(silent.counts.upgraded,0);
  await run(true);
  assert.equal(calls.direct,4);
});

test('R060 a stable direct-only X video can stay unverified without downloading every run',async t=>{
  const {root,signal}=await fixture(t);
  const bytes=sample();
  let calls=0;
  const input={id:'v',type:'video',ext:'mp4',width:32,height:24,directBest:true,
    expectedAudio:'required',videoUseTool:false,sourceVariantId:'direct',urls:['synthetic']};
  const run=previous=>archive({...post,media:[input]},{root,signal,previous,
    transfer:(media,file)=>transfer(media,file,signal,null,{post,
      download:async(_,dest)=>{calls++;await fs.writeFile(dest,bytes);}})});
  const first=await run();
  const second=await run(first.record);
  assert.deepEqual(second.pending.issues,['video-quality-unverified']);
  assert.equal(calls,1);
  input.sourceVariantId='changed';
  await run(second.record);
  assert.equal(calls,2);
});

test('R060 identical silent files remain audio-unverified and eligible to recover their missing track',async t=>{
  const {run,source,calls}=await videoRun(t,'TikTok');
  source.bytes=require('node:child_process').execFileSync('ffmpeg',['-nostdin','-v','error','-f','lavfi',
    '-i','color=blue:size=32x24:rate=5:duration=0.4','-c:v','mpeg4','-movflags','frag_keyframe+empty_moov','-f','mp4','pipe:1']);
  assert.deepEqual((await run()).pending.issues,['audio-unverified']);
  assert.deepEqual((await run(true)).pending.issues,['audio-unverified']);
  assert.equal(calls.direct,2);
  source.bytes=sample();
  source.bitrate=1;
  const repaired=await run(true);
  assert.equal(repaired.counts.upgraded,1);
  assert.equal(repaired.pending,null);
});
