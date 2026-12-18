const test = require('node:test');
const {png}=require('./sns-fixtures');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { decode, normalize, target, routes, parseVersion, versionAtLeast, ensureXGalleryDlVersion, resetGalleryDlVersionCache, toolIssue, buildEnumerateArgs, enumerate, tiktokPlaylist, command } = require('../src/main/sns/sources');
const { archive, scan, inside, verified, scanArchiveTarget, trashPostFolders } = require('../src/main/sns/archive');
const { postLink, instagramEmbedPost } = require('../src/main/sns/postLink');

test('IG gallery listings stop on older unpinned posts in UTC, excluding login probes',()=>{
  const a={platform:'IG',handle:'example',since:'2026-12-01'};
  for(const [scope,url] of routes(a)){
    const args=buildEnumerateArgs(a,url,null);
    if(['posts','reels'].includes(scope)){
      assert.ok(args.includes('--post-filter'));
      assert.match(args[args.indexOf('--post-filter')+1],/2026-11-30 16:00:00.*pinned or abort/);
    }else assert.ok(!args.includes('--post-filter'));
    assert.ok(!buildEnumerateArgs(a,url,null,true).includes('--post-filter'));
  }
});

test('backup links are restricted to canonical platform posts', () => {
  assert.equal(postLink('https://www.instagram.com/p/Df1-qHsmG5H/?img_index=1').url,
    'https://www.instagram.com/p/Df1-qHsmG5H/');
  assert.deepEqual(
    postLink('https://www.instagram.com/stories/momoko__3628/4039635806028350650/?utm_source=ig_story'),
    {
      platform:'IG',
      account:{platform:'IG',handle:'momoko__3628',key:'IG:momoko__3628'},
      id:'4039635806028350650',
      kind:'story',
      url:'https://www.instagram.com/stories/momoko__3628/4039635806028350650/'
    }
  );
  assert.equal(postLink('https://twitter.com/Boss/status/1828419307900149793/photo/1').id,'1828419307900149793');
  assert.throws(()=>postLink('https://instagram.com.example/p/Df1-qHsmG5H/'));
  assert.throws(()=>postLink('https://www.instagram.com/stories/momoko__3628/notanumber/'));
  assert.throws(()=>postLink('https://www.instagram.com/stories/highlights/18000000000000000/'));
  assert.throws(()=>postLink('https://x.com/Boss'));
});

test('Instagram embed restores all visible images in order without creating ALT or a date', () => {
  const small='https://scontent.cdninstagram.com/small.jpg';
  const original='https://scontent.cdninstagram.com/original.jpg';
  const options={display_url:small,dimensions:{width:3000,height:4000},display_resources:[
    {src:small,config_width:1080,config_height:1440},
    {src:original,config_width:3000,config_height:4000}]};
  const media={shortcode:'Example',id:'999',owner:{id:'123',username:'sample'},
    edge_sidecar_to_children:{edges:[{node:{...options,id:'200'}},{node:{...options,id:'100'}}]}};
  const nested=JSON.stringify(JSON.stringify({gql_data:{shortcode_media:media}}));
  const html='<script>ServerJS.handle(['+nested+']);</script>';
  const post=instagramEmbedPost(html,'Example');
  assert.equal(post.accountId,'123');
  assert.equal(post.date,null);
  assert.equal(post.expected,2);
  assert.deepEqual(post.media.map(item=>item.id),['200','100']);
  assert.equal(post.media[0].urls[0],original);
  assert.equal(post.media[0].altState,'na');
  assert.throws(()=>instagramEmbedPost(html,'Different'));
});

test('X keeps exact IDs, own replies and per-image ALT', () => {
  const rows = decode('[[2,{"tweet_id":1828419307900149793,"author":{"id":99,"name":"Boss"},"user":{"id":99},"reply_id":1,"content":"hello"}],[3,"https://pbs.twimg.com/media/sample?name=orig",{"tweet_id":1828419307900149793,"author":{"id":99,"name":"Boss"},"user":{"id":99},"num":1,"extension":"jpg","description":"line 1\\nline 2"}],[2,{"tweet_id":2,"author":{"id":9,"name":"other"},"user":{"id":99}}]]');
  const posts = normalize(target('X', 'https://x.com/Boss'), 'posts', rows);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].id, '1828419307900149793');
  assert.equal(posts[0].media[0].alt, 'line 1\nline 2');
  assert.equal(posts[0].kind, 'reply');
});

