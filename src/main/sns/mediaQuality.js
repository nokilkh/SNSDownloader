const fs=require('node:fs/promises');
const {createHash}=require('node:crypto');
const {inspectEnvelope,streamProperties}=require('./mediaProbe');
const {command}=require('./sources');

// Phase 1 also stamped version 1 after a header-only probe.
const integrityVersion=2;
const videoEvidenceVersion=2;

function dimensions(value) {
  const pair=[Number(value?.width),Number(value?.height)];
  return pair.every(n=>Number.isSafeInteger(n) && n>0)?pair.sort((a,b)=>b-a):null;
}

function compareResolution(a,b) {
  const x=dimensions(a),y=dimensions(b);
  if(!x || !y)return null;
  return Math.sign(x[0]-y[0] || x[1]-y[1] || x[0]*x[1]-y[0]*y[1]);
}

function meetsResolution(actual,expected) {
  const a=dimensions(actual),b=dimensions(expected);
  return Boolean(a && b && a.every((v,i)=>v>=b[i]));
}

function compareVideo(a,b,expected={}){
  const score=item=>[
    Number(item.valid===true && item.integrity==='verified' && !!dimensions(item)),
    Number(expected.expectedAudio==='none' || item.hasAudio===true),
    (item.width||0)*(item.height||0),item.fps||0,item.bitrate||0,Number(Boolean(item.confirmed))
  ];
  const left=score(a),right=score(b);
  for(let i=0;i<left.length;i++)if(left[i]!==right[i])return Math.sign(left[i]-right[i]);
  return 0;
}
function matchesStream(actual,expected){
  return meetsResolution(actual,expected) && (expected.expectedAudio==='none' || actual.hasAudio) &&
    (!(expected.fps>0) || actual.fps>=expected.fps) &&
    (!(expected.duration>0) || actual.duration>=expected.duration-Math.min(0.25,1/(actual.fps||30)));
}
function videoQuality(actual,expected,confirmed){
  if(expected.expectedAudio!=='none' && !actual.hasAudio)return 'audio-unverified';
  if(!confirmed || !matchesStream(actual,expected) ||
    (expected.bitrate>0 && !(actual.bitrate>=expected.bitrate)))return 'video-quality-unverified';
  return null;
}

// yt-dlp orders formats from worst to best under the requested -S order.
// A download's own format_id alone says nothing about higher alternatives.
function toolVideoFormat(selected,formats,input){
  const format={
    width:selected.width,height:selected.height,fps:selected.fps,
    bitrate:Number(selected.vbr || selected.tbr)*1000||0,
    expectedAudio:selected.acodec && selected.acodec!=='none'?'required':input.expectedAudio,
    codec:selected.vcodec,audioCodec:selected.acodec,sourceVariantId:selected.format_id,
    duration:selected.duration,filesize:selected.filesize
  };
  if(formats===undefined)return format;
  format.ranked=false;
  if(!Array.isArray(formats) || !formats.length)return format;
  const videos=formats.filter(f=>f && f.vcodec!=='none' && !f.has_drm);
  const top=videos.at(-1);
  if(!top || !dimensions(top) || typeof top.format_id!=='string' ||
    !/^[\w.-]{1,128}$/.test(top.format_id) || ['.','..'].includes(top.format_id) ||
    formats.filter(f=>f?.format_id===top.format_id).length!==1 ||
    videos.some(f=>outranks(f,top)))return format;
  // bv*+ba can produce a single file from two ranked HLS streams. The
  // joined file has its own total bitrate and size, not the video track's.
  const paired=top.format_id!==selected.format_id;
  if(paired){
    const audios=formats.filter(f=>f?.vcodec==='none' && !f.has_drm && f.acodec!=='none' &&
      (f.acodec || f.abr>0 || f.tbr>0));
    const audio=audios.at(-1);
    if(!audio || top.acodec!=='none' || !top.vcodec || top.vcodec!==selected.vcodec ||
      typeof audio.format_id!=='string' || !/^[\w.-]+$/.test(audio.format_id) ||
      selected.acodec==='none' || (audio.acodec && selected.acodec && audio.acodec!==selected.acodec) ||
      formats.filter(f=>f?.format_id===audio.format_id).length!==1 ||
      selected.format_id!==top.format_id+'+'+audio.format_id || selected.format_id.length>128 ||
      formats.some(f=>f?.format_id===selected.format_id) ||
      audios.some(f=>(f.abr||f.tbr||0)>(audio.abr||audio.tbr||0)))return format;
    // An unlabelled audio codec is common on X. The selected audio track
    // must still be present in the fully decoded output.
    format.expectedAudio='required';
    format.audioCodec??=audio.acodec;
  }
  const keys=paired?['width','height','fps','vbr','vcodec']:['width','height','fps','vbr','tbr','filesize','vcodec','acodec'];
  for(const key of keys){
    if(top[key]!=null && selected[key]!=null && top[key]!==selected[key])return format;
  }
  if(compareResolution(selected,top)!==0)return format;
  if(!paired)format.filesize??=top.filesize;
  format.fps??=top.fps;
  format.codec??=top.vcodec;
  if(!paired)format.audioCodec??=top.acodec;
  format.bitrate ||= Number(top.vbr || top.tbr)*1000||0;
  format.ranked=true;
  // TikTok lists one rendition with multiple CDN endpoints. yt-dlp
  // indexes those endpoints and truncates bits/s to whole kbit/s.
  const first=input.variants?.[0],key=first?.toolFormatId;
  if(!paired && key && top.format_id.replace(/-\d+$/,'')===key &&
    first.filesize>0 && first.filesize===format.filesize &&
    first.width===format.width && first.height===format.height &&
    Math.floor(first.bitrate/1000)*1000===format.bitrate &&
    format.codec===(key.startsWith('h264_')?'h264':'h265') &&
    !input.variants.slice(1).some(v=>v.filesize===first.filesize || v.toolFormatId===key) &&
    videos.filter(v=>typeof v.format_id==='string' && v.format_id.replace(/-\d+$/,'')===key).every(v=>
      v.filesize===first.filesize && v.width===first.width && v.height===first.height && v.vcodec===format.codec))
    format.listingKey=key;
  return format;
}

