const test=require('node:test');
const assert=require('node:assert/strict');
const {instagramWebPosts,instagramWebScope,instagramWebStory}=require('../src/main/sns/instagramWeb');

const account={platform:'IG',handle:'example'};
const jar='# Netscape HTTP Cookie File\n'+
  '#HttpOnly_.instagram.com\tTRUE\t/\tTRUE\t0\tsessionid\tfixture-session\n'+
  '.instagram.com\tTRUE\t/\tTRUE\t0\tcsrftoken\tfixture-csrf\n'+
  '.example.com\tTRUE\t/\tTRUE\t0\tsessionid\tforeign-value\n';
const home='["DTSGInitialData",[],{"token":"fixture-page"}] ["LSD",[],{"token":"fixture-lsd"}] {"IG_USER_EIMU":"123"}';
const node={pk:'999999999999999919',code:'Sample',user:{pk:'123',username:'example'},
  caption:{text:'caption'},taken_at:1795000000,
  carousel_media:[{pk:'33',media_type:1,image_versions2:{candidates:[
    {url:'https://scontent.cdninstagram.com/thumb.jpg',width:10,height:10},
    {url:'https://scontent.cdninstagram.com/orig.jpg',width:3000,height:4000}
  ]}}]};
const page=(nodes,next)=>({data:{xdt_api__v1__feed__user_timeline_graphql_connection:{
  edges:nodes.map(node=>({node})),page_info:{has_next_page:Boolean(next),end_cursor:next}
}}});
const signal=new AbortController().signal;

test('reads two username pages with scoped cookies and stable media metadata',async()=>{
  const calls=[];
  const fetcher=async (url,options)=>{
    calls.push([url,options]);
    if(calls.length===1)return new Response(home);
    if(calls.length===2)return Response.json(page([node],'cursor-one'));
    return Response.json(page([{...node,pk:'999999999999999920'}],null));
  };
  const result=await instagramWebPosts(account,jar,signal,{fetcher,interval:0});
  assert.deepEqual(result.errors,[]);
  assert.equal(result.posts.length,2);
  assert.equal(result.posts[0].id,node.pk);
  assert.equal(result.posts[0].media[0].urls[0],'https://scontent.cdninstagram.com/orig.jpg');
  assert.equal(result.posts[0].media[0].altState,'na');
  assert.equal(calls[1][0],'https://www.instagram.com/api/graphql');
  assert.equal(JSON.parse(calls[2][1].body.get('variables')).after,'cursor-one');
  assert.equal(calls[1][1].headers['x-csrftoken'],'fixture-csrf');
  assert.doesNotMatch(calls[1][1].headers.cookie,/foreign-value/);
  assert.equal(calls[1][1].redirect,'manual');
});

test('returns a partial result for repeated cursors and stops on a login rejection',async()=>{
  let calls=0;
  const partial=await instagramWebPosts(account,jar,signal,{interval:0,fetcher:async()=>(
    ++calls===1?new Response(home):Response.json(page([node],'same'))
  )});
  assert.equal(partial.posts.length,1);
  assert.deepEqual(partial.errors,['ig-web-unverified']);
  const denied=await instagramWebPosts(account,jar,signal,{fetcher:async()=>new Response('',{status:403})});
  assert.deepEqual(denied.posts,[]);
  assert.deepEqual(denied.errors,['forbidden']);
  assert.equal(denied.coverage.state,'unverified');
});

test('uses a rotated Instagram CSRF cookie and reports the exact failing stage',async()=>{
  const htmlCookies=new Headers();
  htmlCookies.append('Set-Cookie','csrftoken=rotated-fixture; Domain=.instagram.com; Path=/; Secure');
  htmlCookies.append('Set-Cookie','sessionid=foreign-fixture; Domain=.example.com; Path=/; Secure');
  let calls=0;
  const result=await instagramWebPosts(account,jar,signal,{fetcher:async (_url,{headers})=>{
    if(++calls===1)return new Response(home,{headers:htmlCookies});
    assert.equal(headers['x-csrftoken'],'rotated-fixture');
    assert.match(headers.cookie,/sessionid=fixture-session/);
    assert.doesNotMatch(headers.cookie,/foreign-fixture/);
    return new Response('<html>fixture unexpected response</html>');
  }});
  assert.equal(calls,2);
  assert.deepEqual(result.posts,[]);
  assert.deepEqual(result.errors,['ig-web-query']);
  assert.equal(result.coverage.state,'unverified');
  const bootstrap=await instagramWebPosts(account,jar,signal,{fetcher:async()=>new Response('<html>fixture missing data</html>')});
  assert.deepEqual(bootstrap.posts,[]);
  assert.deepEqual(bootstrap.errors,['ig-web-bootstrap']);
  assert.equal(bootstrap.coverage.state,'unverified');
});

test('full IG backup follows 109 pages while a login probe reads one',async()=>{
  for(const probe of [false,true]){
    let pages=0,summary;
    const result=await instagramWebPosts(account,jar,signal,{interval:0,probe,onScan:value=>{summary=value;},
      fetcher:async(url,options)=>{
        if(url.endsWith('/'))return new Response(home);
        assert.equal(JSON.parse(options.body.get('variables')).after,pages?String(pages):undefined);
        pages++;
        assert.ok(pages<=109);
        const nodes=Array.from({length:pages===109?6:12},(_,i)=>({...node,pk:String(10000+12*pages+i)}));
        return Response.json(page(nodes,pages<109?String(pages):null));
      }});
    assert.equal(result.posts.length,probe?12:1302);
    assert.deepEqual(result.errors,[]);
    assert.deepEqual(summary,{pages:probe?1:109,posts:result.posts.length,stop:probe?'probe':'end'});
  }
});