test('archive uses Hong Kong month, preserves versions, skips and repairs media', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sns-test-'));
  t.after(() => fs.rm(root,{ recursive:true, force:true }));
  const post = { platform:'X', account:'Boss', accountId:'99', id:'123', date:'2024-07-31T16:00:00Z', text:'before', media:[{id:'1',type:'image',ext:'jpg',alt:'original',altState:'present',url:'https://pbs.twimg.com/media/example'}] };
  let calls = 0;
  const transfer = async (media, file) => {
    calls++;
    await fs.writeFile(file,png());
    return {width:1,height:1,quality:'best',ext:'png'};
  };
  const options = {root,transfer,signal:new AbortController().signal};
  await archive(post,options);
  let [record] = await scan(root);
  assert.match(record.folder.split(path.sep).join("/"), /X\/Boss\/2024\/08\/2024-08-01_000000__123$/);
  await archive({...post,text:'after'},options);
  [record] = await scan(root);
  assert.equal(calls,1);
  assert.equal(record.text,'after');
  assert.equal(record.versions[0].text,'before');
  await fs.unlink(path.join(record.folder,record.media[0].file));
  await archive({...post,text:'after'},options);
  assert.equal(calls,2);
  assert.equal((await scan(root))[0].versions.length,1);
});

test('a saved X image without ALT is skipped without counting an access limitation', async t => {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'sns-alt-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const media={id:'1',type:'image',ext:'png',order:1,altState:'unknown'};
  const post={platform:'X',account:'Boss',accountId:'99',id:'123',kind:'post',
    date:'2024-07-31T16:00:00Z',text:'caption',media:[media],expected:1};
  let calls=0;
  const transfer=async (_item,file)=>{
    calls++;
    await fs.writeFile(file,png());
    return {ext:'png',width:1,height:1,quality:'best'};
  };
  const options={root,transfer,signal:new AbortController().signal};
  const first=await archive(post,options);
  const repeat=await archive(post,{...options,previous:first.record,retry:true});
  assert.equal(calls,1);
  assert.equal(repeat.counts.skipped,1);
  assert.equal(first.counts.limited,0);
  assert.equal(repeat.counts.limited,0);
  const index=path.join(first.record.folder,'index.md');
  assert.doesNotMatch(await fs.readFile(index,'utf8'),/ALT 未能確認/);
  const added=await archive({...post,media:[{...media,altState:'present',alt:'原始 ALT'}]},options);
  const kept=await archive(post,options);
  assert.equal(added.record.media[0].alt,'原始 ALT');
  assert.equal(kept.record.media[0].alt,'原始 ALT');
  assert.ok((await fs.readFile(index,'utf8')).includes('**ALT**\n\n```\n原始 ALT\n```'));
  assert.equal(kept.record.markdownVersion,2);
  assert.equal((await archive({...post,expected:2},options)).counts.limited,1);
});