function outranks(a,b){
  const resolution=v=>Math.min(v.width||0,v.height||0);
  return (resolution(a)-resolution(b) || (a.fps||0)-(b.fps||0) ||
    (a.vbr||0)-(b.vbr||0) || (a.tbr||a.bitrate||0)-(b.tbr||b.bitrate||0))>0;
}

function matchesSize(actual,offer){
  return offer?.filesize==null || (Number.isSafeInteger(offer.filesize) && offer.filesize===actual.bytes);
}

const codecAliases=new Map([['avc1','h264'],['avc3','h264'],['h265','hevc'],['hev1','hevc'],
  ['hvc1','hevc'],['av01','av1'],['vp09','vp9'],['mp4a','aac'],['mp4v','mpeg4']]);
function matchesCodec(actual,advertised){
  const name=String(advertised||'').toLowerCase().split('.')[0];
  return !name || name==='unknown' || (codecAliases.get(name)||name)===actual;
}

// Only the verified file produced by this selection (or its byte-identical
// direct copy) may substitute format provenance for the strict bitrate test.
function matchesTopFormat(actual,input,selected,platform,sameDirect=false){
  if(!selected?.ranked || !actual.valid || actual.integrity!=='verified' ||
    !matchesSize(actual,selected) || compareResolution(actual,selected)!==0 ||
    !matchesCodec(actual.codec,selected.codec) ||
    (actual.hasAudio && !matchesCodec(actual.audioCodec,selected.audioCodec)) ||
    !(actual.fps>0) || !(actual.duration>0) ||
    (selected.audioCodec==='none' && input.expectedAudio!=='none') ||
    (selected.audioCodec && selected.audioCodec!=='none' && !actual.hasAudio))return false;
  const top=input.variants?.[0];
  if(top && (!input.variantVerified || !matchesSize(actual,top) ||
    input.variants.some(v=>outranks(v,top))))return false;
  const id=top?.sourceVariantId??input.sourceVariantId;
  const joined=platform==='TikTok' && top?.toolFormatId && top.toolFormatId===selected.listingKey;
  // TikTok's listing gear name and extractor ID can use different namespaces.
  // Require the actual first variant's bytes when they cannot be joined by ID.
  if(id!=null && id!==selected.sourceVariantId && !joined &&
    !(platform==='TikTok' && top && sameDirect &&
      !input.variants.some(v=>v.sourceVariantId===selected.sourceVariantId)))return false;
  if(input.variantVerified && input.bitrate>0 && selected.bitrate>0 && selected.bitrate<input.bitrate &&
    compareResolution(input,selected)===0 && !(selected.fps>input.fps) && !sameDirect &&
    !(joined && input.bitrate===top.bitrate))return false;
  const matches=offer=>{
    // TikTok publishes whole seconds. Only the proven rendition can use
    // this precision, and fractional stream durations still take precedence.
    const rounded=platform==='TikTok' && Number.isInteger(offer.duration) &&
      Math.ceil(actual.duration)===offer.duration;
    return matchesStream(actual,{...offer,width:offer.width||selected.width,height:offer.height||selected.height,
      duration:rounded?actual.duration:offer.duration});
  };
  return matches(input) && matches(selected) && (!top || matches({...input,...top}));
}