test('reuses one Instagram session for reels, stories and highlights via GraphQL and media info',async()=>{
  const sessionBox={};
  const owned={...account,accountId:'123'};
  let homes=0, infoCalls=0;
  const fetcher=async(url,options)=>{
    const address=String(url);
    if(address==='https://www.instagram.com/'){homes++;return new Response(home);}
    if(address.includes('/api/graphql')){
      const docId=options.body.get('doc_id');
      const variables=JSON.parse(options.body.get('variables'));
      if(variables.data?.target_user_id){
        assert.equal(variables.data.target_user_id,'123');
        assert.equal(docId,'28170354102656082');
        return Response.json({data:{fetch__XDTUserDict:{clips_connection:{edges:[
          {node:{media:{pk:'999999999999999919',id:'999999999999999919_123',code:'Sample',media_type:2,
            user:{pk:'123',id:'123'},image_versions2:{candidates:[{url:'https://scontent.cdninstagram.com/thumb.jpg',width:10,height:10}]}}}},
          {node:{media:{pk:'888',id:'888_123',code:'ReelOnly',media_type:2,
            user:{pk:'123',id:'123'},image_versions2:{candidates:[{url:'https://scontent.cdninstagram.com/thumb.jpg',width:10,height:10}]}}}},
          {node:{media:{pk:'999',id:'999_456',code:'CollabReel',media_type:2,
            user:{pk:'456',id:'456'},image_versions2:{candidates:[{url:'https://scontent.cdninstagram.com/thumb.jpg',width:10,height:10}]}}}}
        ],page_info:{has_next_page:false}}}}});
      }
      if(variables.user_id==='123'){
        assert.equal(docId,'26970053832668570');
        return Response.json({data:{highlights:{edges:[{node:{id:'highlight:99',title:'Saved'}}],page_info:{has_next_page:false}}}});
      }
      if(Array.isArray(variables.reel_ids)){
        assert.equal(docId,'30276333305287704');
        assert.equal(variables.__relay_internal__pv__PolarisCommunityNoteStoriesLabelEnabledrelayprovider,true);
        if(variables.reel_ids[0]==='123'){
          return Response.json({data:{xdt_api__v1__feed__reels_media__connection:{edges:[],page_info:{has_next_page:false}}}});
        }
        assert.deepEqual(variables.reel_ids,['highlight:99']);
        return Response.json({data:{xdt_api__v1__feed__reels_media__connection:{edges:[{node:{
          id:'highlight:99',user:node.user,
          items:[{pk:'77',media_type:2,taken_at:1795000000,
            video_versions:[
              {url:'https://scontent.cdninstagram.com/hl-small.mp4',width:10,height:10},
              {url:'https://scontent.cdninstagram.com/hl-best.mp4',width:1080,height:1920}
            ]}]
        }}],page_info:{has_next_page:false}}}});
      }
      return Response.json(page([node],null));
    }
    if(address==='https://www.instagram.com/api/v1/media/888/info/'){
      infoCalls++;
      assert.equal(options.headers['x-requested-with'],'XMLHttpRequest');
      return Response.json({items:[{
        pk:'888',code:'ReelOnly',media_type:2,user:{pk:'123',username:'example'},taken_at:1795000000,
        caption:{text:'reel only'},video_versions:[
          {url:'https://scontent.cdninstagram.com/small.mp4',width:10,height:10},
          {url:'https://scontent.cdninstagram.com/best.mp4',width:1080,height:1920}
        ]
      }]});
    }
    throw new Error('unexpected '+address);
  };
  const posts=await instagramWebPosts(owned,jar,signal,{fetcher,interval:0,sessionBox});
  const knownPosts=new Map(posts.posts.map(post=>[post.id,post]));
  const reels=await instagramWebScope(owned,jar,signal,{scope:'reels',fetcher,interval:0,sessionBox,knownPosts});
  const stories=await instagramWebScope(owned,jar,signal,{scope:'story',fetcher,interval:0,sessionBox});
  const highlights=await instagramWebScope(owned,jar,signal,{scope:'highlight',fetcher,interval:0,sessionBox});
  assert.equal(homes,1);
  assert.equal(infoCalls,1);
  assert.equal(posts.posts.length,1);
  assert.deepEqual(reels.errors,[]);
  assert.equal(reels.posts.length,2);
  const hydrated=reels.posts.find(post=>post.id==='888');
  assert.equal(hydrated.kind,'reel');
  assert.equal(hydrated.text,'reel only');
  assert.equal(hydrated.date,'2026-11-18T11:06:40.000Z');
  assert.equal(hydrated.media[0].urls[0],'https://scontent.cdninstagram.com/best.mp4');
  assert.equal(hydrated.media[0].directBest,true);
  assert.equal(reels.posts.find(post=>post.id==='999999999999999919').kind,'reel');
  assert.deepEqual(stories.posts,[]);
  assert.deepEqual(stories.errors,[]);
  assert.equal(stories.coverage.state,'empty');
  assert.equal(highlights.errors.length,0);
  assert.equal(highlights.posts[0].url,'https://www.instagram.com/stories/example/77/');
  assert.equal(highlights.posts[0].media[0].urls[0],'https://scontent.cdninstagram.com/hl-best.mp4');
  assert.equal(highlights.posts[0].media[0].directBest,true);
  assert.deepEqual(highlights.posts[0].memberships,[{id:'99',title:'Saved'}]);
});