test('TikTok photo posts preserve source order and exclude audio previews', () => {
  const meta={id:'7631562466413186324',author:{id:'12',uniqueId:'example'},desc:'album',post_type:'image'};
  const posts=normalize(target('TikTok','@example'),'posts',[
    [2,meta],
    [3,'https://p16.tiktokcdn.com/second',{...meta,type:'image',num:2,file_id:'second',extension:'jpg',date:'2026-04-23 12:00:00'}],
    [3,'https://p16.tiktokcdn.com/first',{...meta,type:'image',num:1,file_id:'first',extension:'jpg'}],
    [3,'https://p16.tiktokcdn.com/audio',{...meta,type:'audio',num:0,file_id:'audio',extension:'m4a'}]
  ]);
  assert.equal(posts[0].id,meta.id);
  assert.equal(posts[0].date,'2026-04-23T12:00:00.000Z');
  assert.deepEqual(posts[0].media.map(m=>m.id),['first','second']);
  assert.match(posts[0].url,/\/photo\//);
});

test('a confirmed TikTok album replaces an old failed video placeholder', async t => {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'sns-album-repair-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const signal=new AbortController().signal;
  const post={platform:'TikTok',account:'example',accountId:'12',id:'7631562466413186324',
    date:'2026-04-23T12:00:00Z',url:'https://www.tiktok.com/@example/video/7631562466413186324',
    text:'caption',media:[{id:'0',type:'video',order:0,altState:'na'}]};
  const old=await archive(post,{root,signal,transfer:async()=>{throw new Error('No video formats');}});
  const album={...post,url:post.url.replace('/video/','/photo/'),expected:2,media:[
    {id:'first',type:'image',order:1,altState:'na'},
    {id:'second',type:'image',order:2,altState:'na'}
  ]};
  const transfer=async (_media,file)=>{
    await fs.writeFile(file,png());
    return {ext:'png',width:1,height:1,quality:'best'};
  };
  const repaired=await archive(album,{root,signal,previous:old.record,transfer});
  assert.deepEqual(repaired.record.media.map(item=>item.id),['first','second']);
  assert.equal(repaired.record.folder,old.record.folder);
  const repeated=await archive(album,{root,signal,previous:repaired.record,transfer});
  assert.equal(repeated.counts.skipped,2);
});

test('IG story and highlight use the same stable story and media IDs', () => {
  const common={media_id:'123456',user:{pk:'12',username:'example'},num:1,extension:'jpg'};
  const row=(post_id,extra)=>[3,'https://scontent.cdninstagram.com/photo',{...common,post_id,...extra}];
  const account=target('IG','example');
  const [story]=normalize(account,'story',[row('12',{})]);
  const [highlight]=normalize(account,'highlight',[row('99',{highlight_title:'Saved'})]);
  assert.equal(story.id,highlight.id);
  assert.equal(story.media[0].id,highlight.media[0].id);
  assert.deepEqual(highlight.memberships,[{id:'99',title:'Saved'}]);
});

test('classifies gallery-dl structured errors without exposing upstream text', () => {
  assert.equal(toolIssue({error:'AuthRequired',message:'authenticated cookies needed'}),'access');
  assert.equal(toolIssue({error:'AbortExtraction',message:"'Could not authenticate you'"}),'access');
  assert.equal(toolIssue({error:'AuthorizationError',message:'authorization failed'}),'access');
  assert.equal(toolIssue({stderr:"[twitter][error] AbortExtraction: 'Could not authenticate you'"}),'access');
  assert.equal(toolIssue({stderr:'login required\nHTTP Error 429 Too Many Requests'}),'rate-limit');
  assert.equal(toolIssue({stderr:'HTTP/2 429'}),'rate-limit');
  assert.equal(toolIssue({stderr:'429 Client Error: Too Many Requests'}),'rate-limit');
  assert.equal(toolIssue({error:'RateLimitError',message:''}),'rate-limit');
  assert.equal(toolIssue({code:1,stderr:'',stdout:'[[-1,{"error":"HttpError","message":"429 Too Many Requests"}]]'}),'rate-limit');
  assert.equal(toolIssue({stderr:'item 1429519 failed'}),'extractor');
  assert.equal(toolIssue({code:'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',killed:true}),'extractor');
  assert.equal(toolIssue({code:'outdated-tool'}),'outdated-tool');
  assert.equal(toolIssue({name:'TimeoutError',stderr:''}),'network');
  assert.equal(toolIssue({name:'TimeoutError',stderr:'HTTP Error 429 Too Many Requests'}),'rate-limit');
  assert.equal(toolIssue({error:'HttpError',message:"'403 Forbidden' for profile"}),'forbidden');
  assert.equal(toolIssue({error:'NotFoundError',message:'Requested user could not be found'}),'profile-unverified');
});

test('gallery-dl version check enforces >= 1.32.22 for X routes', async () => {
  assert.deepEqual(parseVersion('1.32.22\n'),[1,32,22]);
  assert.deepEqual(parseVersion('v1.32.22-dev'),[1,32,22]);
  assert.equal(parseVersion('[]'),null);
  assert.equal(versionAtLeast('1.32.22','1.32.22'),true);
  assert.equal(versionAtLeast('1.33.0','1.32.22'),true);
  assert.equal(versionAtLeast('1.32.21','1.32.22'),false);
  assert.equal(versionAtLeast('', '1.32.22'),false);

  const ok = await ensureXGalleryDlVersion(undefined, async (name, args) => {
    assert.equal(name,'gallery-dl');
    assert.deepEqual(args,['--config-ignore','--version']);
    return { stdout: '1.32.22\n', stderr: '' };
  });
  assert.equal(ok,'1.32.22');

  await assert.rejects(
    () => ensureXGalleryDlVersion(undefined, async () => ({ stdout: '1.32.21\n', stderr: '' })),
    err => err.code === 'outdated-tool' && err.version === '1.32.21'
  );
  await assert.rejects(
    () => ensureXGalleryDlVersion(undefined, async () => {
      throw Object.assign(new Error('not found'), { code: 'ENOENT' });
    }),
    err => toolIssue(err) === 'missing-tool'
  );
});

test('gallery-dl version cache caches valid builds and invalidates on in-place executable replacement', async t => {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'sns-gdl-cache-'));
  t.after(async()=>{resetGalleryDlVersionCache();await fs.rm(dir,{recursive:true,force:true});});
  const file=path.join(dir,'version');
  const writeTool=version=>fs.writeFile(file,version);
  let count=0;
  const runner=async name=>{count++;return {stdout:await fs.readFile(name,'utf8')};};
  runner.resolve=()=>({path:file,stamp:'unchanged'});
  const calls=()=>count;
  const check=()=>ensureXGalleryDlVersion(undefined,runner);
  resetGalleryDlVersionCache();
  await writeTool('1.32.21');
  await assert.rejects(() => check(), err => err.code === 'outdated-tool');
  assert.equal(await calls(), 1);

  // Upgrading in place must immediately re-check and pass, then cache the passing executable.
  await writeTool('1.32.22', ' # upgraded');
  assert.equal(await check(), '1.32.22');
  assert.equal(await calls(), 2);
  assert.equal(await check(), '1.32.22');
  assert.equal(await calls(), 2, 'Cached valid executable should not respawn --version');

  // Downgrading in place at the same PATH must invalidate the cache.
  await writeTool('1.32.21', ' # downgraded-in-place');
  await assert.rejects(() => check(), err => err.code === 'outdated-tool');
  assert.equal(await calls(), 3);

  await writeTool('1.32.22');
  assert.equal(await check(),'1.32.22');
});