// Bind the advertised format to the verified bytes. Signed locators rotate
// independently of the format and must never become part of the record.
function videoEvidence(input,sha256){
  const format=v=>[v.sourceVariantId,v.width,v.height,v.fps,v.bitrate,v.codec,v.audioCodec,v.filesize,v.ranked,
    ...(v.toolFormatId || v.listingKey?[v.toolFormatId,v.listingKey]:[])];
  const variants=[...new Set((input.variants||[]).map(v=>JSON.stringify(format(v))))].sort();
  return createHash('sha256').update(JSON.stringify([videoEvidenceVersion,sha256,input.id,format(input),input.expectedAudio||'unknown',
    input.duration,Boolean(input.variantVerified),Boolean(input.videoUseTool),Boolean(input.directBest),variants])).digest('hex');
}

function sameVideoOffer(prior,input){
  return prior.videoEvidenceVersion===videoEvidenceVersion && prior.integrity==='verified' && prior.integrityVersion===integrityVersion &&
    prior.sha256 && prior.videoEvidence && (input.expectedAudio==='none' || prior.hasAudio) &&
    !prior.error && !prior.upgradeError && !prior.toolMismatch &&
    ((prior.quality==='limited' && prior.qualityIssue==='video-quality-unverified') ||
      (prior.quality==='best' && prior.toolEvidence && !prior.qualityIssue)) &&
    prior.videoEvidence===videoEvidence(input,prior.sha256);
}

// Nominal bitrate is not a measurement. Reusing a candidate only avoids
// another transfer, it never certifies the highest quality.
function reusableVideo(actual,input,selected){
  if(input.videoUseTool && !selected?.sourceVariantId)return false;
  return (input.variantVerified || selected || (!input.videoUseTool && input.directBest && input.id)) &&
    matchesStream(actual,{...input,width:input.width||selected?.width,height:input.height||selected?.height}) &&
    (!selected || matchesStream(actual,selected));
}

function betterVideoOffer(prior,offer){
  if(!offer)return false;
  if(offer.expectedAudio==='required' && !prior.hasAudio && prior.expectedAudio!=='required')return true;
  if(!meetsResolution(offer,prior))return false;
  if(compareResolution(offer,prior)===1)return true;
  const fps=Math.max(prior.sourceFps||0,prior.fps||0);
  if(offer.fps && offer.fps!==fps)return offer.fps>fps;
  // Legacy records may only have a measured rate, not the old offer.
  return (prior.quality==='best' || prior.sourceBitrate>0) &&
    offer.bitrate>Math.max(prior.sourceBitrate||0,prior.bitrate||0);
}

function shouldAttemptUpgrade(prior,incoming) {
  if(!prior)return true;
  if(incoming.type==='video' && sameVideoOffer(prior,incoming))return false;
  if(incoming.expectedAudio==='required' && !prior.hasAudio)return true;
  if(compareResolution(prior,incoming)===0 && incoming.type==='video'){
    if(incoming.fps && incoming.fps!==(prior.fps||0))return incoming.fps>(prior.fps||0);
    if(incoming.bitrate>(prior.bitrate||0))return true;
  }
  if(!dimensions(incoming))return prior.quality!=='best';
  if(!dimensions(prior))return true;
  if(meetsResolution(prior,incoming))return false;
  return meetsResolution(incoming,prior);
}

function isSafeReplacement(prior,candidate) {
  return candidate.valid===true && candidate.integrity==='verified' && dimensions(candidate)!==null &&
    (!prior || (meetsResolution(candidate,prior) && !(prior.hasAudio && !candidate.hasAudio) &&
      (compareResolution(candidate,prior)!==0 || prior.type!=='video' ||
        compareVideo(candidate,{...prior,valid:true})>=0) &&
      (prior.quality!=='best' || candidate.quality==='best')));
}