test('resolves rotated story GraphQL doc_id and relay providers from Instagram JS bundle',async()=>{
  const owned={...account,accountId:'123'};
  const homeWithBundle=home+' <link href="https://static.cdninstagram.com/rsrc.php/v4/fixture-bundle.js">';
  const seen=[];
  const fetcher=async(url,options)=>{
    const address=String(url);
    if(address==='https://www.instagram.com/')return new Response(homeWithBundle);
    if(address==='https://static.cdninstagram.com/rsrc.php/v4/fixture-bundle.js'){
      return new Response(
        '__d("PolarisStoriesV3ReelPageGalleryQuery_instagramRelayOperation",[],(function(a,b,c,d,e,f){e.exports="999888777"}));'+
        '__d("PolarisStoriesV3ReelPageGalleryQuery$Parameters",["PolarisDynamicStoryFlag.relayprovider"],(function(){}));'
      );
    }
    if(address.includes('/api/graphql')){
      seen.push({docId:options.body.get('doc_id'),variables:JSON.parse(options.body.get('variables'))});
      return Response.json({data:{xdt_api__v1__feed__reels_media__connection:{edges:[{node:{
        id:'123',user:{pk:'123',username:'example'},
        items:[{pk:'555',media_type:1,taken_at:1795000000,
          image_versions2:{candidates:[{url:'https://scontent.cdninstagram.com/story.jpg',width:1080,height:1920}]}}]
      }}],page_info:{has_next_page:false}}}});
    }
    throw new Error('unexpected '+address);
  };
  const result=await instagramWebScope(owned,jar,signal,{scope:'story',fetcher,interval:0,sessionBox:{}});
  assert.deepEqual(result.errors,[]);
  assert.equal(result.posts.length,1);
  assert.equal(result.posts[0].id,'555');
  assert.equal(seen[0].docId,'999888777');
  assert.equal(seen[0].variables.__relay_internal__pv__PolarisDynamicStoryFlagrelayprovider,true);
});

test('an empty extra Instagram list is success and a rejected list stays in that scope',async()=>{
  const owned={...account,accountId:'123'};
  const empty=await instagramWebScope(owned,jar,signal,{scope:'reels',interval:0,fetcher:async url=>String(url).endsWith('/')?
    new Response(home):Response.json({data:{fetch__XDTUserDict:{clips_connection:{edges:[],page_info:{has_next_page:false}}}}})});
  assert.deepEqual(empty.posts,[]);
  assert.deepEqual(empty.errors,[]);
  assert.equal(empty.coverage.state,'empty');
  const denied=await instagramWebScope(owned,jar,signal,{scope:'story',fetcher:async url=>String(url).endsWith('/')?
    new Response(home):new Response('',{status:403})});
  assert.deepEqual(denied.posts,[]);
  assert.deepEqual(denied.errors,['stories-unverified']);
});

test('skips foreign collab posts on regular timeline while still rejecting unrelated profiles',async()=>{
  const collabNode={...node,pk:'888888888888888801',user:{pk:'456',username:'partner'},
    coauthor_producers:[{pk:'123',username:'example'}]};
  let calls=0;
  const mixed=await instagramWebPosts(account,jar,signal,{interval:0,fetcher:async()=>{
    if(++calls===1)return new Response(home);
    return Response.json(page([collabNode,node],null));
  }});
  assert.deepEqual(mixed.errors,[]);
  assert.equal(mixed.posts.length,1);
  assert.equal(mixed.posts[0].id,node.pk);

  let wrongCalls=0;
  const wrongUser={...node,pk:'888888888888888802',user:{pk:'999',username:'stranger'}};
  const rejected=await instagramWebPosts(account,jar,signal,{interval:0,fetcher:async()=>{
    if(++wrongCalls===1)return new Response(home);
    return Response.json(page([wrongUser],null));
  }});
  assert.equal(rejected.posts.length,0);
  assert.deepEqual(rejected.errors,['ig-web-identity']);
});

test('stops scanning Instagram JS bundles once the target GraphQL op is resolved',async()=>{
  const owned={...account,accountId:'123'};
  const homeWithTwoBundles=home+
    ' <link href="https://static.cdninstagram.com/rsrc.php/v4/first.js">'+
    ' <link href="https://static.cdninstagram.com/rsrc.php/v4/second.js">';
  const fetchedBundles=[];
  const fetcher=async(url)=>{
    const address=String(url);
    if(address==='https://www.instagram.com/')return new Response(homeWithTwoBundles);
    if(address.startsWith('https://static.cdninstagram.com/rsrc.php/')){
      fetchedBundles.push(address);
      return new Response(
        '__d("PolarisStoriesV3ReelPageGalleryQuery_instagramRelayOperation",[],(function(a,b,c,d,e,f){e.exports="111222333"}));'+
        '__d("PolarisStoriesV3ReelPageGalleryQuery$Parameters",["PolarisDynamicStoryFlag.relayprovider"],(function(){}));'
      );
    }
    return Response.json({data:{xdt_api__v1__feed__reels_media__connection:{edges:[],page_info:{has_next_page:false}}}});
  };
  const result=await instagramWebScope(owned,jar,signal,{scope:'story',fetcher,interval:0,sessionBox:{}});
  assert.deepEqual(result.errors,[]);
  assert.deepEqual(fetchedBundles,['https://static.cdninstagram.com/rsrc.php/v4/first.js']);
});

