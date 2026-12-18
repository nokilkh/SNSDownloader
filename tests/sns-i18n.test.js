const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');

const root=path.join(__dirname,'..');
const html=fs.readFileSync(path.join(root,'src/renderer/sns/index.html'),'utf8');
const tables=require('../src/renderer/sns/uiText');
// 1. Language selector options must be ordered: Chinese, English, Japanese.
const selectMatch=/<select id="language"[^>]*>([\s\S]*?)<\/select>/.exec(html);
assert.ok(selectMatch,'Missing #language select element');
const options=[...selectMatch[1].matchAll(/<option value="([^"]+)">([^<]+)<\/option>/g)]
  .map(([,value,label])=>({value,label}));
assert.deepEqual(options,[
  {value:'zh-Hant',label:'繁體中文'},
  {value:'en',label:'English'},
  {value:'ja',label:'日本語'}
]);

for(const lang of ['zh-Hant','en','ja'])assert.equal(tables.isLanguage(lang),true);
for(const lang of ['zh-Hant','en','ja']){
  for(const key of ['ig-unknown-date','ig-estimated-older','ig-invalid-details']){
    const text=tables.createTranslator(lang,{}).format(key,{count:11});
    assert.match(text,/11/);
    if(lang!=='zh-Hant')assert.equal(text,tables.translations[lang][tables.labels[key]].replace('{count}','11'));
  }
}
for(const lang of ['fr',undefined,42])assert.equal(tables.isLanguage(lang),false);
const cantonese=/[嘅喺揀冇搵唔睇吓畀]|呢[篇個次]|遲過|先會|先可|今次|讀到|未入|一條/;
assert.doesNotMatch(html+JSON.stringify(tables.translations),cantonese);
assert.equal(tables.labels.expired,tables.loginCopy.expired);
for(const key of ['library-issues','retry-save','save-failed','interrupted','aborted','credential-cleanup-failed','listing-incomplete','post-incomplete','history-pending','listing-order-unverified','media-rate-limit','range-changed',
  'media-invalid','media-unverified','quality-upgrade-failed','archive-inconsistent','archive-conflict','content-unverified']){
  assert.ok(tables.labels[key],key);
}
for(const [key,zh,en,ja] of [['retryMissing', '只補缺漏', 'Retry Missing Items', '未完了分のみ再試行'],
  ['retryMissingHint', '只重試已知未完成項目，不會下載新貼文。', 'Retry known incomplete items without downloading new posts.', '既知の未完了項目のみ再試行します。新しい投稿はダウンロードしません。'],
  ['no-retry-items', '目前沒有需要補下載的項目。', 'There are no incomplete items to retry.', '再試行が必要な項目はありません。'],
  ['retrying', '正在補下載未完成項目', 'Retrying incomplete items', '未完了の項目を再取得しています'],
  ['deleting', '正在將貼文移至垃圾桶', 'Moving posts to Trash', '投稿をゴミ箱に移動しています'],
  ['busy-deleting', '請等待刪除操作完成後再試。', 'Wait for the deletion to finish and try again.', '削除が完了してからもう一度お試しください。'],
  ['archive-changed', '貼文資料夾已變更，請重新整理列表後再試。', 'The post folder has changed. Refresh the list and try again.', '投稿フォルダーが変更されました。一覧を更新してから再試行してください。'],
  ['stopping-operation', '正在停止工作及整理暫存檔案', 'Stopping the operation and cleaning up temporary files', '処理を停止し、一時ファイルを整理しています']]){
  assert.equal(tables.labels[key],zh);
  assert.equal(tables.translations.en[zh],en);
  assert.equal(tables.translations.ja[zh],ja);
}
const visible=tables.visibleReasons;
const report={igScan:{stop:'end',posts:2},reasons:['extractor','reels-unverified']};
assert.deepEqual([...visible({...report,coverageVersion:1})],report.reasons);
assert.deepEqual([...visible(report)],['reels-unverified','ig-scopes-pending']);
const requiredKeys=new Set(['主選單','平台']);
for(const [key,zh,en,ja] of [["public-access","公開貼文可以讀取，登入狀態尚未確認。","Public posts are accessible. Sign-in has not been verified.","公開投稿は取得できます。ログイン状態は未確認です。"],
  ["authenticated-access","已確認登入，可以讀取貼文。","Sign-in verified. Posts are accessible.","ログインを確認しました。投稿を取得できます。"],
  ["expired","登入資料已失效，請重新登入。","Your sign-in has expired. Sign in again.","ログイン情報の有効期限が切れています。再ログインしてください。"],
  ["candidate-rejected","未能確認新的登入資料，原有登入資料已保留。","The new sign-in could not be verified. Existing login data was kept.","新しいログイン情報を確認できなかったため、既存のログイン情報を保持しました。"],
  ["candidate-unverified","未能確認登入資料，請稍後再試。","Sign-in could not be verified. Try again later.","ログイン情報を確認できませんでした。時間をおいて再試行してください。"],
  ["credential-save-failed","未能儲存新的登入資料，原有登入資料已保留。","New login data could not be saved. Existing login data was kept.","新しいログイン情報を保存できなかったため、既存のログイン情報を保持しました。"],
  ["no-target","請先新增此平台的備份帳戶，再驗證登入資料。","Add a backup account for this platform before verifying sign-in.","このサービスのバックアップ対象を追加してからログイン情報を確認してください。"]]){
  assert.equal(tables.loginCopy[key],zh);
  assert.equal(tables.translations.en[zh],en);
  assert.equal(tables.translations.ja[zh],ja);
}
assert.ok(html.includes('登入資料通過驗證後才會儲存。驗證失敗時，原有登入資料會保留。'));
assert.equal(tables.translations.en['驗證並儲存'],'Verify and Save');
assert.equal(tables.translations.ja['驗證並儲存'],'確認して保存');
assert.doesNotMatch(JSON.stringify(tables.translations)+html,/儲存並測試讀取|Save and Test|登入資料已保存/);
for (const [,text] of html.matchAll(/<[^>]*\bdata-t\b[^>]*>([^<]+)<\/[^>]+>/g)) {
  requiredKeys.add(text);
}
for (const value of [
  ...Object.values(tables.labels),
  ...Object.values(tables.loginCopy),
  ...Object.values(tables.phases),
  ...tables.metrics.map(([,label])=>label),
  ...Object.values(tables.libraryTypes)
]) {
  requiredKeys.add(value);
}
const parameters=text=>text.match(/\{\w+\}/g)?.sort()||[];
for(const zh of Object.keys(tables.translations.en)){
  requiredKeys.add(zh);
  for(const lang of ['en','ja'])assert.deepEqual(parameters(tables.translations[lang][zh]),parameters(zh));
}
for(const [lang,expected] of [['zh-Hant','正在處理第 2／10 篇貼文'],['en','Processing post 2 of 10'],['ja','10 件中 2 件目を処理しています']])
  assert.equal(tables.createTranslator(lang).format('deleteProgress',{current:2,total:10}),expected);
