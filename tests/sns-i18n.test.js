const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');

const root=path.join(__dirname,'..');
const html=fs.readFileSync(path.join(root,'src/renderer/sns/index.html'),'utf8');
const appSource=fs.readFileSync(path.join(root,'src/renderer/sns/app.js'),'utf8');
const mainSource=fs.readFileSync(path.join(root,'src/main/sns/main.js'),'utf8');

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

// 2. Main process must allow zh-Hant, en, and ja.
assert.match(mainSource,/\['zh-Hant','en','ja'\]\.includes\(lang\)/);

// 3. No Cantonese colloquialisms in SNS UI or main process messages.
const cantonese=/[嘅喺揀冇搵唔睇吓畀]|呢[篇個次]|遲過|先會|先可|今次|讀到|未入|一條/;
for (const [name,content] of [
  ['src/renderer/sns/index.html',html],
  ['src/renderer/sns/app.js',appSource],
  ['src/main/sns/main.js',mainSource]
]) {
  const match=cantonese.exec(content);
  assert.equal(match,null,`Unexpected Cantonese phrasing "${match?.[0]}" in ${name}`);
}

// 4. Every static [data-t] string and dynamic UI dictionary entry must have both en and ja translations.
const sandbox={
  IntersectionObserver:class { observe(){} unobserve(){} disconnect(){} },
  Intl,
  document:{
    querySelectorAll:()=>[],
    getElementById:()=>null
  }
};
const sliceEnd=appSource.indexOf('const loginPending=');
assert.ok(sliceEnd>0,'Could not locate translation tables in app.js');
const tables=vm.runInNewContext(
  appSource.slice(0,sliceEnd)+'\n({translations,labels,loginCopy,phases,metrics,libraryTypes})',
  sandbox
);

const requiredKeys=new Set(['主選單','平台']);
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
// Also capture string literals passed directly to tr(...), btn(...), notice(...)
for (const [,text] of appSource.matchAll(/\b(?:tr|btn|notice)\('([^']+)'/g)) {
  requiredKeys.add(text);
}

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

// 5. Verify #job-status aria-live boundary and trilingual cooldown formatters / DOM sync.
assert.match(html,/<span id="job-status" aria-live="polite"><\/span><span id="job-countdown" hidden><\/span>/);
assert.match(html,/<div id="job-cooldown" class="hint" hidden><\/div>/);
const cooldownStart=appSource.indexOf('function clearCooldownTimer(){');
const cooldownEnd=appSource.indexOf('function renderTargets(){');
assert.ok(cooldownStart>0 && cooldownEnd>cooldownStart,'Could not locate cooldown helpers in app.js');
const domElements=new Map([
  ['job-status',{textContent:'',hidden:false,dataset:{}}],
  ['job-countdown',{textContent:'',hidden:true,dataset:{}}],
  ['job-cooldown',{textContent:'',hidden:true,dataset:{}}],
  ['report-x-cooldown',{textContent:'',hidden:false,dataset:{accountKey:'X:demo',until:'2026-12-13T00:15:00.000Z',span:' (2026-12-01 – 2026-12-13 HKT)'}}]
]);
const uiSandbox={
  IntersectionObserver:class { observe(){} unobserve(){} disconnect(){} },
  Intl,
  Date,
  setInterval:()=>1,
  clearInterval:()=>{},
  document:{
    querySelectorAll:()=>[],
    getElementById:id=>domElements.get(id)||null
  }
};
const uiHelpers=vm.runInNewContext(
  appSource.slice(0,sliceEnd)+'\n'+appSource.slice(cooldownStart,cooldownEnd)+
  '\n({state,formatCooldownCountdown,cooldownStatusLabel,cooldownCountdownSuffix,cooldownReportMessage,isAccountCooldownPaused,jobStatusLabel,secondaryCooldownText,updateCooldownDisplay})',
  uiSandbox
);
const baseNow=Date.parse('2026-12-13T00:00:00.000Z');
const targetUntil='2026-12-13T00:15:00.000Z';
assert.equal(uiHelpers.formatCooldownCountdown(targetUntil,baseNow),'15:00');
assert.equal(uiHelpers.formatCooldownCountdown(targetUntil,baseNow+12000),'14:48');
assert.equal(uiHelpers.formatCooldownCountdown(targetUntil,baseNow+901000),'00:00');
assert.equal(uiHelpers.formatCooldownCountdown('not-a-date',baseNow),null);
const seenActive=new Set(),seenPaused=new Set(),seenReport=new Set(),seenPausedReport=new Set();
for(const lang of ['zh-Hant','en','ja']){
  uiHelpers.state.lang=lang;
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

uiHelpers.state.lang='en';
uiHelpers.state.accounts=[{key:'X:demo',platform:'X',handle:'demo'}];
uiHelpers.state.job={
  phase:'saving',paused:false,stopping:false,
  cooldown:{accountKey:'X:demo',handle:'demo',platform:'X',until:targetUntil},
  cooldownUntil:targetUntil
};
domElements.get('job-status').textContent=uiHelpers.jobStatusLabel(uiHelpers.state.job);
uiHelpers.updateCooldownDisplay(baseNow+60000);
assert.equal(domElements.get('job-status').textContent,'Saving posts and media');
assert.equal(domElements.get('job-countdown').hidden,true);
assert.equal(domElements.get('job-cooldown').hidden,false);
assert.match(domElements.get('job-cooldown').textContent,/@demo/);
assert.match(domElements.get('job-cooldown').textContent,/14:00/);
assert.match(domElements.get('report-x-cooldown').textContent,/14:00/);
assert.match(domElements.get('report-x-cooldown').textContent,/auto-retrying/);
uiHelpers.state.job.paused=true;
domElements.get('job-status').textContent=uiHelpers.jobStatusLabel(uiHelpers.state.job);
uiHelpers.updateCooldownDisplay(baseNow+65000);
assert.equal(domElements.get('job-status').textContent,'Waiting for current file to finish');
assert.match(domElements.get('job-cooldown').textContent,/Paused/);
assert.match(domElements.get('job-cooldown').textContent,/13:55/);
assert.match(domElements.get('report-x-cooldown').textContent,/Paused/);
assert.match(domElements.get('report-x-cooldown').textContent,/13:55/);
assert.doesNotMatch(domElements.get('report-x-cooldown').textContent,/auto-retrying/);

console.log(`SNS i18n checks passed (${requiredKeys.size} required keys verified for zh-Hant, en, ja).`);