test('hydrates IG story video dimensions via media info when GraphQL omits width/height',async()=>{
  const owned={...account,accountId:'123'};
  let infoCalls=0;
  const fetcher=async(url)=>{
    const address=String(url);
    if(address==='https://www.instagram.com/')return new Response(home);
    if(address.includes('/api/graphql')){
      return Response.json({data:{xdt_api__v1__feed__reels_media__connection:{edges:[{node:{
        id:'123',user:{pk:'123',username:'example'},
        items:[{pk:'4039635806028350650',media_type:2,taken_at:1795782135,
          video_versions:[{type:101,url:'https://scontent.cdninstagram.com/story-gql.mp4'}]}]
      }}],page_info:{has_next_page:false}}}});
    }
    if(address==='https://www.instagram.com/api/v1/media/4039635806028350650/info/'){
      infoCalls++;
      return Response.json({items:[{
        pk:'4039635806028350650',media_type:2,taken_at:1795782135,user:{pk:'123',username:'example'},
        video_versions:[
          {type:102,width:720,height:1280,url:'https://scontent.cdninstagram.com/story-720.mp4'},
          {type:101,width:1080,height:1920,url:'https://scontent.cdninstagram.com/story-1080.mp4'}
        ]
      }]});
    }
    throw new Error('unexpected '+address);
  };
  const result=await instagramWebScope(owned,jar,signal,{scope:'story',fetcher,interval:0,sessionBox:{}});
  assert.equal(infoCalls,1);
  assert.deepEqual(result.errors,[]);
  assert.equal(result.posts.length,1);
  assert.equal(result.posts[0].media[0].width,1080);
  assert.equal(result.posts[0].media[0].height,1920);
  assert.equal(result.posts[0].media[0].urls[0],'https://scontent.cdninstagram.com/story-1080.mp4');
  assert.equal(result.posts[0].media[0].directBest,true);
});

test('falls back to GraphQL story media when media info hydration fails',async()=>{
  const owned={...account,accountId:'123'};
  const fetcher=async(url)=>{
    const address=String(url);
    if(address==='https://www.instagram.com/')return new Response(home);
    if(address.includes('/api/graphql')){
      return Response.json({data:{xdt_api__v1__feed__reels_media__connection:{edges:[{node:{
        id:'123',user:{pk:'123',username:'example'},
        items:[{pk:'4039635806028350651',media_type:2,taken_at:1795782135,
          video_versions:[{type:101,url:'https://scontent.cdninstagram.com/story-gql.mp4'}]}]
      }}],page_info:{has_next_page:false}}}});
    }
    if(address==='https://www.instagram.com/api/v1/media/4039635806028350651/info/'){
      return new Response('',{status:500});
    }
    throw new Error('unexpected '+address);
  };
  let scan;
  const result=await instagramWebScope(owned,jar,signal,{scope:'story',fetcher,interval:0,sessionBox:{},onScan:s=>scan=s});
  assert.deepEqual(result.errors,['stories-unverified']);
  assert.equal(scan.unverifiedVideoSizes,1);
  assert.equal(result.coverage.state,'partial');
  assert.equal(result.posts.length,1);
  assert.equal(result.posts[0].id,'4039635806028350651');
  assert.equal(result.posts[0].media[0].width,0);
  assert.equal(result.posts[0].media[0].urls[0],'https://scontent.cdninstagram.com/story-gql.mp4');
});

test('instagramWebStory fetches a single story by id and rejects mismatched owners',async()=>{
  const fetcher=async(url)=>{
    const address=String(url);
    if(address==='https://www.instagram.com/')return new Response(home);
    if(address==='https://www.instagram.com/api/v1/media/4039635806028350650/info/'){
      return Response.json({items:[{
        pk:'4039635806028350650',media_type:2,taken_at:1795782135,user:{pk:'123',username:'example'},
        video_versions:[{type:101,width:720,height:1280,url:'https://scontent.cdninstagram.com/story-720.mp4'}]
      }]});
    }
    if(address==='https://www.instagram.com/api/v1/media/4039635806028350659/info/'){
      return Response.json({items:[{
        pk:'4039635806028350659',media_type:2,taken_at:1795782135,user:{pk:'999',username:'stranger'},
        video_versions:[{type:101,width:720,height:1280,url:'https://scontent.cdninstagram.com/other.mp4'}]
      }]});
    }
    throw new Error('unexpected '+address);
  };
  const ok=await instagramWebStory(account,'4039635806028350650',jar,signal,{fetcher});
  assert.deepEqual(ok.errors,[]);
  assert.equal(ok.post.id,'4039635806028350650');
  assert.equal(ok.post.kind,'story');
  assert.equal(ok.post.url,'https://www.instagram.com/stories/example/4039635806028350650/');
  assert.equal(ok.post.media[0].width,720);
  assert.equal(ok.post.media[0].height,1280);
  assert.equal(ok.post.media[0].directBest,true);

  const foreign=await instagramWebStory(account,'4039635806028350659',jar,signal,{fetcher});
  assert.equal(foreign.post,null);
  assert.deepEqual(foreign.errors,['ig-web-identity']);
});

test('instagramWebPosts continues after three old posts to find a newer item on page 3',async()=>{
  const sinceSec=1795000000;
  let pages=0,summary;
  const pagePosts=[];
  const makeNode=(pk,taken_at,extra={})=>({...node,pk:String(pk),taken_at,...extra});
  const result=await instagramWebPosts(account,jar,signal,{
    interval:0,
    sinceMs:sinceSec*1000,
    onScan:v=>{summary=v;},
    onPage:batch=>{pagePosts.push(batch.map(p=>p.id));},
    fetcher:async url=>{
      if(String(url).endsWith('/'))return new Response(home);
      pages++;
      if(pages===1){
        return Response.json(page([
          makeNode(1,sinceSec-100000,{timeline_pinned_user_ids:['123']}),
          makeNode(2,sinceSec+1000),
          makeNode(3,sinceSec-100),
          makeNode(4,sinceSec-200)
        ],'c1'));
      }
      if(pages===2){
        return Response.json(page([
          makeNode(5,sinceSec-300),
          makeNode(6,sinceSec-400)
        ],'c2'));
      }
      return Response.json(page([makeNode(7,sinceSec+500)],null));
    }
  });
  assert.deepEqual(result.errors,[]);
  assert.equal(pages,3);
  assert.equal(summary.stop,'end');
  assert.deepEqual(pagePosts,[['1','2','3','4'],['5','6'],['7']]);
});