assert.equal(tables.translations.en['全選目前結果'],'Select All Matching Posts');
assert.equal(tables.translations.ja['全選目前結果'],'絞り込み結果をすべて選択');
for (const lang of ['en','ja']) {
  const dict=tables.translations[lang];
  assert.ok(dict,`Missing translation table for ${lang}`);
  const missing=[...requiredKeys].filter(key=>!Object.hasOwn(dict,key) || !dict[key]);
  assert.deepEqual(missing,[],`Missing ${lang} translations: ${missing.join(', ')}`);
}

// Ensure en and ja dictionaries cover the exact same key set.
assert.deepEqual(
  Object.keys(tables.translations.en).sort(),
  Object.keys(tables.translations.ja).sort(),
  'English and Japanese translation keys must match'
);
require('node:test')('dialog titles, safe issue labels and date guidance have three matching translations',()=>{
  for(const [id,title] of [['account','form-title'],['remove','remove-title'],['delete-posts','delete-posts-title']]){
    assert.ok(html.includes('<dialog id="'+id+'-dialog" aria-labelledby="'+title+'"'));
    assert.ok(html.includes('<h2 id="'+title+'"'));
  }
  assert.match(html,/<button id="delete-posts-cancel"[^>]*autofocus/);
  assert.equal(html.match(/role="status" hidden data-t>未能開啟日曆/g).length,2);
  for(const code of ['date-manual','credential-temp-failed','unsafe-address','work-limit','export-incomplete',
    'card-media-missing','card-media-invalid','card-content-unverified','card-alt-unverified','card-storage',
    'card-quality-upgrade-failed','card-audio-unverified','card-video-quality-unverified','card-metadata-corrupt','card-unknown']){
    const zh=tables.labels[code];
    const values=['zh-Hant','en','ja'].map(lang=>tables.createTranslator(lang).tr(zh));
    assert.equal(new Set(values).size,3,code);
    for(const value of values){
      assert.ok(value.trim());
      if(code==='date-manual')assert.match(value,/DD\/MM\/YYYY/);
    }
  }
  assert.deepEqual(tables.cardIssueLabels({issues:['unknown-raw','/private/fixture','__proto__']}),[tables.labels['card-unknown']]);
  assert.deepEqual(tables.cardIssueLabels({hasError:true}),[tables.labels['card-unknown']]);
  assert.deepEqual(tables.cardIssueLabels({issues:['alt-unverified','audio-unverified']}),
    [tables.labels['card-alt-unverified'],tables.labels['card-audio-unverified']]);
});

