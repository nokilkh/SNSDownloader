const {sourceText,mergePost}=require('./contentMerge');
const {target,enumerate,mediaURL,toolIssue,decode}=require('./sources');
const {instagramWebStory,instagramWebLinkedPost,shortcodeId}=require('./instagramWeb');
const {listingCoverage}=require('./coverage');

function postLink(value) {
  const uri = new URL(value.trim());
  if (uri.protocol !== 'https:' || uri.username || uri.password || uri.port) throw new Error('invalid-post-link');
  const host = uri.hostname.replace(/^www\./,'');
  if (['x.com','twitter.com'].includes(host)) {
    const match = uri.pathname.match(/^\/(\w+)\/status\/(\d+)(?:\/(?:photo|video)\/\d+)?\/?$/i);
    if (match) {
      const account = target('X',match[1]);
      return {platform:'X',account,id:match[2],url:'https://x.com/'+account.handle+'/status/'+match[2]};
    }
  }
  if (host === 'instagram.com') {
    const match = uri.pathname.match(/^\/(p|reel)\/([\w-]{1,32})\/?$/);
    if (match) return {platform:'IG',id:match[2],url:'https://www.instagram.com/'+match[1]+'/'+match[2]+'/'};
    const story = uri.pathname.match(/^\/stories\/([^/]+)\/(\d+)\/?$/);
    if (story && story[1].toLowerCase() !== 'highlights') {
      const account = target('IG',story[1]);
      return {platform:'IG',account,id:story[2],kind:'story',url:'https://www.instagram.com/stories/'+account.handle+'/'+story[2]+'/'};
    }
  }
  if (host === 'tiktok.com') {
    const match = uri.pathname.match(/^\/@([\w.]+)\/(photo|video)\/(\d+)\/?$/);
    if (match) {
      const account = target('TikTok',match[1]);
      return {platform:'TikTok',account,id:match[3],url:'https://www.tiktok.com/@'+account.handle+'/'+match[2]+'/'+match[3]};
    }
  }
  throw new Error('invalid-post-link');
}

function instagramEmbedPost(html, shortcode, url = 'https://www.instagram.com/p/'+shortcode+'/') {
  let item;
  for (const [literal] of html.matchAll(/"(?:[^"\\]|\\.)*"/g)) {
    if (!literal.includes('shortcode_media') || !literal.includes('gql_data')) continue;
    try {
      const candidate = decode(JSON.parse(literal))?.gql_data?.shortcode_media;
      if (candidate?.shortcode === shortcode) {item=candidate;break;}
    } catch {}
  }
  const accountId = String(item?.owner?.id || '');
  const id = String(item?.id || '');
  if (!/^\d+$/.test(id) || !/^\d+$/.test(accountId) || typeof item.owner.username !== 'string') {
    throw new Error('unverified');
  }
  const {handle} = target('IG',item.owner.username);
  const entries = item.edge_sidecar_to_children?.edges ?? [{node:item}];
  if (!Array.isArray(entries) || !entries.length) throw new Error('unverified');
  const media = entries.flatMap((entry,order) => {
    const node = entry?.node;
    const mediaId = String(node?.id || '');
    if (!/^\d+$/.test(mediaId)) return [];
    if (node.is_video) {
      if (entries.length > 1 && !mediaURL(node.video_url)) return [];
      return [{id:mediaId,order:order+1,type:'video',ext:'mp4',altState:'na',
        urls:[node.video_url].filter(mediaURL),postUrl:url,videoUseTool:entries.length===1}];
    }
    const resources = Array.isArray(node.display_resources) ? node.display_resources : [];
    const variants = resources.filter(resource=>resource && mediaURL(resource.src))
      .sort((a,b)=>b.config_width*b.config_height-a.config_width*a.config_height);
    const urls = [...new Set([...variants.map(resource=>resource.src),node.display_url].filter(mediaURL))];
    if (!urls.length) return [];
    return [{id:mediaId,order:order+1,type:'image',ext:'jpg',altState:'na',urls,
      width:Number(node.dimensions?.width)||0,height:Number(node.dimensions?.height)||0}];
  });
  if (!media.length) throw new Error('unverified');
  const timestamp = Number(item.taken_at_timestamp);
  const date = new Date(timestamp*1000);
  return {platform:'IG',account:handle,accountId,id,date:timestamp>0 && Number.isFinite(+date)?date.toISOString():null,
    ...sourceText(item.edge_media_to_caption?.edges?.[0]?.node?.text,{sourceKind:'embed'}),
    sourceKind:'embed',contentVerified:false,kind:url.includes('/reel/')?'reel':'post',
    url,media,expected:Math.max(entries.length,Number(item.edge_sidecar_to_children?.count)||0),memberships:[]};
}

async function readEmbed(link,signal,fetch) {
  const response = await fetch(link.url+'embed/',{
    purpose:'post-embed',signal:AbortSignal.any([signal,AbortSignal.timeout(20000)]),redirect:'error'
  });
  if (!response.ok) {
    await response.body?.cancel();
    if(response.status>=500 || response.status===408)throw new Error('network');
    throw new Error('HTTP '+response.status);
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > 2*1024*1024) throw new Error('unverified');
    chunks.push(chunk);
  }
  return instagramEmbedPost(Buffer.concat(chunks).toString('utf8'),link.id,link.url);
}

