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

const {archive}=require('../src/main/sns/archive');
const {normalize,target,tiktokPlaylist}=require('../src/main/sns/sources');
const {mergePost,mergeTextField,mergeAltField,postSignature,contentChanged}=require('../src/main/sns/contentMerge');
const {instagramEmbedPost}=require('../src/main/sns/postLink');

test('source normalization distinguishes omitted, explicit empty, Unicode and low-confidence empty',()=>{
  const read=extra=>normalize(target('X','example'),'posts',[[2,{author:{name:'example',id:'21'},tweet_id:post.id,...extra}]])[0];
  assert.equal(read({}).textState,'unknown');
  assert.equal(read({content:null}).textState,'unknown');
  assert.equal(read({content:''}).textState,'empty');
  assert.equal(read({content:'🍵\n  中文\r\n'}).text,'🍵\n  中文\r\n');
  const [flat]=tiktokPlaylist(target('TikTok','example'),JSON.stringify({uploader:'example',id:'11',uploader_id:'21',
    timestamp:1700000000,duration:1,url:'https://www.tiktok.com/@example/video/11',description:''})).posts;
  assert.equal(flat.textState,'unknown');
  const media={owner:{id:'21',username:'example'},id:'11',shortcode:'L',display_url:'https://scontent.cdninstagram.com/a.jpg'};
  const embed=instagramEmbedPost(JSON.stringify(JSON.stringify({gql_data:{shortcode_media:media}})),'L');
  assert.equal(embed.textState,'unknown');
  assert.equal(embed.sourceKind,'embed');
});

test('unknown keeps known text and pending state, a verified shorter revision creates exactly one version',async t=>{
  const options=await fixture(t);
  const full='長'.repeat(100),short='短'.repeat(20);
  await archive({...post,text:full,sourceKind:'detail'},options);
  const partial=await archive({...post,text:'',textState:'unknown'},options);
  assert.equal(partial.record.text,full);
  assert.equal(partial.record.contentMissing,true);
  assert.equal(partial.counts.versions,0);
  assert.ok(partial.errors.includes('content-unverified'));
  const revised=await archive({...post,text:short,sourceKind:'listing'},options);
  assert.equal(revised.record.text,short);
  const markdown=await fs.readFile(path.join(revised.record.folder,'index.md'),'utf8');
  assert.ok(markdown.includes('```\n'+short+'\n```'));
  assert.ok(!markdown.includes(full));
  assert.equal(revised.record.versions[0].text,full);
  assert.equal(revised.record.versions.length,1);
  assert.equal(revised.pending,null);
  assert.equal((await archive({...post,text:short},options)).counts.versions,0);
});

test('first text after unknown is enrichment, confirmed empty on either side is a real edit',async t=>{
  const options=await fixture(t);
  await archive({...post,text:''},options);
  assert.equal((await archive(post,options)).counts.versions,0);
  const removed=await archive({...post,text:'',textState:'empty'},options);
  assert.equal(removed.record.text,'');
  assert.equal(removed.counts.versions,1);
  assert.equal(removed.record.versions[0].text,post.text);
  const restored=await archive(post,options);
  assert.equal(restored.counts.versions,1);
  assert.equal(restored.record.versions[0].textState,'empty');
  assert.equal(restored.record.versions.length,2);
});

test('X ALT is paired by ID, first fill is free, shorter edits and explicit removal preserve the previous ALT',async t=>{
  const options=await fixture(t);
  let transfers=0;
  const original=options.transfer;
  options.transfer=(...args)=>{transfers++;return original(...args);};
  const item=(id,alt)=>({id,type:'image',alt,altState:alt?'present':'unknown'});
  const save=(a,b)=>archive({...post,media:[a,b]},options);
  const b=item('b','other');
  await save(item('a'),b);
  assert.equal((await save(b,item('a','long description'))).counts.versions,0);
  const edited=await save(item('a','短'),b);
  assert.equal(edited.counts.versions,1);
  assert.equal(edited.record.versions[0].media.find(m=>m.id==='a').alt,'long description');
  const kept=await save(b,item('a'));
  assert.equal(kept.record.media.find(m=>m.id==='a').alt,'短');
  assert.equal(kept.counts.versions,0);
  const removed=await save({...item('a'),altState:'empty'},b);
  assert.equal(removed.counts.versions,1);
  assert.equal(removed.record.media.find(m=>m.id==='a').alt,undefined);
  assert.equal(transfers,2);
  assert.deepEqual(mergeAltField(null,b,{platform:'IG'}),{altState:'na'});
  assert.equal(contentChanged({...post,platform:'IG',media:[b]},{...post,platform:'IG',media:[item('b','short')]}),false);
});

test('different worker completion orders produce identical text, ALT, membership and media selection',()=>{
  const make=(sourceKind,observedSequence,text,alt,width)=>({...post,sourceKind,observedSequence,text,
    contentVerified:true,memberships:[{id:String(observedSequence)}],
    media:[{id:'1',order:1,type:'image',alt,altState:alt?'present':'unknown',width,height:width,urls:[String(width)]}]});
  const listing=make('listing',1,'a long description','listing',100);
  const web=make('web',2,'verified web','w',500);
  const detail=make('detail',3,'A',undefined,400);
  const combine=items=>items.reduce((a,b)=>mergePost(a,b),null);
  const forward=combine([listing,web,detail]),reverse=combine([detail,web,listing]);
  assert.equal(forward.text,'A');
  assert.equal(forward.media[0].alt,'w');
  assert.equal(forward.media[0].width,500);
  assert.equal(postSignature(forward),postSignature(reverse));
  assert.equal(mergeTextField(web,make('web',1,'older','old',100)).text,web.text);
  assert.equal(mergePost(web,make('web',4,'new','n',500)).text,'new');
  assert.throws(()=>mergePost(web,{...detail,accountId:'999'}),/identity/);
});

test('signature includes field states, same-count edits, source specifications, dates and memberships',()=>{
  const base={...post,text:'',textState:'unknown',media:[{id:'1',type:'image',altState:'unknown',width:100}]};
  for(const change of [{textState:'empty'},{text:'A',textState:'present'},{date:null},{expected:2},
    {memberships:[{id:'9'}]},{media:[{...base.media[0],alt:'short',altState:'present'}]},
    {media:[{...base.media[0],width:200}]}]){
    assert.notEqual(postSignature(base),postSignature({...base,...change}));
  }
});