function rendererFixture(){
  const elements=new Map();
  function get(id){
    if(!elements.has(id))elements.set(id,{id,dataset:{},hidden:true,value:'',
      addEventListener(event,handler){this['on'+event]=handler;},
      focus(){document.activeElement=this;}});
    return elements.get(id);
  }
  const controls=['since','from'].map(id=>({
    querySelector:()=>get(id),closest:()=>id==='since'?get('account-form'):null,
    append(template){this.button=template.querySelector('button');}
  }));
  const document={body:{},getElementById:get,querySelector:()=>document.modal,
    querySelectorAll:selector=>selector==='.date-control'?controls:[],
    importNode(){
      const button={},picker={showPicker(){throw Error('unavailable');}};
      return {querySelector:selector=>selector==='button'?button:picker};
    }};
  const sns={onChange(){},onDeleteProgress(){},invoke:()=>new Promise(()=>{})};
  const context=vm.createContext({document,window:{sns,snsText:tables,addEventListener(){}},IntersectionObserver:class {}});
  vm.runInContext(fs.readFileSync(path.join(root,'src/renderer/sns/app.js'),'utf8'),context);
  return {context,get,document,controls,sns};
}

require('node:test')('R061 account summary distinguishes saved videos from failures and incomplete listings',()=>{
  const {context}=rendererFixture();
  const saved={phase:'partial',counts:{limited:14,failed:0},reasons:['video-quality-unverified'],unlinkedItems:0,
    postIssues:Array.from({length:14},()=>({failed:0,limited:1,savedVideoOnly:true}))};
  for(const lang of ['zh-Hant','en','ja']){
    const translate=tables.createTranslator(lang);
    const summary=context.accountOutcome(saved,translate);
    assert.equal(summary.title,translate.tr(tables.labels['pending-quality-title']));
    assert.match(summary.notes.join(' '),/14/);
    assert.notEqual(summary.title,translate.tr(tables.phases.complete));
    for(const changed of [{reasons:[...saved.reasons,'network']},{counts:{limited:14,failed:1}},
      {listingInterrupted:true},{unknownDate:1},{postIssues:[]},{unlinkedItems:1},{phase:'failed'}]){
      assert.equal(context.accountOutcome({...saved,...changed},translate).title,
        translate.tr(tables.phases[changed.phase||'partial']));
    }
  }
  const ig={...saved,reasons:['unknown-date','stories-unverified','video-quality-unverified'],
    igScopes:{reels:{unknownDate:10,estimatedOlder:10},story:{unverifiedVideoSizes:1}}};
  const summary=context.accountOutcome(ig,tables.createTranslator('zh-Hant'));
  assert.equal(summary.title,'部分完成');
  assert.match(summary.notes[0],/10.*Reels.*推算/);
  assert.match(summary.notes[1],/Stories.*解像度/);
  ig.igScopes.reels.unknownDate++;
  delete ig.igScopes.story.unverifiedVideoSizes;
  assert.deepEqual([...context.accountOutcome(ig,tables.createTranslator('zh-Hant')).notes],
    [tables.labels['unknown-date'],tables.labels['stories-unverified']]);
});

