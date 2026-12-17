const test=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs/promises');
const {fixture,post}=require('./sns-main-fixture');
const {archive}=require('../src/main/sns/archive');
const {createLibraryIndex,deleteBatches}=require('../src/main/sns/library');
const {createRequestGuard}=require('../src/renderer/sns/uiText');

function synthetic(i){
  const id=String(i+1),folder=id.padStart(6,'0');
  return {...post,id,folder,snapshot:{folder,exportId:'id-'+id},
    text:i===10000?'a'.repeat(550)+' Ｔａｉｌ':'hello',
    versions:[{text:'secret-history',media:[]}]};
}
const indexOf=items=>createLibraryIndex('fixture',{read:async()=>items});
test('10,001 records yield 60 bounded cards, later full-text search, stable pagination and no stale results',async()=>{
  const index=await indexOf(Array.from({length:10001},(_,i)=>synthetic(i)));
  const {generation}=index;
  const first=await index.queryLibrary({generation});
  assert.equal(first.records.length,60);
  assert.equal(first.total,10001);
  assert.equal(first.records[0].versionCount,1);
  for(const field of ['snapshot','media','folder','versions','text','search'])assert.ok(!(field in first.records[0]));
  const second=await index.queryLibrary({generation,queryId:first.queryId,offset:60});
  assert.equal(second.records[0].id,'61');
  const last=await index.queryLibrary({generation,filters:{query:'TAIL'}});
  assert.equal(last.total,1);
  assert.equal(last.records[0].id,'10001');
  assert.ok(!last.records[0].textPreview.includes('Ｔ'));
  await assert.rejects(index.queryLibrary({generation,queryId:first.queryId,offset:120}),/expired/);
  await assert.rejects(index.queryLibrary({generation:'stale'}),/expired/);
  const guard=createRequestGuard();
  const stale=guard.start(),latest=guard.start();
  let shown;
  if(latest())shown=last;
  if(stale())shown=first;
  assert.equal(shown.total,1);
});
test('matching selection locks 10,001 unique IDs across 41 batches and checks receipt count',async()=>{
  const items=Array.from({length:10001},(_,i)=>synthetic(i));
  const index=await indexOf(items);
  const {generation,queryId,total}=await index.queryLibrary({generation:index.generation});
  const receipt=index.prepareSelection({generation,queryId,mode:'matching',excludedIds:[],count:total});
  items.push(synthetic(10001));
  assert.throws(()=>index.consumeSelection({...receipt,count:10002}),/expired/);
  const ids=index.consumeSelection(receipt);
  assert.throws(()=>index.consumeSelection(receipt),/expired/);
  const observed=[],progress=[];
  const result=await deleteBatches('fixture',ids.map(id=>index.exports.get(id)),{
    onProgress:p=>progress.push(p.current),
    trash:async(_,batch)=>{
      assert.ok(batch.length<=250);
      const deleted=batch.map(t=>t.exportId);
      observed.push(...deleted);
      return {deleted,failed:[],missing:[]};
    }
  });
  assert.equal(progress.length,41);
  assert.equal(progress.at(-1),10001);
  assert.equal(result.unprocessed,0);
  assert.equal(new Set(observed).size,10001);
  assert.deepEqual(observed,items.slice(0,10001).map(item=>item.snapshot.exportId));
  index.remove(result.deleted);
  assert.equal(index.summary().size,0);
});
test('generation, filter, foreign IDs, oversized exclusions and replays expire safely',async()=>{
  const index=await indexOf([synthetic(0),synthetic(1)]);
  const {generation,queryId}=await index.queryLibrary({generation:index.generation});
  const input={generation,queryId,mode:'matching',count:1,excludedIds:['id-2']};
  for(const patch of [{queryId:'wrong'},{generation:'wrong'},{excludedIds:['invalid']},
    {mode:'explicit',ids:['invalid']},{count:2},{excludedIds:Array(50001).fill('id-2')}]){
    assert.throws(()=>index.prepareSelection({...input,...patch}),/expired/);
  }
  const receipt=index.prepareSelection(input);
  assert.equal(receipt.single.id,'1');
  await index.queryLibrary({generation,filters:{query:'different'}});
  assert.throws(()=>index.consumeSelection(receipt),/expired/);
});
test('HK date, normalized ALT, Story, account, mixed media and text filters',async()=>{
  const mixed={...synthetic(0),media:[{type:'video'},{type:'image',altState:'present',alt:'手寫ＡＢＣ'}]};
  const story={...synthetic(1),platform:'IG',url:'https://www.instagram.com/stories/sample/2/',media:[{type:'image'}],
    memberships:[{title:'Highlights'}]};
  const index=await indexOf([mixed,story,{...synthetic(2),date:null}]);
  const query=async filters=>(await index.queryLibrary({generation:index.generation,filters})).records;
  assert.equal((await query({from:'2026-06-15',to:'2026-06-15'})).length,2);
  assert.equal((await query({to:'2026-06-14'})).length,0);
  assert.equal((await query({query:'abc',alt:true}))[0].id,'1');
  assert.equal((await query({account:JSON.stringify(['X','17'])})).length,2);
  for(const type of ['image','video'])assert.deepEqual((await query({types:[type]})).map(x=>x.id),['1']);
  assert.equal((await query({types:['story']}))[0].highlightTitles[0],'Highlights');
  assert.deepEqual((await query({types:['text']})).map(x=>x.id),['3']);
});
test('detail reads one version after snapshot validation and rejects changed metadata',async t=>{
  const f=await fixture(t);
  const first=await archive(post,{root:f.root});
  await archive({...post,text:'edited'},{root:f.root,previous:first.record});
  const {generation,records:[card]}=await f.call('library');
  assert.equal(card.textPreview,'edited');
  const request={generation,exportId:card.exportId};
  const latest=await f.call('library-detail',request);
  assert.equal(latest.selectedVersion.text,'edited');
  assert.equal(latest.versionSummaries[0].text,undefined);
  assert.equal((await f.call('library-detail',{...request,version:0})).selectedVersion.text,post.text);
  await fs.appendFile(path.join(first.record.folder,'metadata.json'),' ');
  await assert.rejects(f.call('library-detail',request),/archive-changed/);
});
test('only unchanged posts reach trash, a mid-operation replacement and failed trash stay indexed',async t=>{
  let seen=0,changed;
  const f=await fixture(t,{trashItem:async()=>{
    if(++seen===1)await fs.appendFile(changed,' ');
    else throw Error('trash-failed');
  }});
  const folders={};
  for(const id of ['1','2','3'])folders[id]=(await archive({...post,id},{root:f.root})).record.folder;
  const {generation,queryId,records}=await f.call('library');
  changed=path.join(folders[records[1].id],'metadata.json');
  const receipt=f.call('library-selection',{generation,queryId,mode:'matching',excludedIds:[],count:3});
  const result=await f.call('delete-posts',receipt);
  assert.equal(seen,2);
  assert.equal(result.deleted.length,1);
  assert.deepEqual(result.failed.map(x=>x.reason),['archive-changed','trash-failed']);
  assert.equal((await f.call('library-query',{generation})).total,2);
  await fs.access(changed);
  await assert.rejects(f.call('delete-posts',receipt),/expired/);
});