test('enumerate preserves normalized posts and structured errors on non-zero exit', async () => {
  const rows=[[2,{tweet_id:'501',author:{name:'Example',id:'77'},user:{id:'77'},content:'Saved before 429',
    date:'2026-11-01 00:00:00'}],[-1,{error:'AbortExtraction',message:'Rate limit exceeded'}]];
  const runner=(_name,args,signal,timeout,env,stream)=>args.includes('--version')?{stdout:'1.32.22'}:
    require('../src/main/sns/sources').runFileStream(process.execPath,
      ['-e','process.stdout.write(process.argv[1]);process.exitCode=1',JSON.stringify(rows)],{signal,timeout,...stream});
  const result=await enumerate({platform:'X',handle:'Example'},'posts','https://x.com/Example/tweets',null,undefined,false,runner);
  assert.equal(result.posts.length,1);
  assert.equal(result.posts[0].id,'501');
  assert.deepEqual(result.errors,['rate-limit']);
});

test('X routes target /tweets for gallery-dl 1.32.22 and probe args abort on rate limits', () => {
  const hasPair = (args, flag, value) => args.some((item, idx) => item === flag && args[idx + 1] === value);
  assert.deepEqual(routes({platform:'X',handle:'Example'}),[['posts','https://x.com/Example/tweets']]);
  assert.deepEqual(routes({platform:'TikTok',handle:'example'}),[['posts','https://www.tiktok.com/@example/posts']]);

  const xProbeArgs = buildEnumerateArgs({platform:'X',handle:'Example',until:'2026-01-01'},'https://x.com/Example/tweets',path.join(os.tmpdir(),'cookies.txt'),true);
  for (const [flag, value] of [
    ['-o','extractor.twitter.ratelimit=abort'],
    ['--cookies',path.join(os.tmpdir(),'cookies.txt')],
    ['--post-range','1-3'],
    ['-o','extractor.twitter.retries-api=0'],
    ['-o','extractor.twitter.showreplies=false'],
    ['-o','extractor.twitter.showmore=false'],
    ['-o','extractor.twitter.limit=10']
  ]) {
    assert.ok(hasPair(xProbeArgs, flag, value),`Missing X probe pair: ${flag} ${value}`);
  }

  const xRangeTimelineArgs = buildEnumerateArgs({platform:'X',handle:'Example',until:'2026-01-01'},'https://x.com/Example/tweets',null,false);
  assert.equal(hasPair(xRangeTimelineArgs,'-o','extractor.twitter.ratelimit=abort'),true);
  assert.equal(hasPair(xRangeTimelineArgs,'-o','extractor.twitter.retries-api=0'),false);

  const xFullTimelineArgs = buildEnumerateArgs({platform:'X',handle:'Example'},'https://x.com/Example/tweets',null,false);
  assert.equal(hasPair(xFullTimelineArgs,'-o','extractor.twitter.ratelimit=abort'),true);
  assert.equal(hasPair(xFullTimelineArgs,'-o','extractor.twitter.retries-api=0'),false);

  const igProbeArgs = buildEnumerateArgs({platform:'IG',handle:'example'},'https://www.instagram.com/example/posts/',null,true);
  assert.equal(hasPair(igProbeArgs,'-o','extractor.twitter.ratelimit=abort'),false);
  assert.equal(hasPair(igProbeArgs,'-o','extractor.twitter.retries-api=0'),false);
});

