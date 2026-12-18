const $=id=>document.getElementById(id);
const call=(name,...args)=>window.sns.invoke(name,...args);
let state={accounts:[],lang:'zh-Hant'};
let tab='accounts',platformFilter='',reportKey=null,editing=null,formPlatform='X',removeKey=null;
let libraryAccounts=[],selected=null,version=-1,loadSequence=0,refreshTimer=null,cooldownTimer=null,libraryDirty=true;
let libraryIssues={},libraryStatus='idle',matchingPosts=[],visiblePosts=0,postTrigger=null;
let selectingPosts=false,selectedPostIds=new Set(),lastSelectedPostId=null;
let pendingDelete=null,deletingPosts=false,confirmationSequence=0;
let generation,queryId,totalMatches=0,selectMatching=false,loadingPage=false;
let renderedLibraryLanguage=null,invalidDate=false,invalidOrder=false;
const selectedCount=()=>selectMatching?totalMatches-selectedPostIds.size:selectedPostIds.size;
const chosenId=id=>selectMatching!==selectedPostIds.has(id);
function isBusy(){
  return Boolean(state.operation?.busy || state.job || deletingPosts);
}
const libraryBatchSize=60;
const libraryNumber=new Intl.NumberFormat('en-HK');
const videoPreviews=new IntersectionObserver(entries=>{
  for(const {target,isIntersecting} of entries){
    if(!isIntersecting)continue;
    target.src=target.dataset.preview;
    videoPreviews.unobserve(target);
  }
},{rootMargin:'160px'});
let stateSequence=0;
let submittingPost=false;
let lastTargetsSignature='',lastLoginsSignature='';
const {labels,pageTitles,phases,metrics,loginCopy,libraryTypes,loginClass,visibleReasons,createTranslator,createRequestGuard}=window.snsText;
let {tr,pick,format,jobStatusLabel,jobCooldownUntil,secondaryCooldownText,cooldownReportMessage,
  cooldownCountdownSuffix,isAccountCooldownPaused}=createTranslator(state.lang,state);
const queries=createRequestGuard(),details=createRequestGuard();
const original=new Map([...document.querySelectorAll('[data-t]')].map(e=>[e,e.textContent]));

function element(tag,text,cls) {
  const node=document.createElement(tag);
  if(text!==undefined)node.textContent=String(text);
  if(cls)node.className=cls;
  return node;
}
const btn=(label,callback,{className='',disabled=false,actionId}={})=>{
  const node=element('button',tr(label),className);
  if(actionId)node.dataset.action=actionId;
  node.type='button';node.disabled=disabled;node.addEventListener('click',callback);
  return node;
};
function captureActionFocus(container){
  const active=document.activeElement;
  if(!active?.dataset?.action || !container.contains(active) || document.querySelector('dialog[open]'))return;
  const row=active.closest('[data-focus-row]');
  if(row)return {key:row.dataset.focusRow,action:active.dataset.action,index:[...container.children].indexOf(row)};
}
function restoreActionFocus(container,focus,closedDialog){
  const active=document.activeElement;
  if(!focus || document.querySelector('dialog[open]') || container.closest('[hidden]') ||
    (active && active!==document.body && active!==document.documentElement && !closedDialog?.contains(active)))return;
  const rows=[...container.children].filter(row=>row.dataset.focusRow);
  const same=rows.find(row=>row.dataset.focusRow===focus.key);
  const row=same || rows[Math.min(focus.index,rows.length-1)];
  const actions=[...row?.querySelectorAll('[data-action]')||[]];
  const target=actions.find(node=>node.dataset.action===focus.action) ||
    actions.find(node=>!node.disabled) || $(container.id==='targets'?'add':'settings-folder');
  if(!target.disabled)target.focus({preventScroll:true});
}
function openActionDialog(id,container){
  const dialog=$(id);
  const focus=captureActionFocus(container);
  dialog.showModal();
  // Native restoration handles an unchanged trigger. A refresh can replace it while the modal is open.
  if(focus)dialog.addEventListener('close',()=>restoreActionFocus(container,focus,dialog),{once:true});
}
const reasonText=code=>tr(Object.hasOwn(labels,code)?labels[code]:labels.unverified);
function date(value,full=false){
  const timestamp=Date.parse(value);
  const locale=pick({'zh-Hant':'zh-HK',en:'en-GB',ja:'ja-JP'});
  return Number.isFinite(timestamp) ? new Intl.DateTimeFormat(locale,{
    timeZone:'Asia/Hong_Kong',year:full?'numeric':undefined,month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'
  }).format(timestamp):'—';
}
const invalidDateText='請以 DD/MM/YYYY 格式輸入有效日期。';
function displayDate(iso){
  return iso?iso.split('-').reverse().join('/'):'';
}
function readDate(input){
  const text=input.value;
  if(!text)return '';
  const match=/^([0-9]{2})\/([0-9]{2})\/([0-9]{4})$/.exec(text);
  if(!match||match[3]==='0000')return null;
  const iso=match.slice(1).reverse().join('-');
  const timestamp=Date.parse(iso);
  return Number.isFinite(timestamp)&&new Date(timestamp).toISOString().slice(0,10)===iso?iso:null;
}
function notice(value,warning=false){
  // The page behind an open modal is inert, including its status region.
  const status=$($('post-dialog').open?'post-notice':'notice');
  status.hidden=!value;
  status.className=warning?'warning':'';
  status.textContent=tr(value||'');
}
async function action(name,...args){
  if($('post-dialog').open)notice('');
  try{await call(name,...args);await refresh();}
  catch(error){
    const detail=error.message||'';
    const message=name==='copy' && detail.includes('archive-changed')?labels['export-incomplete']
      :detail.includes('invalid-account')?'請輸入有效的帳號或個人頁連結。'
      :detail.includes('invalid-path')?'請選擇備份資料夾以外的位置。'
      :detail.includes('storage')?'儲存位置不可用，請重新連接或更改位置。'
      :detail.includes('busy-deleting')?labels['busy-deleting']
      :detail.includes('busy')?'請等待目前的備份完成後，再試一次。'
      :'操作未能完成，請檢查設定後再試。';
    notice(message,true);
  }
}
const loginLabel=platform=>platform==='X'?'貼上 X 登入資料':'開啟登入視窗';
function show(next){
  if(!Object.hasOwn(pageTitles,next))return;
  if(next!=='library')cancelConfirmation();
  if(next!=='library'&&selectingPosts){
    exitSelectionMode();
    syncAllVisibleCards();
    renderLibrarySelectionControls();
  }
  tab=next;
  for(const key of Object.keys(pageTitles))$(key).hidden=key!==tab;
  for(const button of document.querySelectorAll('[data-tab]'))button.setAttribute('aria-pressed',String(button.dataset.tab===tab));
  if(tab==='library'&&libraryDirty)loadLibrary();
  else if(tab==='library' && renderedLibraryLanguage!==state.lang)paintLibrary();
}
function renderStatic(){
  document.documentElement.lang=state.lang;
  $('language').value=state.lang;
  $('language').setAttribute('aria-label',tr('語言'));
  for(const [e,text] of original)e.textContent=tr(text);
  if($('account-dialog').open){
    $('form-title').textContent=tr(editing?'範圍設定':'新增備份帳戶');
    renderForm();
  }
  document.querySelector('nav')?.setAttribute('aria-label',tr('主選單'));
  $('platform-filter')?.setAttribute('aria-label',tr('平台'));
  for(const field of document.querySelectorAll('.date-field')){
    field.querySelector('button').setAttribute('aria-label',
      field.querySelector('label').textContent+' · '+tr('開啟日曆'));
  }
}
function renderBackupForm(){
  $('backup-post-submit').disabled=isBusy()||submittingPost||!$('post-link').value.trim();
  $('post-link').readOnly=submittingPost;
}
function savedVideoIssuesOnly(report){
  return !report.counts?.failed && report.counts?.limited>0 && report.postIssues?.length &&
    report.postIssues.every(row=>row.savedVideoOnly && !row.failed) &&
    report.postIssues.reduce((sum,row)=>sum+row.limited,0)===report.counts.limited;
}