require('node:test')('R062 date-only Reels status stays distinct from failures and success',()=>{
  const {context}=rendererFixture();
  const report={phase:'partial',reasons:['unknown-date'],counts:{limited:0,failed:0},unlinkedItems:0,
    igScopes:{reels:{unknownDate:10,estimatedOlder:10,stop:'date-cutoff'}}};
  for(const lang of ['zh-Hant','en','ja']){
    const text=tables.createTranslator(lang);
    const outcome=context.accountOutcome(report,text);
    assert.equal(outcome.title,text.tr(tables.labels['pending-date-title']));
    assert.match(outcome.notes[0],/10/);
    assert.notEqual(outcome.title,text.tr(tables.phases.complete));
    for(const changes of [{reasons:['unknown-date','network']},{counts:{failed:1}},{igUnknownDate:2},{unlinkedItems:3}]){
      assert.equal(context.accountOutcome({...report,...changes},text).title,text.tr(tables.phases.partial));
    }
  }
});

require('node:test')('R060 linked warnings do not imply a missing link, including legacy reports',()=>{
  const {context,document}=rendererFixture();
  document.createElement=tag=>({tag,dataset:{},children:[],setAttribute(){},addEventListener(){},
    append(...items){this.children.push(...items);},replaceChildren(...items){this.children=items;}});
  const flatten=node=>[node,...node.children.flatMap(flatten)];
  const postIssues=Array.from({length:14},(_,i)=>({url:'fixture-'+i,limited:1}));
  const render=result=>flatten(context.renderAccountReport({result}));
  const videos=postIssues.map(row=>({...row,savedVideoOnly:true}));
  const saved=render({reasons:['video-quality-unverified'],postIssues:videos,counts:{limited:14}});
  assert.equal(saved.filter(node=>node.textContent==='已保存 1 個影片檔，最高畫質待核實').length,14);
  assert.ok(saved.some(node=>node.textContent==='畫質待核實（檔）'));
  assert.ok(saved.some(node=>node.textContent==='已保存、畫質待核實的貼文'));
  const mixed=render({postIssues:[videos[0],postIssues[1]],counts:{limited:2}});
  assert.ok(mixed.some(node=>node.textContent==='受限項目（個）'));
  assert.ok(mixed.some(node=>node.textContent==='1 個項目受限'));
  assert.equal(mixed.filter(node=>node.textContent==='已保存 1 個影片檔，最高畫質待核實').length,1);
  for(const reasons of [['quality-upgrade-failed','history-pending','x-date-unverified'],
    ['video-quality-unverified','quality-upgrade-failed'],['audio-unverified'],['unknown-warning']]){
    const rows=render({reasons,postIssues,counts:{limited:14}});
    assert.equal(rows.filter(node=>node.tag==='button').length,28);
    assert.equal(rows.some(node=>node.textContent?.includes('未取得原文連結')),false);
  }
  for(const issues of [[],postIssues]){
    const rows=render({reasons:['listing-incomplete'],postIssues:issues,unlinkedItems:2,unknownDate:3});
    assert.ok(rows.some(node=>node.textContent?.includes('未取得原文連結') && node.textContent.includes('2')));
    assert.ok(rows.some(node=>node.textContent?.includes('日期未核實') && node.textContent.includes('3')));
  }
  assert.ok(render({counts:{failed:2}}).some(node=>node.textContent==='本次結果沒有原文連結記錄。'));
  for(const key of ['unlinked-items','listing-interrupted','saved-video-quality','pending-quality-count','pending-quality-posts']){
    const translated=['zh-Hant','en','ja'].map(lang=>tables.createTranslator(lang).format(key,{count:2}));
    assert.equal(new Set(translated).size,3);
  }
});
require('node:test')('export failure appears inside the active post dialog without exposing internal details',async()=>{
  const {get,context,sns}=rendererFixture();
  get('post-dialog').open=true;
  sns.invoke=async()=>{throw Error('archive-changed /private/fixture');};
  await context.action('copy');
  assert.equal(get('post-notice').textContent,tables.labels['export-incomplete']);
  assert.equal(get('post-notice').hidden,false);
  assert.equal(get('notice').hidden,true);
});
require('node:test')('date picker failures preserve typed text and focus the affected field until editing resumes',()=>{
  const {get,document,controls}=rendererFixture();
  for(const control of controls){
    const input=control.querySelector('input');
    const hint=get(input.id==='since'?'account-date-hint':'library-date-hint');
    input.value='18/12/2026';
    control.button.onclick();
    assert.equal(document.activeElement,input);
    assert.equal(input.value,'18/12/2026');
    assert.equal(hint.hidden,false);
    input.oninput();
    assert.equal(hint.hidden,true);
  }
});
require('node:test')('stable row and action restore focus across reordering without stealing modal or user focus',()=>{
  const {get,context,document}=rendererFixture();
  for(const [id,action] of [['targets','edit'],['logins','check']]){
    const row=focusRow=>{
      const node={dataset:{focusRow}};
      const button={dataset:{action},closest:()=>node,focus(){document.activeElement=this;}};
      node.querySelectorAll=()=>[get('unrelated'),button];
      node.button=button;
      return node;
    };
    const container={id,children:[row('a'),row('b')],closest:()=>null,
      contains(button){return this.children.some(item=>item.button===button);}};
    container.children[0].button.focus();
    const saved=context.captureActionFocus(container);
    container.children=[row('b'),row('a')];
    const restore=()=>context.restoreActionFocus(container,saved);
    get('another-control').focus();
    restore();
    assert.equal(document.activeElement,get('another-control'));
    document.activeElement=document.body;
    document.modal={};
    restore();
    assert.equal(document.activeElement,document.body);
    document.modal=null;
    restore();
    assert.equal(document.activeElement,container.children[1].button);
    document.activeElement=document.body;
    container.children[1].button.disabled=true;
    restore();
    assert.equal(document.activeElement,document.body);
    container.children.pop();
    restore();
    assert.equal(document.activeElement,container.children[0].button);
  }
});