// An HLS mux and a progressive MP4 can contain the same encoded packets
// with different container metadata. Hash both tracks without transcoding.
async function sameVideoStreams(first,second,{signal,toolLimiter,commandRunner=command}){
  async function fingerprint(file){
    // FFmpeg 9.1 defaults to streamhash v2. Only v1 labels each digest with its track type.
    const run=()=>commandRunner('ffmpeg',['-nostdin','-v','error','-xerror','-protocol_whitelist','file','-i',file,
      '-map','0:v:0','-map','0:a:0','-c','copy','-f','streamhash','-format_version','1',
      '-hash','sha256','pipe:1'],signal,300000);
    const result=await (toolLimiter?toolLimiter.run(run,signal):run());
    const hash=result.stdout.trim().replaceAll('\r','');
    if(!result.stderr && !result.stderrTruncated && !result.rateLimited &&
      /^0,v,SHA256=[a-f0-9]{64}\n1,a,SHA256=[a-f0-9]{64}$/i.test(hash))return hash;
  }
  try{
    const previous=await fingerprint(first);
    return Boolean(previous && previous===await fingerprint(second));
  }catch{
    signal.throwIfAborted();
    return false;
  }
}

const invalid={valid:false,integrity:'invalid',error:'media-invalid'};
const unverified={valid:false,integrity:'unverified',error:'media-unverified'};
const unavailable=/decoder .*not found|unknown decoder|unsupported codec|not implemented|not currently supported|no decoder|unrecognized option/i;

async function validateMediaFile(file,{type,expected,signal,toolLimiter,commandRunner=command}={}) {
  signal?.throwIfAborted();
  const stat=await fs.lstat(file);
  if(!stat.isFile() || !stat.size || !['image','video'].includes(type))return {...invalid};
  let envelope;
  try{envelope=await inspectEnvelope(file,stat.size,type,signal);}
  catch(error){
    signal?.throwIfAborted();
    if(error.message==='work-limit')return {...unverified};
    throw error;
  }
  if(!envelope)return {...invalid};
  const video=type==='video';
  const run=async(name,args)=>{
    signal?.throwIfAborted();
    const call=()=>commandRunner(name,args,signal,video?300000:30000);
    const result=await (toolLimiter?toolLimiter.run(call,signal):call());
    signal?.throwIfAborted();
    if(result.stderrTruncated || result.rateLimited)throw Error('unverified');
    if(result.stderr?.trim())throw Object.assign(Error('decode'),{code:1,stderr:result.stderr});
    return result.stdout;
  };
  const input=['-protocol_whitelist','file','-i',file];
  try {
    let actual=envelope.dimensions;
    if(envelope.container){
      const data=JSON.parse(await run('ffprobe',['-v','error',...(video?['-count_frames']:[]),
        '-show_streams','-show_format','-of','json',...input]));
      const stream=data.streams?.find(s=>s.codec_type==='video');
      const duration=Number(stream?.duration) || Number(data.format?.duration);
      if(!stream || stream.disposition?.attached_pic || !dimensions(stream) || !stream.codec_name ||
        !data.format?.format_name?.split(',').includes(envelope.container) ||
        (video && (!(Number(stream.nb_read_frames)>0) || Number(stream.nb_frames)>Number(stream.nb_read_frames) ||
          !Number.isFinite(duration) || duration<=0)) ||
        (!video && !['av1','hevc'].includes(stream.codec_name)))return {...invalid};
      if(actual && (actual.codec!==stream.codec_name || compareResolution(actual,stream)!==0))return {...invalid};
      actual={width:stream.width,height:stream.height,codec:stream.codec_name,
        ...(video?{duration,...streamProperties(stream,data.streams)}:{hasAudio:false})};
    }
    await run('ffmpeg',['-nostdin','-v','error','-xerror','-abort_on','empty_output_stream','-err_detect','explode',
      ...input,'-map','0:v:0',...(video?['-map','0:a?']:[]),'-f','null','-']);
    const after=await fs.lstat(file);
    if(stat.ino!==after.ino || stat.size!==after.size || stat.mtimeMs!==after.mtimeMs)return {...unverified};
    return {...actual,valid:true,integrity:'verified',integrityVersion,bytes:stat.size,mtimeMs:stat.mtimeMs,
      matchesExpected:meetsResolution(actual,expected)};
  }catch(error){
    signal?.throwIfAborted();
    if(error.name==='AbortError')throw error;
    if(['EIO','ESTALE','ENODEV'].includes(error.code))throw error;
    return Number.isInteger(error.code) && !unavailable.test(error.stderr||'')?{...invalid}:{...unverified};
  }
}

module.exports={compareVideo,videoQuality,videoEvidence,sameVideoOffer,reusableVideo,betterVideoOffer,sameVideoStreams,
  toolVideoFormat,matchesTopFormat,matchesSize,videoEvidenceVersion,
  validateMediaFile,integrityVersion,compareResolution,meetsResolution,shouldAttemptUpgrade,isSafeReplacement};