test('instagramWebPosts scans past 12 known posts to a 2019 post after range expansion',async()=>{
  const knownCompleteIds=new Set(Array.from({length:13},(_,i)=>String(200+i)));
  let pages=0,summary;
  const makeNode=(pk)=>({...node,pk:String(pk),taken_at:1795000000});
  const collab={pk:'7777',code:'Collab',user:{pk:'456',username:'partner'},coauthor_producers:[{pk:'123',username:'example'}],taken_at:1795000000};
  const result=await instagramWebPosts(account,jar,signal,{
    interval:0,
    knownCompleteIds,
    onScan:v=>{summary=v;},
    fetcher:async url=>{
      if(String(url).endsWith('/'))return new Response(home);
      pages++;
      if(pages===1){
        return Response.json(page([
          collab,
          ...Array.from({length:12},(_,i)=>makeNode(200+i))
        ],'c1'));
      }
      return Response.json(page([{...makeNode(999),taken_at:1546300800}],null));
    }
  });
  assert.deepEqual(result.errors,[]);
  assert.equal(pages,2);
  assert.equal(summary.stop,'end');
  assert.equal(result.coverage.state,'verified');
  assert.ok(result.posts.some(p=>p.id==='999' && p.date.startsWith('2019')));
});

test('instagramWebScope reuses opCache and refreshes automatically when cached docId fails',async()=>{
  const owned={...account,accountId:'123'};
  const homeWithBundle=home+' <link href="https://static.cdninstagram.com/rsrc.php/v4/fresh.js">';
  const storeMap=new Map([['PolarisStoriesV3ReelPageGalleryQuery',{docId:'123000',params:[]}]]);
  const opCache={
    get:name=>storeMap.get(name)||null,
    set:(name,val)=>storeMap.set(name,val),
    clear:name=>storeMap.delete(name)
  };
  let bundleFetches=0;
  const usedDocIds=[];
  const fetcher=async(url,options)=>{
    const address=String(url);
    if(address==='https://www.instagram.com/')return new Response(homeWithBundle);
    if(address==='https://static.cdninstagram.com/rsrc.php/v4/fresh.js'){
      bundleFetches++;
      return new Response(
        '__d("PolarisStoriesV3ReelPageGalleryQuery_instagramRelayOperation",[],(function(a,b,c,d,e,f){e.exports="123001"}));'+
        '__d("PolarisStoriesV3ReelPageGalleryQuery$Parameters",[],(function(){}));'
      );
    }
    if(address.includes('/api/graphql')){
      const docId=options.body.get('doc_id');
      usedDocIds.push(docId);
      if(docId==='123000')return Response.json({errors:[{message:'invalid query'}]});
      return Response.json({data:{xdt_api__v1__feed__reels_media__connection:{edges:[],page_info:{has_next_page:false}}}});
    }
    throw new Error('unexpected '+address);
  };
  const first=await instagramWebScope(owned,jar,signal,{scope:'story',fetcher,interval:0,sessionBox:{},opCache});
  assert.deepEqual(first.errors,[]);
  assert.equal(bundleFetches,1);
  assert.deepEqual(usedDocIds,['123000','123001']);
  assert.equal(storeMap.get('PolarisStoriesV3ReelPageGalleryQuery').docId,'123001');

  // Second call in a fresh session uses cached docId directly without fetching bundle.
  const second=await instagramWebScope(owned,jar,signal,{scope:'story',fetcher,interval:0,sessionBox:{},opCache});
  assert.deepEqual(second.errors,[]);
  assert.equal(bundleFetches,1);
});

const owned={...account,accountId:'123'};
const connection=(nodes,next)=>({edges:nodes.map(node=>({node})),page_info:{has_next_page:Boolean(next),end_cursor:next}});
const reelList=(nodes,next)=>Response.json({data:{fetch__XDTUserDict:{clips_connection:connection(nodes,next)}}});
const listing=(nodes,next)=>Response.json({data:{xdt_api__v1__feed__reels_media__connection:connection(nodes,next)}});
const story=id=>({...node.carousel_media[0],pk:String(id),taken_at:node.taken_at});

const ranged={...owned,since:'2026-12-01',until:'2026-12-18'};
const midnight=Date.parse('2026-12-01T00:00:00+08:00')/1000;
const dated=(id,offset,extra={})=>({...node,pk:String(id),taken_at:midnight+offset,...extra});
const {isCoverageComplete}=require('../src/main/sns/backupResult');

test('R062 Story uses the sole progressive file only with consistent original and DASH dimensions',async()=>{
  const url='https://scontent.cdninstagram.com/story.mp4';
  const item={pk:'22',media_type:2,taken_at:midnight,original_width:720,original_height:1280,
    video_versions:[{url},{url},{url}],video_dash_manifest:'<MPD><Representation width="720" height="1280"><BaseURL>'+url+'</BaseURL></Representation></MPD>'};
  const read=async changes=>instagramWebScope(owned,jar,signal,{scope:'story',interval:0,fetcher:async path=>{
    if(path.endsWith('/graphql'))return listing([{id:'123',user:node.user,items:[{...item,...changes}]}]);
    if(path.endsWith('/info/'))return new Response('<html></html>');
    return new Response(home);
  }});
  for(const bad of [{video_versions:[{url},{url:url+'?other'}]},{original_width:480},{video_dash_manifest:''},
    {video_dash_manifest:item.video_dash_manifest.replace('story.mp4','else.mp4')},
    {video_dash_manifest:item.video_dash_manifest.replace('</MPD>','<Representation width="1080" height="1920"/></MPD>')}]){
    assert.ok((await read(bad)).errors.includes('stories-unverified'));
  }
  const good=await read({});
  assert.deepEqual(good.errors,[]);
  const [video]=good.posts[0].media;
  assert.deepEqual([video.width,video.height,video.variantVerified],[720,1280,true]);
});