// 5. Verify #job-status aria-live boundary and trilingual cooldown formatters / DOM sync.
assert.match(html,/<span id="job-status" aria-live="polite"><\/span><span id="job-countdown" hidden><\/span>/);
assert.match(html,/<div id="job-cooldown" class="hint" hidden><\/div>/);
const baseNow=Date.parse('2026-12-13T00:00:00.000Z');
const targetUntil='2026-12-13T00:15:00.000Z';
assert.equal(tables.formatCooldownCountdown(targetUntil,baseNow),'15:00');
assert.equal(tables.formatCooldownCountdown(targetUntil,baseNow+12000),'14:48');
assert.equal(tables.formatCooldownCountdown(targetUntil,baseNow+901000),'00:00');
assert.equal(tables.formatCooldownCountdown('not-a-date',baseNow),null);
const seenActive=new Set(),seenPaused=new Set(),seenReport=new Set(),seenPausedReport=new Set();
for(const lang of ['zh-Hant','en','ja']){
  const uiHelpers=tables.createTranslator(lang);
  const activeLabel=uiHelpers.cooldownStatusLabel(false);
  const pausedLabel=uiHelpers.cooldownStatusLabel(true);
  const activeSuffix=uiHelpers.cooldownCountdownSuffix(targetUntil,false,baseNow+30000);
  const pausedSuffix=uiHelpers.cooldownCountdownSuffix(targetUntil,true,baseNow+30000);
  const reportMsg=uiHelpers.cooldownReportMessage(targetUntil,'',false,baseNow+30000);
  const pausedReportMsg=uiHelpers.cooldownReportMessage(targetUntil,'',true,baseNow+30000);
  assert.ok(activeLabel && pausedLabel && activeLabel!==pausedLabel);
  assert.match(activeSuffix,/14:30/);
  assert.match(pausedSuffix,/14:30/);
  assert.match(reportMsg,/14:30/);
  assert.match(pausedReportMsg,/14:30/);
  assert.notEqual(reportMsg,pausedReportMsg);
  assert.doesNotMatch(pausedReportMsg,/自動重試|auto-retrying|自動再試行/);
  seenActive.add(activeLabel);
  seenPaused.add(pausedLabel);
  seenReport.add(reportMsg);
  seenPausedReport.add(pausedReportMsg);
}
assert.equal(seenActive.size,3,'Cooldown active label must differ across zh-Hant, en, ja');
assert.equal(seenPaused.size,3,'Cooldown paused label must differ across zh-Hant, en, ja');
assert.equal(seenReport.size,3,'Cooldown report copy must differ across zh-Hant, en, ja');
assert.equal(seenPausedReport.size,3,'Paused cooldown report copy must differ across zh-Hant, en, ja');

