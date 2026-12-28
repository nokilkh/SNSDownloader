const test=require('node:test');
const assert=require('node:assert/strict');
const css=require('node:fs').readFileSync(require.resolve('../src/renderer/sns/styles.css'),'utf8');
// Read the base rules independently of the narrower window overrides below.
const baseCss=css.replace(/\/\*[\s\S]*?\*\//g,'').replace(/@media[^{]*\{(?:[^{}]|\{[^{}]*\})*\}/g,'');
const rules=new Map([...baseCss.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([,selector,body])=>[
  selector.trim().replace(/\s+/g,' '),Object.fromEntries([...body.matchAll(/([\w-]+)\s*:\s*([^;]+);/g)].map(([,key,value])=>[key,value.trim()]))
]));
function resolve(selector,property){
  let value=rules.get(selector)?.[property];
  for(let i=0;i<5 && value?.startsWith('var(');i++)value=rules.get(':root')[value.slice(4,-1)];
  assert.ok(value,selector+' '+property);
  return value;
}
function luminance(hex){
  assert.match(hex,/^#[a-f0-9]{6}$/i);
  const rgb=hex.slice(1).match(/../g).map(v=>parseInt(v,16)/255)
    .map(v=>v<=0.04045?v/12.92:((v+0.055)/1.055)**2.4);
  return rgb[0]*0.2126+rgb[1]*0.7152+rgb[2]*0.0722;
}
function aa(fg,bg){
  const [light,dark]=[luminance(fg),luminance(bg)].sort((a,b)=>b-a);
  const ratio=(light+0.05)/(dark+0.05);
  assert.ok(ratio>=4.5,fg+' on '+bg+' contrast '+ratio);
  return ratio.toFixed(2);
}
test('primary normal, hover and pressed use AA text colors and a distinct press indicator',()=>{
  const base='button.primary',hover=base+':hover:not(:disabled)',pressed=base+':active:not(:disabled)';
  const fg=resolve(base,'color');
  assert.equal(fg,'#11111B');
  assert.equal(resolve(':root','--on-accent'),fg);
  assert.equal(resolve(base,'background'),'#FF007F');
  assert.equal(resolve(pressed,'background'),'#FF007F');
  assert.match(resolve(pressed,'box-shadow'),/^inset 0 0 0 /);
  assert.ok(css.indexOf(pressed)>css.indexOf(hover));
  for(const selector of [base,hover,pressed])aa(fg,resolve(selector,'background'));
});
test('card metadata, hover and warning badges use AA text colors',()=>{
  const hover='.post-card:hover:not(:disabled) .post-card-meta';
  const color=resolve(hover,'color');
  assert.equal(color,resolve(':root','--foreground'));
  aa(color,resolve('button:hover:not(:disabled)','background'));
  aa(color,resolve('.post-card:hover:not(:disabled)','background'));
  aa(resolve('.post-card-meta','color'),resolve('.post-card:active:not(:disabled)','background'));
  aa(resolve('.post-card-meta','color'),resolve('.post-card','background'));
  aa(resolve('.post-card-warning','color'),resolve('.post-card-badge','background'));
});
test('focus, selection, disabled, reduced motion and macOS title bar states remain distinct',()=>{
  assert.match(resolve(':focus-visible','outline'),/solid var\(--accent\)/);
  assert.equal(resolve('.post-card.is-selected','border-color'),'#FF007F');
  assert.equal(resolve('button:disabled','opacity'),'.5');
  assert.match(css,/prefers-reduced-motion:\s*reduce[^}]*transition:\s*none !important/);
  assert.match(css,/prefers-reduced-motion:\s*reduce[^}]*animation:\s*none !important/);
  assert.equal(resolve('header','padding'),'0 24px 0 104px');
  assert.equal(resolve('header','height'),'56px');
  assert.equal(resolve('header','position'),'sticky');
  assert.match(css,/@media\s*\(max-width:\s*980px\)\s*\{\s*header\s*\{[^}]*padding:\s*0 16px 0 104px;/);
  assert.equal(resolve('header','-webkit-app-region'),'drag');
  assert.equal(resolve('header nav, header .lang-select-wrap, header select','-webkit-app-region'),'no-drag');
});
