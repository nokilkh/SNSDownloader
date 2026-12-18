const fs=require('node:fs/promises');
const {inspectEnvelope,streamProperties}=require('./mediaProbe');
const {command}=require('./sources');

// Phase 1 also stamped version 1 after a header-only probe.
const integrityVersion=2;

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
function videoQuality(actual,expected,confirmed){
  if(expected.expectedAudio!=='none' && !actual.hasAudio)return 'audio-unverified';
  if(!confirmed || !meetsResolution(actual,expected) ||
    (expected.fps>0 && !(actual.fps>=expected.fps)) ||
    (expected.bitrate>0 && !(actual.bitrate>=expected.bitrate)) ||
    (expected.duration>0 && !(actual.duration>=expected.duration-Math.min(0.25,1/(actual.fps||30)))))return 'video-quality-unverified';
  return null;
}
function shouldAttemptUpgrade(prior,incoming) {
  if(!prior)return true;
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

module.exports={compareVideo,videoQuality,validateMediaFile,integrityVersion,compareResolution,meetsResolution,shouldAttemptUpgrade,isSafeReplacement};