const job={phase:'saving',cooldown:{accountKey:'X:demo',handle:'demo',until:targetUntil}};
const en=tables.createTranslator('en',{job});
assert.equal(en.jobStatusLabel(job),'Saving posts and media');
assert.match(en.secondaryCooldownText(job,baseNow+60000),/@demo.*14:00/);
job.paused=true;
assert.equal(en.jobStatusLabel(job),'Waiting for current file to finish');
assert.match(en.secondaryCooldownText(job,baseNow+65000),/Paused.*13:55/);
assert.equal(en.isAccountCooldownPaused('X:demo'),true);
assert.equal(en.isAccountCooldownPaused('X:other'),false);
for(const [status,expected] of [['public-access',''],['authenticated-access','success'],['connected','success'],
    ['no-target',''],['expired','warning'],['videos-access','warning'],['candidate-rejected','warning']]){
  assert.equal(tables.loginPresentation(status).className,expected);
}

require('node:test')('X dialog clears both fields on cancel and submit and renders unverified outcomes',async()=>{
  const elements={};
  const $=id=>elements[id]??={value:'',addEventListener(name,cb){this['on'+name]=cb;},
    setAttribute(){},removeAttribute(){},focus(){}};
  const dialog=$('x-paste-dialog'),form=$('x-paste-form');
  const auth=$('x-auth-token'),csrf=$('x-csrf-token'),notice=$('x-paste-error');
  form.reset=()=>{auth.value='';csrf.value='';};
  dialog.close=()=>{dialog.open=false;dialog.onclose();};
  const calls=[];
  let response;
  const call=async name=>{calls.push(name);return response;};
  const sns={onChange(){},onDeleteProgress(){},invoke:name=>name==='state'?new Promise(()=>{}):call(name)};
  vm.runInNewContext(fs.readFileSync(path.join(root,'src/renderer/sns/app.js'),'utf8'),{
    window:{sns,snsText:tables,addEventListener(){}},document:{getElementById:$,querySelectorAll:()=>[]},
    IntersectionObserver:class {}
  });
  function fill(){
    dialog.open=true;
    auth.value=csrf.value='synthetic';
  }
  const cleared=()=>assert.equal(auth.value+csrf.value,'');
  fill();
  $('x-paste-cancel').onclick();
  cleared();
  assert.deepEqual(calls,[]);
  const event={preventDefault(){}};
  fill();
  response={accepted:false,status:'no-target'};
  await form.onsubmit(event);
  cleared();
  assert.equal(dialog.open,true);
  assert.equal(notice.textContent,tables.loginCopy['no-target']);
  assert.equal(notice.hidden,false);
  fill();
  const pending=Promise.withResolvers();
  response=pending.promise;
  const task=form.onsubmit(event);
  cleared();
  dialog.oncancel(event);
  assert.equal(dialog.open,false);
  pending.resolve({accepted:false,status:'aborted'});
  await task;
  fill();
  response={accepted:true,status:'authenticated-access'};
  await form.onsubmit(event);
  cleared();
  assert.equal(dialog.open,false);
  assert.deepEqual(calls,['paste-x-login','paste-x-login','cancel-x-check','paste-x-login']);
});

console.log(`SNS i18n checks passed (${requiredKeys.size} required keys verified for zh-Hant, en, ja).`);