test('TikTok playlist accepts owned videos with stable IDs and records incomplete coverage', () => {
  const account=target('TikTok','@Example');
  const video={id:'7709134472410631445',uploader_id:'7312057023712396295',
    uploader:'example',timestamp:1794922745,duration:15,description:'caption',
    url:'https://www.tiktok.com/@example/video/7709134472410631445'};
  const data=[video,video,{...video,id:'99',uploader:'other'},
    {...video,id:'777',url:'https://www.tiktok.com/@example/photo/777'},
    {...video,id:'888',duration:0,url:'https://www.tiktok.com/@example/video/888'}];
  const result=tiktokPlaylist(account,data.map(item=>JSON.stringify(item)).join('\n'));
  assert.equal(result.posts.length,1);
  assert.deepEqual(result.errors,['photos-unverified']);
  const [post]=result.posts;
  assert.equal(post.accountId,video.uploader_id);
  assert.equal(post.text,'caption');
  assert.equal(post.date,'2026-11-17T13:39:05.000Z');
  assert.equal(post.media[0].id,'0');
  assert.equal(post.media[0].postUrl.toLowerCase(),video.url);
  assert.equal(tiktokPlaylist({...account,since:'2026-11-18'},JSON.stringify(video)).posts.length,0);
  assert.equal(tiktokPlaylist({...account,until:'2026-11-16'},JSON.stringify(video)).posts.length,0);
  const unknown=tiktokPlaylist({...account,since:'2026-11-01'},JSON.stringify({...video,timestamp:null}));
  assert.equal(unknown.unknownDate,1);
  assert.ok(unknown.errors.includes('unknown-date'));
});

test('R061 X keeps exact format sizes separate from estimates',()=>{
  const url='https://video.twimg.com/sample.mp4';
  const [p]=normalize(target('X','example'),'posts',[[3,url,{
    author:{id:'17',name:'example'},tweet_id:'7',media_id:'9',extension:'mp4',
    variants:[{url,width:64,height:36,filesize:1500},{url,width:32,height:18,filesize_approx:750}]
  }]]);
  assert.deepEqual(p.media[0].variants.map(v=>v.filesize),[1500,undefined]);
});

test('R060 gallery retains X boundary witnesses but never parses out-of-range X or TikTok media',async()=>{
  for(const platform of ['X','TikTok']){
    const account={...target(platform,'example'),since:'2026-12-01'};
    const author={id:'17',name:'example',uniqueId:'example'};
    const rows=['2026-11-30 15:59:59','2026-11-30 16:00:00'].map((date,i)=>{
      const id=String(i+1);
      return [3,'fixture',{id,tweet_id:id,author,date,pinned:!i,extension:'mp4',
        get variants(){if(!i)throw Error('outside-media-read');return [];} }];
    });
    const runner=async(_,args,_signal,_timeout,_env,stream)=>{
      if(args.includes('--version'))return {stdout:'1.32.22'};
      rows.forEach(stream.onRecord);
      return {stderr:''};
    };
    const result=await enumerate(account,'posts',routes(account)[0][1],null,undefined,false,runner);
    assert.deepEqual(result.errors,[]);
    assert.equal(result.posts.at(-1).id,'2');
    if(platform==='X')assert.equal(result.posts[0].pinned,true);
    else assert.equal(result.posts.length,1);
  }
});