function linkedCandidate(link,result,accounts) {
  const errors=new Set(result.errors||[]);
  const posts=result.post?[result.post]:result.posts||[];
  const post=posts.find(item=>{
    if(item.platform!==link.platform || !/^\d+$/.test(item.accountId) || !item.account)return false;
    const name=item.account.toLowerCase();
    const known=accounts.find(a=>a.platform===link.platform && (a.handle.toLowerCase()===name || a.accountId===item.accountId));
    if(known && known.handle.toLowerCase()!==name)return false;
    if((known?.accountId && known.accountId!==item.accountId) ||
       (link.account && (link.account.handle.toLowerCase()!==name ||
         (link.account.accountId && link.account.accountId!==item.accountId))))return false;
    if(link.platform==='IG' && link.kind!=='story'){
      if(item.id!==shortcodeId(link.id) || item.url!==link.url)return false;
      if(link.url.includes('/reel/') && !item.media.some(m=>m.type==='video'))return false;
    }else if(item.id!==link.id)return false;
    if(link.platform==='TikTok'){
      const photo=link.url.includes('/photo/');
      if(item.url?.includes('/photo/')!==photo || !item.media.every(m=>m.type===(photo?'image':'video')))return false;
    }
    return item.media.length || (link.platform==='X' && Boolean(item.text));
  });
  if(!post){
    if(!errors.size)errors.add(posts.length?'identity':'unverified');
  }else if(!post.date || post.contentMissing || post.expected>post.media.length ||
    (link.platform==='IG' && post.media.some(m=>!m.width || !m.height))){
    errors.add('post-incomplete');
  }
  if(post && result.coverage && ['partial','unverified'].includes(result.coverage.state) &&
    result.coverage.stop!=='target' && !errors.size)errors.add('post-incomplete');
  return {post:post||null,errors:[...errors]};
}

async function readLinkedPost(link,signal,cookieFile,options={}) {
  const {accounts=[],fetcher=require('./safeRequest').safeRequest,enumerate:read=enumerate}=options;
  const saved=accounts.find(a=>a.key===link.account?.key) || link.account;
  // A manual link selects its own post independently of account update dates.
  const account=saved && link.platform!=='IG'?{...saved,since:null,until:null}:saved;
  const login=()=>options.jar || options.getLogin?.();
  const stopped=['rate-limit','network','missing-tool','outdated-tool','storage'];
  let best=null,errors=[],secUid,sequence=0,truncated=false;
  async function attempt(fn) {
    signal.throwIfAborted();
    let result;
    try{result=await fn();}
    catch(error){
      signal.throwIfAborted();
      result={errors:[error instanceof TypeError?'network':toolIssue(error)]};
    }
    truncated ||= Boolean(result.stderrTruncated);
    if(result.secUid)secUid=result.secUid;
    const candidate=linkedCandidate(link,result,accounts);
    let post=candidate.post;
    if(post && !candidate.errors.length && post.sourceKind!=='embed'){
      post={...post,sourceKind:'detail',contentVerified:true};
    }
    if(post && best && (best.accountId!==post.accountId || best.id!==post.id)){
      errors.push('identity');
      return false;
    }
    if(post && !candidate.errors.length && (!best || (post.media.length>=(best.expected||best.media.length) &&
        best.media.every(m=>post.media.some(n=>n.id===m.id))))){
      best=mergePost(best,post,{observedSequence:++sequence});
      errors=errors.filter(issue=>!['access','forbidden','unverified','extractor','tiktok-empty-body',
        'photos-unverified','post-incomplete','profile-unverified'].includes(issue));
      return false;
    }
    if(post && best && !candidate.errors.length)errors.push('post-incomplete');
    if(post)best=mergePost(best,{...post,contentVerified:false},{observedSequence:++sequence});
    errors.push(...candidate.errors);
    return !errors.some(issue=>stopped.includes(issue));
  }
  if(link.platform==='IG'){
    if(link.kind==='story'){
      await attempt(()=>instagramWebStory(account,link.id,login(),signal,options));
    }else if(await attempt(async()=>({post:await readEmbed(link,signal,fetcher)}))){
      const jar=login();
      if(jar)await attempt(()=>instagramWebLinkedPost(link,jar,signal,options));
      else if(!best)errors.push('access');
    }
  }else{
    const tiktok=link.platform==='TikTok';
    const creator=options.creatorPosts || require('./tiktokWeb').creatorPosts;
    const web=options.webPosts || require('./tiktokWeb').webPosts;
    let more=!tiktok || await attempt(()=>creator(account,signal,{id:link.id}));
    if(more)more=await attempt(()=>read(account,'posts',link.url,cookieFile,signal));
    if(more && !cookieFile){
      const jar=login();
      if(tiktok)more=await attempt(()=>web(account,jar,signal,{id:link.id,validate:options.validate}));
      if(more && jar && options.withJar)await attempt(()=>options.withJar(jar,file=>read(account,'posts',link.url,file,signal)));
    }
  }
  if(truncated)errors.push('extractor');
  errors=[...new Set(errors)];
  return {post:best,errors,coverage:listingCoverage('post',{resolved:best?1:0,failed:best?0:1,
    stop:best?'end':'unverified',errors}),...(secUid?{secUid}:{})};
}

module.exports={postLink,instagramEmbedPost,readLinkedPost};