test('R061 Stories with an unreadable item cannot be described as a video size issue alone',async()=>{
  let scan;
  const result=await instagramWebScope(owned,jar,signal,{scope:'story',interval:0,onScan:s=>scan=s,fetcher:async url=>{
    if(url.endsWith('/graphql'))return listing([{id:'123',user:node.user,items:[
      {pk:'22',media_type:2,taken_at:midnight,video_versions:[{url:'https://scontent.cdninstagram.com/a.mp4'}]},
      {pk:'23',taken_at:midnight}
    ]}]);
    return url.endsWith('/info/')?new Response('',{status:500}):new Response(home);
  }});
  assert.equal(scan.unverifiedVideoSizes,undefined);
  assert.equal(result.coverage.failed,1);
  assert.ok(result.errors.includes('stories-unverified'));
});

test('R061 uses explicit publication timestamps for sparse reels and ignores URL-only guesses',async()=>{
  const older={...sparseReel(-86400),taken_at_timestamp:midnight-1};
  const recent={...dated(3,1),taken_at:undefined,taken_at_timestamp:midnight};
  let details=0;
  const result=await instagramWebScope(ranged,jar,signal,{scope:'reels',interval:0,fetcher:async url=>{
    if(url.endsWith('/graphql'))return reelList([recent,older],'prior');
    if(url.endsWith('/info/'))details++;
    return new Response(home);
  }});
  assert.equal(details,0);
  assert.equal(result.coverage.unknownDate,0);
  assert.equal(result.coverage.skippedOutside,1);
  assert.equal(result.posts[0].date,new Date(midnight*1000).toISOString());
  assert.equal(isCoverageComplete(result.coverage),true);
});

test('repeated pinned pages do not bypass the range progress guard',async()=>{
  let calls=0;
  const result=await instagramWebPosts(ranged,jar,signal,{interval:0,fetcher:async url=>{
    if(!url.endsWith('/graphql'))return new Response(home);
    if(++calls>2)throw Error('unexpected');
    return Response.json(page([dated(1,-100,{timeline_pinned_user_ids:['123']})],'page-'+calls));
  }});
  assert.equal(calls,2);
  assert.equal(result.coverage.stop,'no-progress');
  assert.equal(isCoverageComplete(result.coverage),false);
});

function sparseReel(offset){
  const id=(BigInt((midnight+offset)*1000)-1314220021721n)<<23n;
  const alphabet='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  let code='';
  for(let n=id;n;n>>=6n)code=alphabet[Number(n%64n)]+code;
  return {pk:String(id),code,user:{pk:'123'}};
}

test('sparse Reels use timeline dates and keep ID-only estimates unverified without older requests',async()=>{
  const current=dated(1,1),old=dated(2,-1);
  const timelineDates=new Map();
  const feed=await instagramWebPosts(ranged,jar,signal,{interval:0,timelineDates,fetcher:async url=>
    url.endsWith('/graphql')?Response.json(page([current,old],'older')):new Response(home)});
  const knownPosts=new Map(feed.posts.map(p=>[p.id,p]));
  const sparse=[current,old].map(({pk,code})=>({pk,code,user:{pk:'123'}}));
  let calls=0,scan;
  const result=await instagramWebScope(ranged,jar,signal,{scope:'reels',interval:0,timelineDates,knownPosts,
    onScan:s=>scan=s,fetcher:async url=>{
      if(url.endsWith('.com/'))return new Response(home);
      if(++calls>1 || !url.endsWith('/graphql'))throw Error('unexpected');
      return reelList([...sparse,...Array.from({length:10},(_,i)=>sparseReel(-86400*(i+1)))],'older');
    }});
  assert.equal(calls,1);
  assert.deepEqual(result.posts.map(p=>p.id),['1']);
  assert.deepEqual(result.errors,['unknown-date']);
  assert.equal(result.coverage.failed,0);
  assert.equal(result.coverage.skippedOutside,1);
  assert.equal(scan.unknownDate,10);
  assert.equal(scan.estimatedOlder,10);
  assert.equal(scan.stop,'date-cutoff');
  assert.equal(isCoverageComplete(result.coverage),false);
});

test('unreadable Reels detail is reported, with no guessed publication date',async()=>{
  const item=sparseReel(60);
  let scan,details=0;
  const result=await instagramWebScope(ranged,jar,signal,{scope:'reels',interval:0,onScan:s=>scan=s,fetcher:async url=>{
    if(url.endsWith('/graphql'))return reelList([item]);
    if(url.endsWith('/info/')){details++;return new Response('<html></html>');}
    return new Response(home);
  }});
  assert.equal(details,1);
  assert.equal(scan.invalidDetails,1);
  assert.equal(scan.unknownDate,1);
  assert.equal(result.coverage.failed,0);
  assert.deepEqual(result.errors,['unknown-date']);
});

test('dated Stories skip old detail lookups and report missing dates separately',async()=>{
  let details=0;
  const result=await instagramWebScope(ranged,jar,signal,{scope:'story',interval:0,fetcher:async url=>{
    if(url.endsWith('/info/'))details++;
    if(!url.endsWith('/graphql'))return new Response(home);
    return listing([{id:'123',user:node.user,items:[{pk:'7',taken_at:midnight-1},{pk:'8'},
      {...story(9),taken_at:midnight}]}]);
  }});
  assert.equal(details,0);
  assert.deepEqual(result.posts.map(p=>p.id),['9']);
  assert.equal(result.coverage.unknownDate,1);
  assert.equal(result.coverage.failed,0);
  assert.deepEqual(result.errors,['unknown-date']);
});