test('R060 out-of-range X rows with a known author and date do not count as unreadable items',async()=>{
  const account={...target('X','example'),accountId:'17',since:'2026-12-01'};
  const runner=async(_,args,_signal,_timeout,_env,stream)=>{
    if(args.includes('--version'))return {stdout:'1.32.22'};
    const author={id:'17',name:'example'};
    stream.onRecord([2,{author,date:'2026-11-30 15:59:59'}]);
    stream.onRecord([2,{author,tweet_id:'9',date:'2026-11-30 16:00:00',content:'ok'}]);
    return {stderr:''};
  };
  const result=await enumerate(account,'posts',routes(account)[0][1],null,undefined,false,runner);
  assert.equal(result.coverage.failed,0);
  assert.deepEqual(result.errors,[]);
});

test('inside() handles root directories and rejects prefix-escape paths', () => {
  const root=path.parse(os.tmpdir()).root,archive=path.join(os.tmpdir(),'archive');
  assert.equal(inside(root,path.join(root,'archive','file.jpg')),true);
  assert.equal(inside(archive,path.join(archive,'file.jpg')),true);
  assert.equal(inside(archive,archive),false);
  assert.equal(inside(archive,path.join(archive+'-other','file.jpg')),false);
  assert.equal(inside(archive,path.join(os.tmpdir(),'other','file.jpg')),false);
});

test('archive records mtimeMs for fast skips while retry mode verifies full SHA-256', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sns-fast-verify-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const post = { platform: 'X', account: 'Boss', accountId: '99', id: '555', date: '2024-08-01T00:00:00Z', text: 'ok',
    media: [{ id: '1', type: 'image', ext: 'jpg', order: 1, altState: 'na' }] };
  let calls = 0;
  const transfer = async (_m, file) => {
    calls++;
    await fs.writeFile(file,png());
    return { width: 1, height: 1, quality: 'best', ext: 'png' };
  };
  const first = await archive(post, { root, transfer, signal: new AbortController().signal });
  assert.equal(typeof first.record.media[0].mtimeMs, 'number');
  const filePath = path.join(first.record.folder, first.record.media[0].file);
  // Corrupt content in-place with identical length and restored mtime to verify retry still catches SHA mismatch.
  const originalStat = await fs.stat(filePath);
  await fs.writeFile(filePath, Buffer.alloc(png().length));
  await fs.utimes(filePath, originalStat.atime, originalStat.mtime);
  assert.equal(await verified(first.record.folder, first.record.media[0], { fast: true }), true);
  assert.equal(await verified(first.record.folder, first.record.media[0]), false);
  const repaired = await archive(post, { root, transfer, signal: new AbortController().signal, previous: first.record, retry: true });
  assert.equal(calls, 2);
  assert.deepEqual(await fs.readFile(filePath),Buffer.alloc(png().length),'preserve colliding bytes');
  assert.deepEqual(await fs.readFile(path.join(repaired.record.folder,repaired.record.media[0].file)),png());
  assert.equal(await verified(repaired.record.folder, repaired.record.media[0]), true);
});

test('command() terminates spawned process tree cleanly on abort and timeout with explicit killReason', async () => {
  const controller = new AbortController();
  const abortPromise = command(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], controller.signal, 30000);
  setTimeout(() => controller.abort(), 50);
  await assert.rejects(abortPromise, err => err.name === 'AbortError' && err.killReason === 'abort' && err.killed === true);

  const timeoutPromise = command(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], undefined, 80);
  await assert.rejects(timeoutPromise, err => err.name === 'TimeoutError' && err.code === 'ETIMEDOUT' && err.killReason === 'timeout' && err.killed === true);

  await assert.rejects(
    command('definitely-nonexistent-sns-tool-xyz', []),
    err => err.code === 'ENOENT' && err.toolError === true && toolIssue(err) === 'missing-tool'
  );
});