function onlyEstimatedReelDates(report){
  const scopes=report?.igScopes,reels=scopes?.reels;
  return reels?.unknownDate>0 && reels.estimatedOlder===reels.unknownDate &&
    !report.igUnknownDate && !report.igScan?.unknownDate && !scopes.story?.unknownDate && !scopes.highlight?.unknownDate;
}

function reportReason(report,code,{tr,format}){
  const scopes=report?.igScopes;
  if(code==='stories-unverified' && scopes?.story?.unverifiedVideoSizes>0){
    return format('ig-story-video-size',{count:scopes.story.unverifiedVideoSizes});
  }
  if(code==='unknown-date' && onlyEstimatedReelDates(report)){
    return format('ig-reels-estimated-older',{count:scopes.reels.unknownDate});
  }
  return tr(Object.hasOwn(labels,code)?labels[code]:labels.unverified);
}

function accountOutcome(report,text={tr,format}){
  const phase=report?.rangeChanged?undefined:report?.phase;
  const reasons=visibleReasons(report);
  if(phase==='partial' && reasons.length===1 && reasons[0]==='unknown-date' &&
     report.counts?.failed===0 && report.counts?.limited===0 && report.unlinkedItems===0 &&
     !report.postIssues?.length && !report.listingInterrupted && onlyEstimatedReelDates(report) &&
     ['end','date-cutoff'].includes(report.igScopes.reels.stop)){
    return {title:text.tr(labels['pending-date-title']),notes:[reportReason(report,'unknown-date',text)]};
  }
  if(phase==='partial' && reasons.length===1 && reasons[0]==='video-quality-unverified' &&
     report.unlinkedItems===0 && !report.listingInterrupted && !report.unknownDate && savedVideoIssuesOnly(report)){
    return {title:text.tr(labels['pending-quality-title']),
      notes:[text.format('saved-video-quality',{count:report.counts.limited})]};
  }
  return {title:text.tr(phases[phase]||'未開始'),notes:reasons.slice(0,2).map(code=>reportReason(report,code,text))};
}
function renderPostIssues(result,onlyVideoQuality){
  if(!result.postIssues?.length)return null;
  const list=element('section',undefined,'report-issues');
  list.append(element('h3',onlyVideoQuality?tr(labels['pending-quality-posts']):tr('失敗與受限的貼文')));
  for(const {url,failed,limited,savedVideoOnly} of result.postIssues){
    const row=element('div',undefined,'report-issue');
    const info=element('div',undefined,'grow');
    const counts=[
      failed && pick({'zh-Hant':failed+' 個項目失敗',en:failed+' failed',ja:failed+' 件失敗'}),
      limited && (savedVideoOnly?format('saved-video-quality',{count:limited}):
        pick({'zh-Hant':limited+' 個項目受限',en:limited+' limited',ja:limited+' 件に制限'}))
    ].filter(Boolean).join(' · ');
    info.append(element('div',url||tr('未取得原文連結'),'source-url'),element('div',counts,'warning hint'));
    row.append(info);
    if(url){
      const ops=element('div',undefined,'actions');
      const status=element('span',undefined,'hint');
      status.setAttribute('role','status');
      const showError=()=>{status.textContent=tr('操作未能完成，請檢查設定後再試。');};
      ops.append(btn('開啟原文',()=>call('source',url).catch(showError),{actionId:'open-'+url}),
        btn('複製連結',()=>call('copy-text',url).then(()=>{status.textContent=tr('已複製連結');}).catch(showError),{actionId:'copy-'+url}));
      row.append(ops,status);
    }
    list.append(row);
  }
  return list;
}
function igScanNotes(scan){
  return [['unknownDate','ig-unknown-date'],['estimatedOlder','ig-estimated-older'],['invalidDetails','ig-invalid-details']]
    .filter(([field])=>scan[field]>0).map(([field,key])=>' · '+format(key,{count:scan[field]})).join('');
}