for(const scope of ['posts','reels']){
  const read=(a,options)=>scope==='posts'?instagramWebPosts(a,jar,signal,options):
    instagramWebScope(a,jar,signal,{...options,scope});
  const reply=(nodes,next)=>scope==='posts'?Response.json(page(nodes,next)):reelList(nodes,next);
  test(scope+' stops at the HK date boundary before old details and ignores pinned dates',async()=>{
    const sent=[],calls=[];
    const result=await read(ranged,{interval:0,onPage:rows=>sent.push(...rows.map(p=>p.id)),fetcher:async url=>{
      if(url.endsWith('.com/'))return new Response(home);
      calls.push(url.endsWith('/graphql')?'list':'detail');
      if(calls.length===1)return reply([dated(1,-500,{timeline_pinned_user_ids:['123'],clips_tab_pinned_user_ids:['123']}),
        dated(2,18*86400),dated(3,18*86400-1)],'next');
      if(calls.length===2)return reply([dated(4,0),dated(5,-1,{carousel_media:[]}),dated(6,-2)],'older');
      throw Error('unexpected');
    }});
    assert.deepEqual(calls,['list','list']);
    assert.deepEqual(sent,['3','4']);
    assert.deepEqual(result.posts.map(p=>p.id),sent);
    assert.deepEqual(result.errors,[]);
    assert.equal(result.coverage.stop,'date-cutoff');
    assert.equal(result.coverage.reachedEnd,false);
    assert.equal(result.coverage.skippedOutside,4);
    assert.ok(isCoverageComplete(result.coverage,{requireEmptyEvidence:true}));
  });
  test(scope+' handles an all-old page and does not mistake reordered items for a boundary',async()=>{
    let pages=0;
    const result=await read(ranged,{interval:0,fetcher:async url=>url.endsWith('/graphql')?
      (++pages===1?reply([dated(1,-10),dated(2,1)],'next'):reply([dated(3,0)],null)):new Response(home)});
    assert.deepEqual(result.posts.map(p=>p.id),['2','3']);
    const old=await read(ranged,{interval:0,fetcher:async url=>url.endsWith('/graphql')?
      reply([dated(4,-10),dated(5,-20)],'older'):new Response(home)});
    assert.equal(old.posts.length,0);
    assert.equal(old.coverage.pages,1);
    assert.ok(isCoverageComplete(old.coverage,{requireEmptyEvidence:true}));
  });
  test(scope+' unknown dates are separate from in-range failures and block success',async()=>{
    const result=await read(ranged,{interval:0,fetcher:async url=>url.endsWith('/graphql')?
      reply([dated(1,2),dated(2,1,{code:''}),dated(3,0,{taken_at:null}),dated(4,-1,{code:''})],null):new Response(home)});
    assert.deepEqual(result.coverage.failedIds,['2']);
    assert.equal(result.coverage.unknownDate,1);
    assert.ok(result.errors.includes('unknown-date'));
    assert.equal(isCoverageComplete(result.coverage),false);
  });
}

test('Reels tracks eight resolved, one confirmed foreign and one invalid item at end',async()=>{
  const nodes=Array.from({length:8},(_,i)=>({...node,pk:String(i+1)}));
  nodes.push({...node,pk:'9',user:{pk:'456',username:'other'}},{pk:'10',user:node.user,code:'Test'});
  const result=await instagramWebScope(owned,jar,signal,{scope:'reels',interval:0,fetcher:async url=>
    url.endsWith('/graphql')?reelList(nodes):url.endsWith('/info/')?Response.json({items:[node]}):new Response(home)});
  const {seen,resolved,failed,skippedForeign,failedIds,reachedEnd,state}=result.coverage;
  assert.deepEqual({seen,resolved,failed,skippedForeign,failedIds,reachedEnd,state},
    {seen:10,resolved:8,failed:1,skippedForeign:1,failedIds:['10'],reachedEnd:true,state:'partial'});
  assert.ok(result.errors.includes('reels-unverified'));
});

test('Reels clears only a matching failure after successful rehydration',async()=>{
  let info=0;
  const result=await instagramWebScope(owned,jar,signal,{scope:'reels',interval:0,fetcher:async url=>{
    if(url.endsWith('/info/'))return Response.json({items:[++info===1?{...node,code:'Wrong'}:node]});
    if(url.endsWith('/graphql'))return reelList([{...node,carousel_media:undefined}],info===0?'second':null);
    return new Response(home);
  }});
  assert.equal(info,2);
  assert.deepEqual(result.errors,[]);
  assert.deepEqual(result.coverage.failedIds,[]);
  assert.equal(result.coverage.resolved,1);
});

test('a failed posts bootstrap does not block independent Stories and invalid media is counted',async()=>{
  const sessionBox={};
  const first=await instagramWebPosts(owned,jar,signal,{sessionBox,fetcher:async()=>new Response('bad')});
  assert.equal(first.coverage.state,'unverified');
  const fetcher=async url=>url.endsWith('/graphql')?listing([{id:'123',user:node.user,items:[story(1),{pk:'2'},story(3)]}]):
    url.endsWith('/info/')?Response.json({items:[{...story(4),user:node.user}]}):new Response(home);
  const result=await instagramWebScope(owned,jar,signal,{scope:'story',fetcher,sessionBox,interval:0});
  assert.deepEqual(result.posts.map(p=>p.id),['1','3']);
  assert.deepEqual(result.errors,['stories-unverified']);
  assert.equal(result.coverage.seen,3);
  assert.deepEqual(result.coverage.failedIds,['2']);
});

test('Story info 429 keeps previous items and stops subsequent requests',async()=>{
  let calls=0;
  const result=await instagramWebScope(owned,jar,signal,{scope:'story',interval:0,fetcher:async url=>{
    if(url.endsWith('/graphql'))return listing([{id:'123',user:node.user,items:[story(1),{pk:'2'},{pk:'3'}]}]);
    if(url.endsWith('/info/')){calls++;return new Response(null,{status:429});}
    return new Response(home);
  }});
  assert.equal(calls,1);
  assert.equal(result.posts.length,1);
  assert.ok(result.errors.includes('rate-limit'));
  assert.equal(result.coverage.reachedEnd,false);
});