async function trashSnapshot(root,record,exportId){
  const view=await scanArchiveTarget(await fs.realpath(root),record.folder,1);
  return {...view.snapshot,exportId};
}

test('trashPostFolders trashes verified post folders and prunes only empty month/year parents', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sns-trash-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const transfer = async (_media, file) => {
    await fs.writeFile(file,png());
    return { width: 1, height: 1, quality: 'best', ext: 'png' };
  };
  const signal = new AbortController().signal;
  const first = await archive({
    platform: 'X', account: 'Boss', accountId: '99', id: '101',
    date: '2024-08-01T00:00:00Z', text: 'first',
    media: [{ id: '1', type: 'image', ext: 'jpg', order: 1, altState: 'na' }]
  }, { root, transfer, signal });
  const second = await archive({
    platform: 'X', account: 'Boss', accountId: '99', id: '102',
    date: '2024-08-02T00:00:00Z', text: 'second',
    media: []
  }, { root, transfer, signal });
  const soloMonth = await archive({
    platform: 'IG', account: 'Momoko', accountId: '124', id: '201', kind: 'story',
    date: '2025-01-10T10:00:00Z', text: 'solo',
    media: []
  }, { root, transfer, signal });

  const trashed = [];
  const trashItem = async folder => {
    trashed.push(folder);
    await fs.rm(folder, { recursive: true, force: false });
  };

  const result = await trashPostFolders(root, [
    await trashSnapshot(root,first.record,'p1'),
    await trashSnapshot(root,soloMonth.record,'p3')
  ], { trashItem,expectedRootGen:1 });

  assert.deepEqual(result, { deleted: ['p1', 'p3'], missing: [], failed: [] });
  assert.deepEqual(trashed, [first.record.folder, soloMonth.record.folder]);
  // Shared month/year stays because second post still exists.
  const remaining = await scan(root);
  assert.deepEqual(remaining.map(item => item.id), ['102']);
  // Empty month & year directories for soloMonth were cleaned, account folder preserved.
  const igAccountDir = path.join(await fs.realpath(root), 'IG', 'Momoko');
  assert.deepEqual(await fs.readdir(igAccountDir), []);
  // Second post still intact.
  assert.equal(second.record.id, '102');
});

test('trashPostFolders rejects unsafe paths, non-post directories, symlinks and keeps failed items intact', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sns-trash-guard-'));
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'sns-trash-outside-'));
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  });
  const signal = new AbortController().signal;
  const okPost = await archive({
    platform: 'X', account: 'Boss', accountId: '99', id: '301',
    date: '2024-08-01T00:00:00Z', text: 'ok', media: []
  }, { root, transfer: async () => { throw new Error('unused'); }, signal });
  const failPost = await archive({
    platform: 'X', account: 'Boss', accountId: '99', id: '302',
    date: '2024-08-02T00:00:00Z', text: 'fail', media: []
  }, { root, transfer: async () => { throw new Error('unused'); }, signal });

  const realRoot = await fs.realpath(root);
  const monthDir = path.dirname(okPost.record.folder);
  const invalidPostDir = path.join(monthDir, '2024-08-03_000000__303');
  await fs.mkdir(invalidPostDir, { recursive: true });
  const symlinkDir = path.join(monthDir, '2024-08-04_000000__304');
  await require('./sns-fixtures').fixtureLink(t,outside, symlinkDir);
  const missingDir = path.join(monthDir, '2024-08-05_000000__305');

  const trashed = [];
  const result = await trashPostFolders(root, [
    { id: 'outside', folder: outside },
    { id: 'month', folder: monthDir },
    { id: 'no-meta', folder: invalidPostDir },
    { id: 'symlink', folder: symlinkDir },
    {...await trashSnapshot(root,okPost.record,'missing'),folder:missingDir,postId:'305'},
    await trashSnapshot(root,failPost.record,'fail'),
    await trashSnapshot(root,okPost.record,'ok')
  ], {
    expectedRootGen:1,trashItem: async folder => {
      if (folder === failPost.record.folder) throw new Error('trash unavailable');
      trashed.push(folder);
      await fs.rm(folder, { recursive: true, force: false });
    }
  });

  assert.deepEqual(result.deleted, ['ok']);
  assert.deepEqual(result.missing, ['missing']);
  assert.deepEqual(result.failed.map(item => item.id), ['outside', 'month', 'no-meta', 'symlink', 'fail']);
  assert.deepEqual(trashed, [okPost.record.folder]);
  // Failed item must NOT be deleted as a fallback.
  assert.equal((await scan(root)).map(item => item.id).join(','), '302');
});