function renderAccountReport(account){
  const report=account.result;
  const panel=element('div',undefined,'account-report');
  panel.id='report';
  panel.dataset.action='report';
  panel.tabIndex=-1;
  const m=element('div',undefined,'metrics');
  const onlyVideoQuality=savedVideoIssuesOnly(report);
  for(const [id,label] of metrics){
    const block=element('div',tr(id==='limited' && onlyVideoQuality?labels['pending-quality-count']:label),'hint');
    block.append(element('strong',report.counts?.[id]||0));m.append(block);
  }
  const reasons=visibleReasons(report);
  panel.replaceChildren(element('h3',tr('查看結果')),m,
    ...reasons.map(reason=>element('p',reportReason(report,reason,{tr,format}),'warning')));
  if(report.xHistory){
    const {state:phase,from,through,until}=report.xHistory;
    const span=from && through?' ('+from+' – '+through+' HKT)':'';
    if(phase==='cooldown'){
      const p=element('p',cooldownReportMessage(until,span,isAccountCooldownPaused(account.key)),'hint');
      p.id='report-x-cooldown';
      p.dataset.accountKey=account.key;
      if(until)p.dataset.until=until;
      if(span)p.dataset.span=span;
      panel.append(p);
    }else{
      const messages=pick({
        'zh-Hant':{searched:'已查完日期範圍',
          searching:'搜尋中',pending:'未查完，下次更新將會繼續',login:'未執行歷史搜尋，請先登入 X'},
        en:{searched:'Finished searching date range',
          searching:'Searching',pending:'Incomplete; will resume on the next update',login:'Not searched; sign in to X first'},
        ja:{searched:'対象期間の検索が終了しました',
          searching:'検索中',pending:'未完了。次回の更新で再開します',login:'ログインが必要なため未検索です'}
      });
      const prefix=pick({'zh-Hant':'X 歷史搜尋 · ',en:'X History Search · ',ja:'X 履歴検索 · '});
      panel.append(element('p',prefix+(messages[phase]||reasonText(phase))+span,'hint'));
    }
  }
  if(report.igUnknownDate)panel.append(element('p',format('ig-unknown-date',{count:report.igUnknownDate}),'hint'));
  if(report.unknownDate)panel.append(element('p',format('ig-unknown-date',{count:report.unknownDate}),'hint'));
  if(report.igScan){
    const {pages,posts,stop}=report.igScan;
    const stops=pick({
      'zh-Hant':{end:'已到末頁','caught-up':'已接續至上次備份','date-cutoff':'已達設定起始日期','no-progress':'清單無新貼文','invalid-cursor':'下一頁游標無效或重複',stopped:'已停止'},
      en:{end:'Reached end','caught-up':'Caught up to previous backup','date-cutoff':'Reached start date','no-progress':'No new posts','invalid-cursor':'Next page cursor invalid or repeated',stopped:'Stopped'},
      ja:{end:'最終ページ','caught-up':'前回のバックアップまで確認済み','date-cutoff':'開始日に到達','no-progress':'新しい投稿がない','invalid-cursor':'次のページを特定できません',stopped:'停止しました'}
    });
    const detail=(stops[stop] || reasonText(stop))+igScanNotes(report.igScan);
    panel.append(element('p',pick({
      'zh-Hant':`IG 貼文清單 · 已讀 ${pages} 頁 · ${posts} 篇獨立貼文 · ${detail}`,
      en:`IG Post Listing · ${pages} ${pages===1?'page':'pages'} · ${posts} unique ${posts===1?'post':'posts'} · ${detail}`,
      ja:`IG 投稿一覧 · ${pages} ページ · 重複を除く ${posts} 件 · ${detail}`
    }),'hint'));
  }
  if(report.igScopes){
    const names={
      reels:{'zh-Hant':'Reels',en:'Reels',ja:'リール'},
      story:{'zh-Hant':'Stories',en:'Stories',ja:'ストーリーズ'},
      highlight:{'zh-Hant':'精選',en:'Highlights',ja:'ハイライト'}
    };
    const stops=pick({
      'zh-Hant':{end:'已讀取','caught-up':'已接續至上次備份','date-cutoff':'已達設定起始日期','no-progress':'清單無新項目','invalid-cursor':'下一頁游標無效或重複',stopped:'已停止',probe:'僅核對一頁'},
      en:{end:'Fetched','caught-up':'Caught up to previous backup','date-cutoff':'Reached start date','no-progress':'No new items','invalid-cursor':'Next page cursor invalid or repeated',stopped:'Stopped',probe:'Checked first page only'},
      ja:{end:'取得済み','caught-up':'前回のバックアップまで確認済み','date-cutoff':'開始日に到達','no-progress':'新しい項目がない','invalid-cursor':'次のページを特定できません',stopped:'停止しました',probe:'確認のみ'}
    });
    const parts=Object.entries(report.igScopes).map(([scope,scan])=>{
      const label=names[scope]?pick(names[scope]):scope;
      const count=scan.posts||0;
      const detail=(stops[scan.stop]||reasonText(scan.stop))+igScanNotes(scan);
      return pick({
        'zh-Hant':`${label} ${count} 項 · ${detail}`,
        en:`${label} ${count} ${count===1?'item':'items'} · ${detail}`,
        ja:`${label} ${count}件 · ${detail}`
      });
    });
    if(parts.length)panel.append(element('p',parts.join(' · '),'hint'));
  }
  if(report.listingInterrupted)panel.append(element('p',tr(labels['listing-interrupted']),'hint'));
  if(report.unlinkedItems>0){
    panel.append(element('p',format('unlinked-items',{count:report.unlinkedItems}),'hint'));
  }else if(report.unlinkedItems==null && !report.postIssues && (report.counts?.failed||report.counts?.limited)){
    panel.append(element('p',tr('本次結果沒有原文連結記錄。'),'hint'));
  }
  const list=renderPostIssues(report,onlyVideoQuality);
  if(list)panel.append(list);
  return panel;
}
function clearCooldownTimer(){
  if(cooldownTimer){clearInterval(cooldownTimer);cooldownTimer=null;}
}
function updateCooldownDisplay(now=Date.now()){
  const j=state.job;
  const countdownEl=$('job-countdown');
  const secondaryEl=$('job-cooldown');
  if(j && !j.stopping && j.phase==='cooldown'){
    const suffix=cooldownCountdownSuffix(jobCooldownUntil(j),Boolean(j.paused),now);
    if(countdownEl){
      countdownEl.textContent=suffix;
      countdownEl.hidden=!suffix;
    }
  }else if(countdownEl){
    countdownEl.textContent='';
    countdownEl.hidden=true;
  }
  if(secondaryEl){
    const text=secondaryCooldownText(j,now);
    secondaryEl.textContent=text;
    secondaryEl.hidden=!text;
  }
  const reportCooldown=$('report-x-cooldown');
  if(reportCooldown && reportCooldown.dataset.until){
    reportCooldown.textContent=cooldownReportMessage(
      reportCooldown.dataset.until,
      reportCooldown.dataset.span||'',
      isAccountCooldownPaused(reportCooldown.dataset.accountKey),
      now
    );
  }
}
function renderTargets(){
  const busy=isBusy();
  renderBackupForm();
  $('root').textContent=state.root||'';
  $('settings-root').textContent=state.root||'';
  for(const name of ['add','change-root','settings-folder','choose-library'])$(name).disabled=busy;
  $('update-all').disabled=busy||!state.accounts.length;
  for(const b of document.querySelectorAll('[data-platform]'))b.setAttribute('aria-pressed',String(b.dataset.platform===platformFilter));
  const deleting=state.operation?.kind==='deleting'||deletingPosts;
  $('job').hidden=!state.job&&!deleting;
  $('pause').hidden=$('stop').hidden=!state.job;
  if(state.job){
    const j=state.job;
    const activeCooldownUntil=jobCooldownUntil(j);
    const hasActiveCooldown=!j.stopping&&Number.isFinite(Date.parse(activeCooldownUntil));
    const nextStatus=jobStatusLabel(j);
    if($('job-status').textContent!==nextStatus)$('job-status').textContent=nextStatus;
    updateCooldownDisplay();
    if(hasActiveCooldown){
      if(!cooldownTimer){
        cooldownTimer=setInterval(()=>{
          const current=state.job;
          if(!current||current.stopping||!Number.isFinite(Date.parse(jobCooldownUntil(current)))){
            clearCooldownTimer();
            updateCooldownDisplay();
            return;
          }
          updateCooldownDisplay();
        },1000);
      }
    }else{
      clearCooldownTimer();
    }
    const activeHandles=(j.activeKeys?.length?j.activeKeys:(j.active?[j.active]:[]))
      .map(key=>state.accounts.find(a=>a.key===key)?.handle).filter(Boolean);
    $('job-account').textContent=activeHandles.join(' · ');
    $('pause').textContent=tr(j.paused?'繼續更新':'暫停');
    $('pause').disabled=j.stopping;
    $('stop').disabled=j.stopping;
  }else{
    clearCooldownTimer();
    updateCooldownDisplay();
    $('job-account').textContent='';
    $('job-status').textContent=deleting?tr(labels.deleting):'';
  }
  const list=state.accounts.filter(a=>!platformFilter||platformFilter===a.platform);
  const signature=JSON.stringify({lang:state.lang,busy,platformFilter,reportKey,login:state.login,accounts:list});
  if(signature===lastTargetsSignature)return;
  lastTargetsSignature=signature;
  const focus=captureActionFocus($('targets'));
  const rows=list.map((a,index)=>{
    const r=a.result;
    const isExpanded=a.key===reportKey&&Boolean(r);
    const row=element('div',undefined,'panel account-row'+(isExpanded?' is-selected':''));
    row.dataset.focusRow=a.key;
    const name=element('div');
    const title=element('strong');
    title.append(element('span',a.platform,'badge'),document.createTextNode('@'+a.handle));
    const viewButton=btn('查看結果',()=>{
      const opening=reportKey!==a.key;
      reportKey=opening?a.key:null;
      renderTargets();
      if(opening)$('report')?.focus();
      else $('targets').children[index]?.querySelector('[aria-expanded]')?.focus();
    },{className:'quiet',disabled:!r,actionId:'view'});
    viewButton.setAttribute('aria-expanded',String(isExpanded));
    const links=element('div',undefined,'actions');
    links.append(btn('範圍設定',()=>edit(a),{className:'quiet',disabled:busy,actionId:'edit'}),
      viewButton,
      btn('移出清單',()=>remove(a),{className:'quiet',disabled:busy,actionId:'remove'}));
    const startDate=displayDate(a.since);
    const range=a.until ? startDate+' – '+displayDate(a.until)
      : startDate ? pick({'zh-Hant':startDate+' 起',en:'From '+startDate,ja:startDate+' 以降'})
      : tr('全部可取得內容');
    name.append(title,element('div',range,'hint'),links);
    const times=element('div');
    times.append(element('div',tr('最近嘗試')+' '+date(r?.attempt),'hint'),element('div',tr('最近成功')+' '+date(r?.success),'hint'));
    const result=element('div');
    const phase=r?.rangeChanged?undefined:r?.phase;
    const outcome=accountOutcome(r);
    result.append(element('strong',outcome.title,['partial','failed'].includes(phase)?'warning':phase==='complete'?'success':''));
    for(const note of outcome.notes)result.append(element('div',note,'hint'));
    if(r?.reasons?.includes('access')){
      const loginState=state.login?.[a.platform];
      const loginDisabled=a.platform==='X' ? (busy||loginState==='checking') : (loginState==='waiting'||loginState==='checking');
      result.append(btn(loginLabel(a.platform),()=>a.platform==='X'?openActionDialog('x-paste-dialog',$('targets')):action('login',a.platform),{className:'quiet',disabled:loginDisabled,actionId:'login'}));
    }
    const ops=element('div',undefined,'actions');
    const updateButton=btn('更新',()=>action('start',a.key,false),{disabled:busy,actionId:'update'});
    const retryButton=btn('只補缺漏',()=>action('start',a.key,true),{disabled:busy||!a.canRetry,actionId:'retry'});
    updateButton.dataset.accountUpdate=a.key;
    retryButton.dataset.accountRetry=a.key;
    retryButton.title=tr(a.canRetry?labels.retryMissingHint:labels['no-retry-items']);
    ops.append(updateButton,retryButton);
    row.append(name,times,result,ops);
    if(isExpanded)row.append(renderAccountReport(a));
    return row;
  });
  $('targets').replaceChildren(...(rows.length?rows:[element('p',tr('尚未有備份帳戶。請按「新增備份帳戶」開始。'),'panel')]));
  restoreActionFocus($('targets'),focus);
}
function renderSettings(){
  const busy=isBusy();
  const signature=JSON.stringify({lang:state.lang,busy,login:state.login});
  if(signature===lastLoginsSignature)return;
  lastLoginsSignature=signature;
  const focus=captureActionFocus($('logins'));
  const rows=Object.entries(state.login||{}).map(([platform,status])=>{
    const section=element('section');
    section.dataset.focusRow=platform;
    const ops=element('div',undefined,'actions');
    if(platform==='X'){
      ops.append(btn('貼上 X 登入資料',()=>openActionDialog('x-paste-dialog',$('logins')),{disabled:busy||status==='checking',actionId:'login'}));
    }else{
      ops.append(btn(loginLabel(platform),()=>action('login',platform),{disabled:status==='waiting'||status==='checking',actionId:'login'}));
    }
    ops.append(btn('重新檢查',()=>action('check-login',platform),{actionId:'check',disabled:(status==='anonymous' && platform!=='TikTok') || ['waiting','checking'].includes(status)}),
      btn('清除登入資料',()=>action('clear-login',platform),{actionId:'clear',disabled:busy||status==='anonymous'}));
    section.append(element('h3',platform),element('p',tr(loginCopy[status]||loginCopy.unverified),loginClass(status)));
    section.append(ops);
    return section;
  });
  $('logins').replaceChildren(...rows);
  restoreActionFocus($('logins'),focus);
}
async function refresh(){
  const seq=++stateSequence;
  const next=await call('state');
  if(seq!==stateSequence)return;
  const before=state;
  state=next;
  ({tr,pick,format,jobStatusLabel,jobCooldownUntil,secondaryCooldownText,cooldownReportMessage,
    cooldownCountdownSuffix,isAccountCooldownPaused}=createTranslator(state.lang,state));
  const unsaved=state.operation?.kind==='storage-error';
  $('save-warning').hidden=!unsaved && !state.interrupted;
  $('save-message').textContent=tr(labels[unsaved?'save-failed':'interrupted']);
  $('retry-save').hidden=!unsaved;
  const previousRoot=before.library;
  if(before.job?.retry && !state.job && state.accounts.some(a=>
    a.result?.reason==='no-retry-items' && before.job.activeKeys.includes(a.key)))notice(labels['no-retry-items']);
  if(previousRoot!==state.library || Boolean(before.job)&&!state.job ||
    before.operation?.kind==='storage-error' && !unsaved)libraryDirty=true;
  if(state.job || previousRoot!==state.library)cancelConfirmation();
  if(state.job&&selectingPosts){
    exitSelectionMode();
    syncAllVisibleCards();
  }
  renderTargets();
  renderSettings();
  renderLibrarySelectionControls();
  if($('post-dialog').open){
    const updateButton=$('post').querySelector('[data-post-update]');
    if(updateButton)updateButton.disabled=isBusy();
    const deleteButton=$('post').querySelector('[data-post-delete]');
    if(deleteButton)deleteButton.disabled=isBusy();
  }
  if(state.lang!==before.lang){
    renderStatic();
    renderLibraryAccounts();
    if(tab==='library')paintLibrary();
    if($('post-dialog').open)renderPost();
    if(pendingDelete)renderConfirmation();
  }
  if(tab==='library'&&libraryDirty)loadLibrary();
}
function renderForm(){
  for(const button of document.querySelectorAll('#form-platform button')){
    button.setAttribute('aria-pressed',String(button.dataset.value===formPlatform));
    button.disabled=Boolean(editing);
  }
  const range=$('account-form').elements.range.value;
  const hasStart=range!=='all',hasEnd=range==='between';
  $('backup-dates').hidden=!hasStart;
  $('since-field').hidden=!hasStart;$('until-field').hidden=!hasEnd;
  for(const [id,enabled] of [['since',hasStart],['until',hasEnd]]){
    $(id).disabled=!enabled;
    $(id).required=enabled;
    $(id+'-field').querySelector('button').disabled=!enabled;
  }
  $('since-hint').hidden=range!=='since';$('between-hint').hidden=!hasEnd;
  const scope=pick({
    'zh-Hant':{
      X:'備份本人發出的貼文、回覆、圖片、影片與 ALT。',
      IG:'備份可取得的貼文、Reels、Stories 與精選。',
      TikTok:'備份影片與相片貼文。'
    },
    en:{
      X:'Backs up posts, replies, images, videos, and ALT text published by this account.',
      IG:'Backs up available posts, Reels, Stories, and Highlights.',
      TikTok:'Backs up video and photo posts.'
    },
    ja:{
      X:'対象本人の投稿と返信、画像、動画、ALT を保存します。',
      IG:'投稿、リール、ストーリーズ、ハイライトを取得します。',
      TikTok:'投稿された動画と画像を取得します。'
    }
  });
  $('scope').textContent=scope[formPlatform];
}
function edit(a){
  editing=a||null;formPlatform=a?.platform||'X';
  $('form-title').textContent=tr(a?'範圍設定':'新增備份帳戶');
  $('handle').value=a?.handle||'';$('handle').readOnly=Boolean(a);
  $('account-form').elements.range.value=a?.until?'between':a?.since?'since':'all';
  $('since').value=displayDate(a?.since);$('until').value=displayDate(a?.until);
  $('since').removeAttribute('aria-invalid');$('until').removeAttribute('aria-invalid');
  $('form-error').hidden=true;
  $('account-date-hint').hidden=true;
  renderForm();openActionDialog('account-dialog',$('targets'));
}
function remove(a){
  removeKey=a.key;$('remove-name').textContent=a.platform+' · @'+a.handle;
  openActionDialog('remove-dialog',$('targets'));
}
const accountKey=post=>JSON.stringify([post.platform,post.accountId||post.account.toLowerCase()]);
const isIgStory=post=>post.platform==='IG'&&(post.kind==='story'||/^https:\/\/(?:www\.)?instagram\.com\/stories\//i.test(post.url||''));
function renderLibraryAccounts(){
  const platform=$('library-platform').value;
  const control=$('library-account');
  const previous=control.value;
  const accounts=new Map();
  for(const post of libraryAccounts){
    if(platform&&post.platform!==platform)continue;
    const key=accountKey(post);
    if(!accounts.has(key))accounts.set(key,post);
  }
  const entries=[...accounts].map(([key,post])=>({
    key,post,label:(platform?'':post.platform+' · ')+'@'+post.account
  })).sort((a,b)=>a.label.localeCompare(b.label)||a.key.localeCompare(b.key));
  const duplicates=new Set(entries.filter((entry,index)=>entry.label===entries[index-1]?.label).map(entry=>entry.label));
  const options=entries.map(({key,post,label})=>new Option(
    duplicates.has(label)?label+' ('+post.accountId+')':label,key
  ));
  control.replaceChildren(new Option(tr('全部帳號'),''),...options);
  control.value=accounts.has(previous)?previous:'';
}

function exitSelectionMode(){
  selectingPosts=false;
  selectMatching=false;
  selectedPostIds.clear();
  lastSelectedPostId=null;
}

function syncCardSelection(card,postId){
  const active=selectingPosts&&libraryStatus==='ready';
  const chosen=active&&Boolean(postId)&&chosenId(postId);
  card.classList.toggle('is-selected',chosen);
  if(active)card.setAttribute('aria-pressed',String(chosen));
  else card.removeAttribute('aria-pressed');
  let mark=card.querySelector('.post-card-check');
  if(active){
    if(!mark){
      mark=element('span','','post-card-check');
      mark.setAttribute('aria-hidden','true');
      card.prepend(mark);
    }
    mark.textContent=chosen?'✓':'';
  }else if(mark){
    mark.remove();
  }
}

function syncAllVisibleCards(){
  const grid=$('library-grid');
  grid.classList.toggle('is-selecting',selectingPosts&&libraryStatus==='ready');
  for(const card of grid.children)syncCardSelection(card,card.dataset.postId);
}

function renderLibrarySelectionControls(){
  const ready=libraryStatus==='ready';
  const busy=isBusy();
  const toggle=$('toggle-select-posts');
  toggle.setAttribute('aria-pressed',String(selectingPosts));
  toggle.disabled=busy||!ready||!libraryAccounts.length;
  const active=selectingPosts&&ready;
  $('library-selection-bar').hidden=!active;
  $('library-grid').classList.toggle('is-selecting',active);
  const count=selectedCount();
  const formatted=libraryNumber.format(count);
  $('library-selected-count').textContent=pick({
    'zh-Hant':'已選取 '+formatted+' 篇貼文',
    en:formatted+' selected',
    ja:formatted+' 件選択中'
  });
  $('select-all-posts').disabled=deletingPosts||!queryId||!totalMatches||count>=totalMatches;
  $('clear-selected-posts').disabled=deletingPosts||!count;
  $('delete-selected-posts').textContent=count
    ? pick({'zh-Hant':'刪除已選取 ('+formatted+')',en:'Delete Selected ('+formatted+')',ja:'選択を削除 ('+formatted+')'})
    : tr('刪除已選取');
  $('delete-selected-posts').disabled=!count||busy||!queryId;
  $('cancel-select-posts').disabled=deletingPosts;
}

function togglePostSelection(post,range=false){
  const id=post?.exportId;
  if(!id||deletingPosts)return;
  const shouldSelect=!selectedPostIds.has(id);
  if(range&&lastSelectedPostId){
    const fromIndex=matchingPosts.findIndex(item=>item.exportId===lastSelectedPostId);
    const toIndex=matchingPosts.findIndex(item=>item.exportId===id);
    if(fromIndex>=0&&toIndex>=0){
      const [start,end]=fromIndex<toIndex?[fromIndex,toIndex]:[toIndex,fromIndex];
      for(let i=start;i<=end;i++){
        const targetId=matchingPosts[i].exportId;
        if(!targetId)continue;
        if(shouldSelect)selectedPostIds.add(targetId);
        else selectedPostIds.delete(targetId);
      }
    }else if(shouldSelect)selectedPostIds.add(id);
    else selectedPostIds.delete(id);
  }else if(shouldSelect){
    selectedPostIds.add(id);
  }else{
    selectedPostIds.delete(id);
  }
  lastSelectedPostId=id;
  syncAllVisibleCards();
  renderLibrarySelectionControls();
}

function revokeReceipt(receipt){
  if(receipt)void call('library-cancel-selection',receipt).catch(()=>notice(labels['selection-expired'],true));
}
function cancelConfirmation(){
  if(deletingPosts)return;
  confirmationSequence++;
  const {receipt,trigger}=pendingDelete||{};
  pendingDelete=null;
  revokeReceipt(receipt);
  if($('delete-posts-dialog').open)$('delete-posts-dialog').close();
  if(trigger?.isConnected && !trigger.disabled && document.activeElement===document.body)
    trigger.focus({preventScroll:true});
}

async function confirmDeletePosts(posts,fromDetail=false){
  if(isBusy() || !queryId || pendingDelete)return;
  const seq=++confirmationSequence;
  const count=fromDetail?1:selectedCount();
  if(!count)return;
  const selection=selectMatching && !fromDetail
    ? {mode:'matching',excludedIds:[...selectedPostIds]}
    : {mode:'explicit',ids:fromDetail?[posts[0].exportId]:[...selectedPostIds]};
  let receipt;
  try{
    receipt=await call('library-selection',{...selection,generation,queryId,count});
    if(seq!==confirmationSequence)return revokeReceipt(receipt);
    if(receipt.generation!==generation || receipt.queryId!==queryId || isBusy())throw Error('selection-expired');
    pendingDelete={receipt,fromDetail,trigger:fromDetail?$('post').querySelector('[data-post-delete]'):$('delete-selected-posts')};
    renderConfirmation();
    $('delete-posts-dialog').showModal();
    $('delete-posts-cancel').focus();
  }catch{
    if(pendingDelete?.receipt===receipt)pendingDelete=null;
    revokeReceipt(receipt);
    notice(labels['selection-expired'],true);
  }
}
function renderConfirmation(){
  const {count,single}=pendingDelete.receipt;
  const formatted=libraryNumber.format(count);
  $('delete-posts-title').textContent=count===1
    ? tr('將此篇貼文移至垃圾桶？')
    : pick({
      'zh-Hant':'將已選取的 '+formatted+' 篇貼文移至垃圾桶？',
      en:'Move '+formatted+' selected posts to Trash?',
      ja:'選択した '+formatted+' 件の投稿をゴミ箱に移動しますか？'
    });
  if(count===1){
    const post=single;
    const when=post.archiveDay?date(post.date,true):tr('無日期');
    $('delete-posts-target').textContent=post.platform+' · @'+post.account+' · '+when;
  }else{
    $('delete-posts-target').textContent=pick({
      'zh-Hant':'已選取 '+formatted+' 篇貼文。',
      en:formatted+' posts selected.',
      ja:formatted+' 件の投稿が選択されています。'
    });
  }
  $('delete-posts-confirm').disabled=deletingPosts;
  $('delete-posts-cancel').disabled=deletingPosts;
}

async function executeDeletePosts(){
  if(!pendingDelete||isBusy())return;
  const {receipt,fromDetail}=pendingDelete;
  deletingPosts=true;
  renderTargets();
  $('delete-posts-confirm').disabled=true;
  $('delete-posts-cancel').disabled=true;
  renderLibrarySelectionControls();
  try{
    const result=await call('delete-posts',receipt);
    const removed=new Set([...(result.deleted||[]),...(result.missing||[])]);
    $('delete-posts-dialog').close();
    if(fromDetail && selected && removed.has(selected.exportId)){
      postTrigger=null;
      $('post-dialog').close();
    }
    if(!result.failed.length && !result.unprocessed)exitSelectionMode();
    else{
      selectMatching=false;
      selectedPostIds=new Set(result.failed.map(item=>item.id));
    }
    const filters=libraryFiltersValue();
    const page=await call('library-query',{generation,filters,retain:[...selectedPostIds],includeAccounts:true});
    libraryAccounts=page.accounts;
    renderLibraryAccounts();
    if(filters.account!==$('library-account').value)await renderLibrary();
    else installPage(page);
    const deletedCount=(result.deleted||[]).length;
    const missingCount=(result.missing||[]).length;
    const failedCount=(result.failed||[]).length;
    if(result.unprocessed)notice(labels['deletion-incomplete'],true);
    else if(failedCount){
      const detail=deletedCount
        ? pick({
          'zh-Hant':'已將 '+libraryNumber.format(deletedCount)+' 篇貼文移至垃圾桶，另有 '+libraryNumber.format(failedCount)+' 篇未能刪除。請檢查儲存位置權限或磁碟狀態。',
          en:'Moved '+libraryNumber.format(deletedCount)+' posts to Trash; '+libraryNumber.format(failedCount)+' could not be deleted. Check storage permissions or drive status.',
          ja:libraryNumber.format(deletedCount)+' 件をゴミ箱に移動しましたが、'+libraryNumber.format(failedCount)+' 件を削除できませんでした。保存先の権限やドライブ状態をご確認ください。'
        })
        : tr('未能將貼文移至垃圾桶，請檢查儲存位置權限或磁碟狀態。');
      notice(result.failed.some(item=>item.reason==='archive-changed')?labels['archive-changed']:detail,true);
    }else if(deletedCount){
      notice(pick({
        'zh-Hant':'已將 '+libraryNumber.format(deletedCount)+' 篇貼文移至垃圾桶。',
        en:deletedCount===1?'Moved 1 post to Trash.':'Moved '+libraryNumber.format(deletedCount)+' posts to Trash.',
        ja:libraryNumber.format(deletedCount)+' 件の投稿をゴミ箱に移動しました。'
      }));
    }else if(missingCount){
      notice(tr('貼文資料夾已不存在，已從列表移除。'));
    }
  }catch(error){
    revokeReceipt(receipt);
    if(error.message?.includes('storage'))libraryDirty=true;
    $('delete-posts-dialog').close();
    const detail=error.message||'';
    notice(detail.includes('selection-expired')?labels['selection-expired']:detail.includes('busy-deleting')?labels['busy-deleting']:detail.includes('busy')?'請等待目前的備份完成後，再試一次。'
      :detail.includes('storage')?'儲存位置不可用，請重新連接或更改位置。'
      :'未能將貼文移至垃圾桶，請檢查儲存位置權限或磁碟狀態。',true);
  }finally{
    deletingPosts=false;
    pendingDelete=null;
    await refresh().catch(()=>renderTargets());
    $('delete-posts-confirm').disabled=false;
    $('delete-posts-cancel').disabled=false;
    renderLibrarySelectionControls();
    if($('post-dialog').open){
      const deleteButton=$('post').querySelector('[data-post-delete]');
      if(deleteButton)deleteButton.disabled=isBusy();
    }
  }
}

function libraryCard(post){
  const card=element('button',undefined,'post-card');
  card.type='button';
  if(post.exportId)card.dataset.postId=post.exportId;
  card.onclick=event=>{
    if(selectingPosts){
      togglePostSelection(post,event.shiftKey);
      return;
    }
    openDetail(post,card);
  };

  const {story,mediaTypes:types,preview}=post;
  const badges=element('span',undefined,'post-card-badges');
  if(story)badges.append(element('span',tr('Story'),'post-card-badge post-card-story'));
  for(const type of types)badges.append(element('span',tr(libraryTypes[type]),'post-card-badge'));
  if(post.hasAlt)badges.append(element('span','ALT','post-card-badge post-card-alt'));
  for(const message of window.snsText.cardIssueLabels(post))
    badges.append(element('span',tr(message),'post-card-badge post-card-warning'));

  if(types.length){
    const cover=element('span',undefined,'post-card-cover');
    const placeholder=element('span',undefined,'post-card-placeholder');
    placeholder.setAttribute('aria-hidden','true');
    cover.append(placeholder);
    if(preview){
      const media=element(preview.type==='video'?'video':'img');
      media.setAttribute('aria-hidden','true');
      media.onerror=()=>media.remove();
      if(preview.type==='video'){
        media.preload='metadata';
        media.muted=true;
        media.dataset.preview=preview.href;
        videoPreviews.observe(media);
      }else{
        media.loading='lazy';
        media.decoding='async';
        media.alt='';
        media.src=preview.href;
      }
      cover.append(media);
    }
    if((preview?.type||types[0])==='video'){
      const play=element('span','▶','post-card-play');
      play.setAttribute('aria-hidden','true');
      cover.append(play);
    }
    cover.append(badges);
    card.append(cover);
  }else{
    card.classList.add('post-card-text');
    if(post.textOnly&&!story)badges.prepend(element('span',tr('純文字'),'post-card-type'));
    card.append(badges);
  }
  const text=element('span',post.textPreview||tr('無貼文文字'),'post-card-summary');
  const meta=element('span',undefined,'post-card-meta');
  const account=element('span',post.platform+' · @'+post.account);
  if(story && post.highlightTitles.length)account.append(' · '+post.highlightTitles.join(' / '));
  const published=element('time',post.archiveDay?date(post.date,true):tr('無日期'));
  if(post.archiveDay)published.dateTime=new Date(post.timestamp).toISOString();
  meta.append(account,published);
  card.append(text,meta);
  syncCardSelection(card,post.exportId);
  return card;
}

function libraryFiltersValue(){
  const from=readDate($('from')),to=readDate($('to'));
  invalidOrder=Boolean(from&&to&&from>to);
  invalidDate=from===null||to===null;
  $('from').setAttribute('aria-invalid',String(from===null));
  $('to').setAttribute('aria-invalid',String(to===null||invalidOrder));
  return {platform:$('library-platform').value,account:$('library-account').value,
    from,to,query:$('search').value,alt:$('has-alt').checked,invalid:invalidDate||invalidOrder,
    types:Object.keys(libraryTypes).filter(type=>$('library-'+type).checked),oldest:$('library-sort').value==='oldest'};
}
function installPage(page){
  queryId=page.queryId;
  matchingPosts=page.records;
  totalMatches=page.total;
  selectedPostIds=new Set(page.retained);
  if(!selectedPostIds.has(lastSelectedPostId))lastSelectedPostId=null;
  paintLibrary();
}
async function appendLibraryCards(){
  if(loadingPage || !queryId || visiblePosts>=totalMatches)return;
  const current=queries.start();
  loadingPage=true;
  $('library-grid').setAttribute('aria-busy','true');
  try{
    const page=await call('library-query',{generation,queryId,offset:visiblePosts,limit:libraryBatchSize});
    if(!current() || generation!==page.generation || queryId!==page.queryId)return;
    matchingPosts.push(...page.records);
    $('library-grid').append(...page.records.map(libraryCard));
    visiblePosts=matchingPosts.length;
    $('library-more').hidden=visiblePosts>=totalMatches;
  }catch{if(current())notice(labels['selection-expired'],true);}
  finally{
    if(current()){
      loadingPage=false;
      $('library-grid').setAttribute('aria-busy','false');
    }
  }
}
async function renderLibrary(){
  cancelConfirmation();
  const current=queries.start();
  queryId=null;loadingPage=false;
  details.cancel();
  if(selectMatching){selectMatching=false;selectedPostIds.clear();}
  if(libraryStatus!=='ready')return paintLibrary();
  $('library-grid').setAttribute('aria-busy','true');
  renderLibrarySelectionControls();
  try{
    const page=await call('library-query',{generation,filters:libraryFiltersValue(),retain:[...selectedPostIds]});
    if(current() && page.generation===generation)installPage(page);
  }catch{
    if(current()){libraryStatus='error';paintLibrary();}
  }
}
function paintLibrary(){
  const focus=document.activeElement?.dataset?.postId;
  const trigger=postTrigger?.dataset?.postId;
  const grid=$('library-grid');
  renderedLibraryLanguage=state.lang;
  videoPreviews.disconnect();
  grid.replaceChildren();
  grid.setAttribute('aria-busy',String(libraryStatus==='loading'||loadingPage));
  $('library-more').hidden=true;
  $('library-empty').hidden=true;
  const warning=$('library-issues');
  warning.hidden=libraryStatus==='loading' || !Object.values(libraryIssues).some(Boolean);
  warning.textContent=warning.hidden?'':format('library-issues',libraryIssues);
  if(libraryStatus!=='ready'){
    const message=libraryStatus==='error'?'儲存位置不可用，請重新連接或更改位置。':'正在掃描備份資料夾…';
    $('library-result').textContent=tr(message);
    renderLibrarySelectionControls();
    return;
  }
  const total=libraryNumber.format(totalMatches);
  $('library-result').textContent=pick({
    'zh-Hant':'共 '+total+' 篇貼文',en:total+(totalMatches===1?' post':' posts'),ja:'全 '+total+' 件'
  });
  if(!totalMatches && (libraryAccounts.length || warning.hidden || invalidDate || invalidOrder)){
    const message=invalidDate?invalidDateText:invalidOrder?'結束日期須等於或晚於開始日期。':
      libraryAccounts.length?'找不到符合條件的貼文。請嘗試更改篩選條件。':'尚無已下載貼文。';
    $('library-empty').textContent=tr(message);
    $('library-empty').hidden=false;
  }
  const cards=matchingPosts.map(libraryCard);
  grid.append(...cards);
  visiblePosts=matchingPosts.length;
  $('library-more').hidden=visiblePosts>=totalMatches;
  if(trigger)postTrigger=cards.find(card=>card.dataset.postId===trigger);
  if(focus && !document.querySelector('dialog[open]'))cards.find(card=>card.dataset.postId===focus)?.focus({preventScroll:true});
  renderLibrarySelectionControls();
}
async function openDetail(post,card,index=-1){
  const current=details.start();
  try{
    const data=await call('library-detail',{generation,exportId:post.exportId,version:index});
    if(!current())return;
    selected={...data.current,versions:data.versionSummaries,content:data.selectedVersion};
    version=index;postTrigger=card;
    renderPost();
    const dialog=$('post-dialog');
    if(!dialog.open)dialog.showModal();
    else $('post').querySelector('select')?.focus({preventScroll:true});
    $('post').scrollTop=0;
  }catch{
    if(!current())return;
    const select=$('post').querySelector('select');
    if(select)select.value=String(version);
    notice(labels['library-detail-failed'],true);
  }
}
function renderPost(){
  const view=$('post');
  if(!selected)return;
  const post=selected,content=post.content;
  const heading=element('div',undefined,'heading');
  const info=element('div');
  const title=element('h2','@'+post.account+' · '+date(post.date,true));
  title.id='post-title';
  const story=isIgStory(post);
  const highlights=story?[...new Set((post.memberships||[]).map(item=>item?.title?.trim()).filter(Boolean))]:[];
  info.append(element('div',[post.platform,post.account,post.archiveDay,story?tr('Story'):'',...highlights].filter(Boolean).join(' / '),'hint'),title);
  heading.append(info);
  if(post.versions.length){
    const select=element('select');select.setAttribute('aria-label',tr('查看舊版本'));
    for(const [i,v] of [post,...post.versions].entries())select.append(new Option(tr(i?'舊版本':'最新版本')+' '+date(v.observed,true),String(i-1)));
    select.value=String(version);
    select.onchange=()=>openDetail(post,postTrigger,Number(select.value));
    heading.append(select);
  }
  const ops=element('div',undefined,'actions post-actions');
  if(post.url)ops.append(btn('原文連結',()=>action('source',post.url),{className:'quiet'}));
  ops.append(btn('開啟資料夾',()=>action('reveal',post.exportId),{className:'quiet'}));
  if(post.exportId)ops.append(btn('另存整篇',()=>action('copy',post.exportId,true),{className:'quiet'}));
  if(post.exportId){
    const deleteButton=btn('刪除貼文',()=>confirmDeletePosts([post],true),{
      className:'danger post-delete-button',
      disabled:isBusy()
    });
    deleteButton.dataset.postDelete='true';
    ops.append(deleteButton);
  }
  view.replaceChildren(heading,ops,element('h3',tr('貼文文字')),element('div',content.text||'','post-body'));
  if(version===-1&&(post.missing||post.contentMissing||content.media.some(m=>!m.available||m.error||m.upgradeError))){
    const message=post.contentMissing && content.text?labels['content-unverified']:
      content.media.some(m=>m.upgradeError)?labels['quality-upgrade-failed']:
      content.media.some(m=>m.integrity==='unverified')?labels['media-unverified']:
      content.media.some(m=>m.integrity==='invalid')?labels['media-invalid']:'媒體缺失或未下載';
    view.append(element('p',tr(message),'warning'));
    const account=state.accounts.find(a=>a.platform===post.platform&&(a.accountId
      ? a.accountId===post.accountId
      : a.handle.toLowerCase()===post.account.toLowerCase()));
    if(account){
      const updateBtn=btn('更新',()=>action('start',account.key,false),{disabled:isBusy()});
      updateBtn.dataset.postUpdate='true';
      view.append(updateBtn);
    }
  }
  for(const item of content.media){
    const figure=element('figure');
    if(item.available){
      const media=element(item.type==='video'?'video':'img');
      media.src=item.href;
      if(item.type==='video'){media.controls=true;media.preload='metadata';}
      else {media.loading='lazy';media.alt=item.alt||'';}
      media.onerror=()=>media.replaceWith(element('p',tr('媒體缺失或未下載'),'warning'));
      figure.append(media);
    }else figure.append(element('p',tr('媒體缺失或未下載'),'warning'));
    const caption=element('figcaption');
    if(item.width&&item.height)caption.append(element('div',item.width+' × '+item.height,'hint'));
    if(item.file&&item.quality!=='best')caption.append(element('p',tr(labels[item.qualityIssue]||'最高畫質未能確認'),'warning'));
    if(post.platform==='X'&&item.type==='image'&&item.altState==='present')caption.append(element('strong','ALT'),element('div',item.alt,'alt'),
      btn('複製 ALT',()=>call('copy-text',item.alt).then(()=>notice('已完成操作。')).catch(()=>notice('操作未能完成，請檢查設定後再試。',true)),{className:'quiet'}));
    if(item.available)caption.append(btn('另存原檔',()=>action('copy',new URL(item.href).pathname.slice(1),false),{className:'quiet'}));
    figure.append(caption);view.append(figure);
  }
}
async function loadLibrary(){
  cancelConfirmation();
  const seq=++loadSequence;
  libraryDirty=false;
  libraryStatus='loading';
  exitSelectionMode();
  renderLibrary();
  try {
    const data=await call('library');
    if(seq!==loadSequence)return;
    $('library-path').textContent=data.root;
    if(data.stale){libraryDirty=true;return;}
    generation=data.generation;
    libraryIssues=data.issues||{};
    libraryAccounts=data.accounts||[];
    libraryStatus=data.unavailable?'error':'ready';
    renderLibraryAccounts();
    const filters=libraryFiltersValue();
    if(!data.unavailable && !filters.platform && !filters.account && !filters.query && !filters.from && !filters.to &&
      !filters.alt && !filters.invalid && !filters.oldest && filters.types.length===4)installPage(data);
    else await renderLibrary();
  }catch{
    if(seq!==loadSequence)return;
    libraryIssues={};libraryAccounts=[];libraryStatus='error';
    paintLibrary();
  }
  if(selected && $('post-dialog').open)$('post-dialog').close();
}

for(const control of document.querySelectorAll('.date-control')){
  const input=control.querySelector('input');
  const template=document.importNode($('date-picker-template').content,true);
  const button=template.querySelector('button');
  const picker=template.querySelector('input');
  const hint=$(control.closest('#account-form')?'account-date-hint':'library-date-hint');
  input.addEventListener('input',()=>{hint.hidden=true;});
  picker.id=input.id+'-picker';
  button.onclick=()=>{
    picker.value=readDate(input)||'';
    hint.hidden=true;
    try{picker.showPicker();}
    catch{
      hint.hidden=false;
      input.focus();
    }
  };
  picker.oninput=event=>{
    event.stopPropagation();
    input.value=displayDate(picker.value);
    input.dispatchEvent(new Event('input',{bubbles:true}));
  };
  control.append(template);
}
for(const button of document.querySelectorAll('[data-tab]'))button.onclick=()=>show(button.dataset.tab);
for(const button of document.querySelectorAll('[data-platform]'))button.onclick=()=>{platformFilter=button.dataset.platform;renderTargets();};
for(const button of document.querySelectorAll('#form-platform button'))button.onclick=()=>{formPlatform=button.dataset.value;renderForm();};
$('account-form').addEventListener('input',event=>{
  if(event.target.matches('.date-control input[type=text]')){
    event.target.removeAttribute('aria-invalid');
    $('form-error').hidden=true;
  }
});
$('account-form').addEventListener('change',()=>{
  $('account-date-hint').hidden=true;
  $('form-error').hidden=true;
  renderForm();
});
$('account-form').onsubmit=async event=>{
  event.preventDefault();
  const since=$('since').disabled?'':readDate($('since'));
  const until=$('until').disabled?'':readDate($('until'));
  if(since===null||until===null){
    $('form-error').textContent=tr(invalidDateText);
    $('form-error').hidden=false;
    const input=$(since===null?'since':'until');
    input.setAttribute('aria-invalid','true');
    input.focus();
    return;
  }
  try{
    await call('save-account',formPlatform,$('handle').value,since||null,editing?.key,until||null);
    $('account-dialog').close();
    notice('按「更新」後才會開始備份。');
    await refresh();
  }catch(error){
    $('form-error').hidden=false;
    $('form-error').textContent=tr(error.message.includes('invalid-date-order')?'結束日期須等於或晚於開始日期。':
      error.message.includes('invalid-date')?'請選擇有效日期。':'請輸入有效的帳號或個人頁連結。');
  }
};
$('cancel-form').onclick=()=>$('account-dialog').close();
function resetXPaste(){
  $('x-paste-form').reset();
  $('x-paste-error').hidden=true;
}
function cancelXPaste(){
  if($('x-paste-submit').disabled)void call('cancel-x-check').catch(()=>notice('操作未能完成，請檢查設定後再試。',true));
  resetXPaste();
  $('x-paste-dialog').close();
}
$('x-paste-cancel').onclick=cancelXPaste;
$('x-paste-dialog').addEventListener('close',()=>{
  // A queued close event can arrive after the dialog has reopened.
  if(!$('x-paste-dialog').open)resetXPaste();
});
$('x-paste-dialog').addEventListener('cancel',event=>{
  event.preventDefault();
  cancelXPaste();
});
$('x-paste-form').onsubmit=async event=>{
  event.preventDefault();
  const submit=$('x-paste-submit');
  if(submit.disabled)return;
  const authToken=$('x-auth-token').value;
  const csrfToken=$('x-csrf-token').value;
  const errorNotice=$('x-paste-error');
  resetXPaste();
  submit.disabled=true;
  $('x-paste-form').setAttribute('aria-busy','true');
  try{
    if(authToken.length>4096 || csrfToken.length>4096)throw new Error('invalid-x-values');
    const result=await call('paste-x-login',authToken,csrfToken);
    if(result.accepted){
      resetXPaste();
      $('x-paste-dialog').close();
    }else if(result.status!=='aborted' && $('x-paste-dialog').open){
      errorNotice.textContent=tr(loginCopy[result.status] || loginCopy['candidate-unverified']);
      errorNotice.hidden=false;
    }
  }catch(error){
    const detail=error.message;
    errorNotice.textContent=tr(detail.includes('invalid-x-values')?'請分別貼上 auth_token 與 ct0 的完整 Value。':
      detail.includes('no-encryption')?'系統加密暫時不可用':
      detail.includes('busy')?'請等待目前的備份完成後，再儲存登入資料。':'未能儲存登入資料。');
    errorNotice.hidden=false;
    $('x-auth-token').focus();
  }finally{
    submit.disabled=false;
    $('x-paste-form').removeAttribute('aria-busy');
  }
};
$('add').onclick=()=>edit();
$('post-link').oninput=()=>{
  $('backup-post-error').hidden=true;
  $('post-link').removeAttribute('aria-invalid');
  renderBackupForm();
};
$('backup-post-form').onsubmit=async event=>{
  event.preventDefault();
  if($('backup-post-submit').disabled)return;
  const input=$('post-link');
  const errorNotice=$('backup-post-error');
  errorNotice.hidden=true;
  submittingPost=true;
  renderBackupForm();
  try{
    await call('backup-post',input.value);
    await refresh();
  }catch(error){
    const invalid=error.message.includes('invalid-post-link');
    errorNotice.textContent=tr(invalid?'請貼上有效的 X、Instagram 或 TikTok 貼文連結。':
      error.message.includes('busy-deleting')?labels['busy-deleting']:
      error.message.includes('busy')?'請等待目前的備份完成後，再試一次。':'操作未能完成，請檢查設定後再試。');
    errorNotice.hidden=false;
    if(invalid){input.setAttribute('aria-invalid','true');input.focus();}
  }finally{
    submittingPost=false;
    renderBackupForm();
  }
};
$('update-all').onclick=()=>action('start',null,false);
$('change-root').onclick=$('settings-folder').onclick=()=>action('folder','root');
$('retry-save').onclick=()=>action('retry-save');
$('choose-library').onclick=()=>action('folder','library');
$('reload-library').onclick=loadLibrary;
$('toggle-select-posts').onclick=()=>{
  if(isBusy()||libraryStatus!=='ready'||!libraryAccounts.length)return;
  if(selectingPosts)exitSelectionMode();
  else selectingPosts=true;
  syncAllVisibleCards();
  renderLibrarySelectionControls();
};
$('select-all-posts').onclick=()=>{
  if(!selectingPosts||deletingPosts)return;
  selectMatching=true;
  selectedPostIds.clear();
  syncAllVisibleCards();
  renderLibrarySelectionControls();
};
$('clear-selected-posts').onclick=()=>{
  if(!selectingPosts||deletingPosts)return;
  selectMatching=false;
  selectedPostIds.clear();
  lastSelectedPostId=null;
  syncAllVisibleCards();
  renderLibrarySelectionControls();
};
$('cancel-select-posts').onclick=()=>{
  if(deletingPosts)return;
  exitSelectionMode();
  syncAllVisibleCards();
  renderLibrarySelectionControls();
};
$('delete-selected-posts').onclick=()=>{
  if(!selectingPosts||deletingPosts)return;
  confirmDeletePosts(null,false);
};
$('delete-posts-cancel').onclick=cancelConfirmation;
$('delete-posts-confirm').onclick=executeDeletePosts;
$('delete-posts-dialog').addEventListener('keydown',event=>{
  if(event.key==='Enter' && (event.repeat || document.activeElement!==$('delete-posts-confirm'))){
    event.preventDefault();
    if(!event.repeat && !deletingPosts)cancelConfirmation();
    return;
  }
  if(event.key!=='Tab')return;
  event.preventDefault();
  if(deletingPosts)return;
  const cancel=$('delete-posts-cancel'),confirm=$('delete-posts-confirm');
  (document.activeElement===cancel?confirm:cancel).focus();
});
$('delete-posts-dialog').addEventListener('cancel',event=>{
  if(deletingPosts)event.preventDefault();
  else cancelConfirmation();
});
$('delete-posts-dialog').addEventListener('close',()=>{
  if(!$('delete-posts-dialog').open && pendingDelete)cancelConfirmation();
});
window.addEventListener('keydown',event=>{
  if(event.key==='Escape'&&tab==='library'&&selectingPosts&&!deletingPosts
      &&!document.querySelector('dialog[open]')){
    exitSelectionMode();
    syncAllVisibleCards();
    renderLibrarySelectionControls();
  }
});
$('pause').onclick=()=>action('control',state.job?.paused?'resume':'pause');
$('stop').onclick=()=>action('control','stop');
$('remove-cancel').onclick=()=>$('remove-dialog').close();
$('remove-confirm').onclick=()=>{$('remove-dialog').close();action('remove-account',removeKey);};
const libraryFilters=$('library-filters');
libraryFilters.oninput=event=>{
  if(event.target.id==='library-platform')renderLibraryAccounts();
  renderLibrary();
};
libraryFilters.onsubmit=event=>event.preventDefault();
libraryFilters.onreset=event=>{
  event.preventDefault();
  $('library-date-hint').hidden=true;
  $('library-platform').value='';
  $('library-account').value='';
  $('library-sort').value='newest';
  for(const id of ['search','from','to'])$(id).value='';
  for(const type of Object.keys(libraryTypes))$('library-'+type).checked=true;
  $('has-alt').checked=false;
  renderLibraryAccounts();
  renderLibrary();
};
$('library-more').onclick=async()=>{
  const firstNewCard=visiblePosts;
  await appendLibraryCards();
  $('library-grid').children[firstNewCard]?.focus();
};
let lastScrollTop=0;
window.addEventListener('scroll',()=>{
  const {scrollTop,scrollHeight,clientHeight}=document.scrollingElement;
  const scrolledDown=scrollTop>lastScrollTop;
  lastScrollTop=scrollTop;
  if(tab==='library'&&scrolledDown&&!$('library-more').hidden&&!$('post-dialog').open
      &&scrollHeight-clientHeight-scrollTop<=40){
    appendLibraryCards();
  }
},{passive:true});
$('close-post').onclick=()=>$('post-dialog').close();
$('post-dialog').onclose=()=>{
  if($('post-dialog').open)return;
  $('post-notice').hidden=true;
  $('post-notice').textContent='';
  details.cancel();
  selected=null;
  version=-1;
  $('post').replaceChildren();
  (postTrigger?.isConnected?postTrigger:$('search')).focus({preventScroll:true});
  postTrigger=null;
};
$('language').onchange=event=>action('language',event.target.value);
window.sns.onDeleteProgress(value=>{
  if(deletingPosts)$('delete-posts-target').textContent=format('deleteProgress',value);
});
window.sns.onChange(()=>{
  clearTimeout(refreshTimer);
  refreshTimer=setTimeout(()=>refresh().catch(()=>notice('操作未能完成，請檢查設定後再試。',true)),100);
});
refresh().then(renderStatic).then(()=>call('retry-index')).catch(()=>notice('操作未能完成，請檢查設定後再試。',true));