test('Highlights traverses two tray pages, requests 5 + 3 and checks returned IDs',async()=>{
  for(const mismatch of [false,true]){
    const batches=[];
    const result=await instagramWebScope(owned,jar,signal,{scope:'highlight',interval:0,fetcher:async(url,options)=>{
      if(!url.endsWith('/graphql'))return new Response(home);
      const {after,reel_ids:ids}=JSON.parse(options.body.get('variables'));
      if(!ids){
        const tray=Array.from({length:4},(_,i)=>({id:'highlight:'+(i+(after?5:1)),title:'Group'}));
        return Response.json({data:{highlights:connection(tray,after?null:'more')}});
      }
      batches.push(ids.length);
      return listing(ids.map(id=>({id:mismatch && id==='highlight:8'?'highlight:88':id,user:node.user,items:[story(id.split(':')[1])]})));
    }});
    assert.deepEqual(batches,[5,3]);
    assert.equal(result.posts.length,mismatch?7:8);
    assert.deepEqual(result.errors,mismatch?['highlights-unverified']:[]);
  }
});

test('Highlights requires page_info and unique cursors even for an empty tray',async()=>{
  for(const mode of ['empty','missing','repeat']){
    let pages=0;
    const result=await instagramWebScope(owned,jar,signal,{scope:'highlight',interval:0,fetcher:async(url,options)=>{
      if(!url.endsWith('/graphql'))return new Response(home);
      if(JSON.parse(options.body.get('variables')).reel_ids)return listing([{id:'highlight:1',user:node.user,items:[story(1)]}]);
      pages++;
      return Response.json({data:{highlights:mode==='missing'?{edges:[]}:
        mode==='repeat'?connection([{id:'highlight:1'}],'repeat'):connection([])}});
    }});
    assert.equal(pages,mode==='repeat'?2:1);
    assert.deepEqual(result.errors,mode==='empty'?[]:['highlights-unverified']);
  }
});

test('IG rejects stale rotation while a request is pending and checks the next page after expiry',async()=>{
  for(const during of ['response','page']){
    let calls=0,current=true;
    const sessionBox={};
    const validate=()=>{if(!current)throw Error('expired');};
    const fetcher=async()=>{
      if(++calls===1)return new Response(home);
      if(during==='response')current=false;
      const headers=new Headers();
      headers.append('Set-Cookie','csrftoken=rotated; Path=/; Secure');
      headers.append('Set-Cookie','tracking=unrelated; Path=/; Secure');
      return Response.json(page([node],'next'),{headers});
    };
    const options={sessionBox,validate,interval:0,fetcher,onPage:()=>{current=false;}};
    const result=await instagramWebPosts(account,jar,signal,options);
    assert.ok(result.errors.includes('expired'));
    assert.equal(calls,2);
    assert.equal(sessionBox.current.cookies.has('tracking'),false);
    assert.equal(sessionBox.current.cookies.get('csrftoken'),during==='response'?'fixture-csrf':'rotated');
    const retry=await instagramWebPosts(account,jar,signal,options);
    assert.ok(retry.errors.includes('expired'));
    assert.equal(calls,2);
  }
});

test('only the requested operation and account can prove empty IG scopes',async()=>{
  const read=(scope,data,errors)=>instagramWebScope(owned,jar,signal,{scope,interval:0,
    fetcher:async url=>url.endsWith('/graphql')?Response.json({data,errors}):new Response(home)});
  const media=nodes=>({xdt_api__v1__feed__reels_media__connection:connection(nodes)});
  for(const scope of ['story','reels','highlight']){
    for(const data of [{connection:connection([])},{fetch__XDTUserDict:{connection:connection([])}}]){
      assert.equal((await read(scope,data)).coverage.state,'unverified');
    }
  }
  for(const [scope,data] of [['story',media([])],['story',media([{reel_id:'123',items:[]}])],
    ['story',media([{id:'123',items:[]}])],['highlight',{highlights:connection([])}],
    ['reels',{fetch__XDTUserDict:{id:'123',clips_connection:connection([])}}]]){
    const result=await read(scope,data);
    assert.equal(result.coverage.state,'empty');
    assert.equal(result.coverage.emptyVerified,true);
    assert.equal((await read(scope,data,[{message:'denied'}])).coverage.state,'unverified');
  }
  for(const entry of [{id:'456',items:[]},{id:'123',reel_id:'456',items:[]},
    {id:'123',user:{pk:'456'},items:[]},{id:'123'}]){
    assert.equal((await read('story',media([entry]))).coverage.state,'unverified');
  }
  assert.equal((await read('reels',{fetch__XDTUserDict:{id:'456',clips_connection:connection([])}})).coverage.state,'unverified');
  for(const user of [null,{pk:'456'},node.user]){
    const r=await instagramWebPosts(owned,jar,signal,{fetcher:async url=>{
      if(!url.endsWith('/graphql'))return new Response(home);
      const response=page([]);
      response.data.user=user;
      return Response.json(response);
    }});
    assert.equal(r.coverage.state,user===node.user?'empty':'unverified');
  }
});

test('bundle and profile 429 stop operation discovery without another request',async()=>{
  for(const limitAt of [1,2,3]){
    const calls=[];
    const result=await instagramWebScope(owned,jar,signal,{scope:'story',interval:0,fetcher:async url=>{
      calls.push(url);
      if(calls.length===1)return new Response(home+['a','b'].map(s=>
        '<link href="https://static.cdninstagram.com/rsrc.php/v4/'+s+'.js">').join(''));
      return new Response('',{status:calls.length===limitAt+1?429:200});
    }});
    assert.deepEqual(result.errors,['rate-limit']);
    assert.equal(calls.length,limitAt+1);
  }
});