test('old schema 1 archives keep known text and media while repairing missing Markdown on manual backup',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'sns-schema-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const signal=new AbortController().signal;
  let calls=0;
  const transfer=async(media,file)=>{
    calls++;
    await fs.writeFile(file,png());
    return {quality:'best',width:1,height:1,ext:'png',urls:['https://invalid.example/transient']};
  };
  const post={platform:'X',account:'example',id:'123',accountId:'11',date:'2026-06-01',text:'known',
    media:[{type:'image',id:'1',altState:'unknown'}]};
  const {record}=await archive(post,{root,signal,transfer});
  const meta=path.join(record.folder,'metadata.json'),md=path.join(record.folder,'index.md');
  const legacy=JSON.parse(await fs.readFile(meta));
  for(const key of ['expected','textState','markdownSha256','markdownVersion'])delete legacy[key];
  for(const key of ['mtimeMs','integrity','integrityVersion','sourceWidth','sourceHeight'])delete legacy.media[0][key];
  const old=JSON.stringify(legacy);
  assert.doesNotMatch(old,/transient/);
  await fs.writeFile(meta,old);
  await fs.unlink(md);
  const [previous]=await scan(root);
  assert.equal(previous.textState,'present');
  assert.equal(previous.expected,1);
  assert.equal(await fs.readFile(meta,'utf8'),old);
  const result=await archive({...post,text:''},{root,signal,previous,transfer});
  assert.equal(result.record.schema,1);
  assert.equal(result.counts.versions,0);
  assert.equal(result.counts.skipped,1);
  assert.equal(result.record.media[0].quality,'best');
  assert.equal(calls,1);
  assert.match(await fs.readFile(md,'utf8'),/known/);
});

test('absent old media is still checked, counts errors once and keeps missing album slots separate',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'sns-omitted-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const post={platform:'X',account:'example',accountId:'11',id:'456',date:'2026-01-02',kind:'post',
    text:'caption',expected:3,media:['1','2'].map(id=>({id,type:'image',altState:'unknown'}))};
  const options={root,transfer:async(item,file)=>{
    if(item.id==='2')throw Object.assign(Error(),{code:'network'});
    await fs.writeFile(file,png());
    return {ext:'png',quality:'best'};
  }};
  const first=await archive(post,options);
  const partial=await archive({...post,expected:1,media:[post.media[0]]},{...options,previous:first.record});
  assert.equal(partial.record.expected,3);
  assert.equal(partial.record.missing,1);
  assert.equal(partial.counts.failed,1);
  assert.equal(partial.counts.limited,1);
  assert.deepEqual(partial.pending.mediaIds,['2']);
  const file=path.join(partial.record.folder,partial.record.media[0].file);
  await fs.writeFile(file,Buffer.alloc(png().length));
  const omitted={...post,media:[]};
  const corrupted=await archive(omitted,{...options,retry:true});
  assert.equal(corrupted.record.media[0].integrity,'invalid');
  assert.notEqual(corrupted.record.media[0].quality,'best');
  assert.equal(corrupted.counts.failed,2);
  await fs.unlink(file);
  const missing=await archive(omitted,options);
  assert.equal(missing.counts.failed,2);
  assert.equal(missing.counts.limited,1);
  assert.deepEqual(missing.pending.mediaIds,['1','2']);
});

test('X retains string IDs and pinned metadata from the extractor',()=>{
  const tweet_id='12345678901234567890',reply_id='12345678901234567891';
  const author={name:'Example',id:'10',pinned_tweet_ids_str:[tweet_id]};
  const [result]=normalize(target('X','Example'),'posts',[[2,{author,tweet_id,reply_id,content:'text'}]]);
  assert.equal(result.pinned,true);
  assert.equal(result.parent,reply_id);
  assert.equal(result.id,tweet_id);
});
