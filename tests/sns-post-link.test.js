const test=require('node:test');
const assert=require('node:assert/strict');
const {postLink,readLinkedPost}=require('../src/main/sns/postLink');
const {shortcodeId}=require('../src/main/sns/instagramWeb');
const signal=new AbortController().signal;
const base={platform:'X',account:'example',accountId:'11',date:'2026-01-01',text:'ok',media:[],id:'1999999999999999999'};

test('R060 explicit post backups keep their media outside the account update range',async()=>{
  const {normalize}=require('../src/main/sns/sources');
  const link=postLink(require('./sns-main-fixture').post.url);
  const accounts=[{...link.account,accountId:'11',since:'2026-12-01'}];
  const result=await readLinkedPost(link,signal,null,{accounts,enumerate:async account=>({
    posts:normalize(account,'posts',[[3,'fixture',{author:{name:'example',id:'11'},
      tweet_id:link.id,media_id:'v',date:'2026-01-01',content:'test',extension:'mp4'}]]),errors:[]})});
  assert.equal(result.post.media.length,1);
});

test('X keeps a matching large string ID plus rate-limit without login retries',async()=>{
  const link=postLink('https://x.com/example/status/'+base.id);
  const result=await readLinkedPost(link,signal,null,{enumerate:async()=>({posts:[base],errors:['rate-limit']}),
    getLogin:()=>assert.fail('no fallback')});
  assert.equal(result.post.id,base.id);
  assert.deepEqual(result.errors,['rate-limit']);
  assert.equal(result.coverage.state,'partial');
});

const jar=['sessionid','csrftoken'].map(key=>['.instagram.com','TRUE','/','TRUE','0',key,'synthetic'].join('\t')).join('\n');
const home='["DTSGInitialData",[],{"token":"sample"}] ["LSD",[],{"token":"test"}] {"IG_USER_EIMU":"11"}';
const link=postLink('https://www.instagram.com/p/BAAAAAAAAAA/');
const item={pk:'1152921504606846976',code:link.id,user:{pk:'11',username:'example'},taken_at:1795000000,
  media_type:1,image_versions2:{candidates:[{url:'https://scontent.cdninstagram.com/test.jpg',width:800,height:600}]}};
const account={platform:'IG',handle:'example',key:'IG:example',accountId:'11'};
async function viaLogin(node){
  const calls=[];
  const result=await readLinkedPost(link,signal,null,{jar,accounts:[account],fetcher:async(url,opts)=>{
    calls.push(url);
    if(url.endsWith('/embed/'))return new Response(null,{status:403});
    if(url.endsWith('/info/')){
      assert.equal(opts.headers.referer,link.url);
      return Response.json({items:[node]});
    }
    return new Response(home);
  }});
  assert.deepEqual(calls,[link.url+'embed/','https://www.instagram.com/','https://www.instagram.com/api/v1/media/'+item.pk+'/info/']);
  return result;
}
test('IG denied public embed recovers through a read-only signed media info request with a BigInt ID',async()=>{
  assert.equal(shortcodeId(link.id),item.pk);
  const result=await viaLogin(item);
  assert.equal(result.post.id,item.pk);
  assert.equal(result.post.account,'example');
  assert.equal(result.coverage.state,'verified');
  assert.deepEqual(result.errors,[]);
});
test('IG mismatched shortcode, numeric ID or known owner is rejected',async()=>{
  for(const patch of [{code:'Wrong'},{pk:'999'},{user:{pk:'12',username:'example'}},{user:{pk:'11',username:'bad/name'}}]){
    const result=await viaLogin({...item,...patch});
    assert.equal(result.post,null);
    assert.ok(result.errors.length);
  }
});
test('IG public 429 never opens the signed fallback',async()=>{
  const result=await readLinkedPost(link,signal,null,{getLogin:()=>assert.fail('must stop'),
    fetcher:async()=>new Response(null,{status:429})});
  assert.equal(result.post,null);
  assert.deepEqual(result.errors,['rate-limit']);
});
test('TikTok rejects other authors and media types, and keeps a partial album and extractor errors',async()=>{
  const url='https://www.tiktok.com/@example/photo/'+base.id;
  const photo={...base,platform:'TikTok',url,media:[{id:'1',type:'image'}],expected:2};
  const read=post=>readLinkedPost(postLink(url),signal,null,{creatorPosts:async()=>({posts:[post],errors:['rate-limit']})});
  assert.equal((await read({...photo,account:'other'})).post,null);
  assert.equal((await read({...photo,media:[{type:'video'}]})).post,null);
  const result=await read(photo);
  assert.equal(result.post.id,base.id);
  assert.deepEqual(result.errors,['rate-limit','post-incomplete']);
});

test('a complete public IG post never opens a session, and signed Reels verify type and referer',async()=>{
  const embed={shortcode:link.id,id:item.pk,owner:{id:'11',username:'example'},taken_at_timestamp:1795000000,
    display_url:'https://scontent.cdninstagram.com/post.jpg',dimensions:{width:1,height:1}};
  const publicResult=await readLinkedPost(link,signal,null,{getLogin:()=>assert.fail('no login needed'),
    fetcher:async()=>new Response(JSON.stringify(JSON.stringify({gql_data:{shortcode_media:embed}})))});
  assert.deepEqual(publicResult.errors,[]);
  assert.equal(publicResult.post.id,item.pk);
  const reel=postLink(link.url.replace('/p/','/reel/'));
  const signed=await readLinkedPost(reel,signal,null,{jar,accounts:[account],fetcher:async(url,options)=>{
    if(url.endsWith('/embed/'))return new Response(null,{status:401});
    if(url.endsWith('/info/')){
      assert.equal(options.headers.referer,reel.url);
      return Response.json({items:[{...item,media_type:2,video_versions:[
        {url:'https://scontent.cdninstagram.com/test.mp4',width:1080,height:1920}]}]});
    }
    return new Response(home);
  }});
  assert.equal(signed.post.kind,'reel');
  assert.equal(signed.post.media[0].type,'video');
  assert.deepEqual(signed.errors,[]);
});