test('real renderer callbacks retain 120 cards across languages and select all 10,001 matching posts',async()=>{
  const text=require('../src/renderer/sns/uiText');
  const index=await indexOf(Array.from({length:10001},(_,i)=>synthetic(i)));
  const controls=new Map(),tabs=['library','settings'].map(tab=>({dataset:{tab},setAttribute(){}}));
  const node=()=>({
    children:[],dataset:{},value:'',checked:false,attributes:{},classList:{toggle(){},add(){}},
    setAttribute(key,value){this.attributes[key]=value;},removeAttribute(key){delete this.attributes[key];},
    append(...items){this.children.push(...items);},prepend(...items){this.children.unshift(...items);},
    replaceChildren(...items){this.children=items;},addEventListener(event,handler){this['on'+event]=handler;},
    querySelector(selector){return this.children.find(item=>'.'+item.className===selector);},
    showModal(){this.open=true;},focus(){document.activeElement=this;}
  });
  const get=id=>{
    if(!controls.has(id))controls.set(id,{...node(),id});
    return controls.get(id);
  };
  const document={documentElement:{},getElementById:get,createElement:node,createTextNode:v=>v,
    querySelectorAll:selector=>selector==='[data-tab]'?tabs:[],querySelector:()=>null};
  for(const type of Object.keys(text.libraryTypes))get('library-'+type).checked=true;
  const starts=[];
  let lang='zh-Hant',scans=0,selection,delayed;
  const sns={onDeleteProgress(){},onChange(){},async invoke(name,...args){
    const [input]=args;
    if(name==='state')return {lang,library:'fixture',accounts:[{platform:'X',key:'X:demo',handle:'demo',canRetry:true}]};
    if(name==='language')lang=input;
    if(name==='start')starts.push(args);
    if(name==='library'){
      scans++;
      return {...index.summary(),...await index.queryLibrary({generation:index.generation})};
    }
    if(name==='library-query'){
      const result=await index.queryLibrary(input);
      if(input.filters?.query==='hello')await delayed.promise;
      return result;
    }
    if(name==='library-selection'){selection=input;return index.prepareSelection(input);}
  }};
  const settle=()=>new Promise(resolve=>setImmediate(resolve));
  require('node:vm').runInNewContext(await fs.readFile(require.resolve('../src/renderer/sns/app'),'utf8'),{
    document,window:{sns,snsText:text,addEventListener(){}},Option:class{},IntersectionObserver:class{disconnect(){}},
    clearInterval,clearTimeout,setTimeout
  });
  await settle();
  const [update,retry]=get('targets').children[0].children.at(-1).children;
  await update.onclick();
  await retry.onclick();
  assert.deepEqual(starts,[['X:demo',false],['X:demo',true]]);
  tabs[0].onclick();
  await settle();
  const cards=()=>get('library-grid').children;
  assert.equal(cards().length,60);
  await get('library-more').onclick();
  const ids=cards().map(card=>card.dataset.postId);
  assert.equal(ids.length,120);
  for(const value of ['en','ja','zh-Hant']){
    tabs[1].onclick();
    await get('language').onchange({target:{value}});
    tabs[0].onclick();
    await settle();
    const {tr}=text.createTranslator(value);
    assert.equal(get('language').attributes['aria-label'],tr('語言'));
    assert.equal(cards()[0].children[0].children[0].textContent,tr('純文字'));
    assert.deepEqual(cards().map(card=>card.dataset.postId),ids);
    assert.equal(document.activeElement.dataset.postId,ids[60]);
    assert.equal(scans,1);
  }
  get('toggle-select-posts').onclick();
  get('select-all-posts').onclick();
  get('delete-selected-posts').onclick();
  await settle();
  assert.equal(selection.mode,'matching');
  assert.equal(selection.excludedIds.length,0);
  assert.equal(selection.count,10001);
  assert.match(get('delete-posts-title').textContent,/10,001/);
  assert.equal(get('delete-posts-dialog').open,true);
  const filter=async value=>{
    const target=get('search');
    target.value=value;
    get('library-filters').oninput({target});
    await settle();
  };
  delayed=Promise.withResolvers();
  await filter('hello');
  await filter('tail');
  delayed.resolve();
  await settle();
  assert.equal(cards().length,1);
  assert.equal(cards()[0].dataset.postId,'id-10001');
});

test('desktop fixtures exercise mixed media and existing ALT after a real isolated archive scan',async t=>{
  const f=await fixture(t);
  await require('./sns-fixtures').seedLibrarySamples(f.root);
  const {generation,records}=await f.call('library');
  assert.deepEqual(records.map(r=>r.id),['124','125','126','127']);
  const page=await f.call('library-query',{generation,filters:{from:'2024-08-27',to:'2024-08-28',
    types:['image','video'],alt:true}});
  assert.deepEqual(page.records.map(r=>r.id),['124']);
  assert.ok(page.records[0].preview.href.startsWith('sns-media://'));
  const detail=await f.call('library-detail',{generation,exportId:page.records[0].exportId});
  assert.equal(detail.selectedVersion.media[0].alt,'IG 圖片描述');
});
