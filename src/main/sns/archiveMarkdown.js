const {createHash}=require('node:crypto');
const {fileName,sourceURL,validDate}=require('./recordSchema');
const {target}=require('./sources');
const CURRENT_MARKDOWN_VERSION=2;

// Reconstruct only for comparison with an existing generated v1 document.
function renderMarkdownV1(post) {
  const lines=[`# ${post.account} · ${post.id}`,'',`**Sender**: @${post.account}`,
    `**Date**: ${post.date || '未知'}`, `**Source**: ${post.url || '未取得'}`,'','---','',post.text || ''];
  for(const item of post.media) {
    if (fileName(item.file)) lines.push('',item.type==='image' ? `![圖片](${item.file})` : `[影片](${item.file})`);
    else lines.push('', '媒體未完成');
    if (post.platform==='X' && item.type==='image' && item.altState==='present') lines.push('', '**ALT**','',item.alt);
  }
  return lines.join('\n')+'\n';
}

const markdownDigest=text=>createHash('sha256').update(text,'utf8').digest('hex');

function renderLiteralBlock(text){
  let longest=2,run=0;
  for(const char of text){
    if(char==='`')longest=Math.max(longest,++run);
    else run=0;
  }
  const fence='`'.repeat(longest+1);
  return fence+'\n'+text+'\n'+fence;
}

function renderMarkdownV2(post){
  let account='未知';
  try{if(target(post.platform,post.account).handle===post.account)account=post.account;}catch{}
  const id=typeof post.id==='string' && /^\d+$/.test(post.id)?post.id:'未知';
  const lines=['# '+account+' · '+id,'','**Sender**: @'+account,
    '**Date**: '+(validDate(post.date)?post.date:'未知'),'**Source**: '+(sourceURL(post)||'未取得'),
    '','---','',renderLiteralBlock(post.text??'')];
  for(const item of post.media){
    if(fileName(item.file) && ['image','video'].includes(item.type)){
      lines.push('',(item.type==='image'?'![圖片]':'[影片]')+'('+item.file+')');
    }else lines.push('','媒體未完成');
    if(post.platform==='X' && item.type==='image' && item.altState==='present'){
      lines.push('','**ALT**','',renderLiteralBlock(item.alt));
    }
  }
  return lines.join('\n')+'\n';
}

function markdownProjection(record,version=CURRENT_MARKDOWN_VERSION){
  if(version!==1 && version!==CURRENT_MARKDOWN_VERSION)throw Error('archive-inconsistent');
  const text=version===1?renderMarkdownV1(record):renderMarkdownV2(record);
  return {text,markdownVersion:version,markdownSha256:markdownDigest(text)};
}

function classifyExistingMarkdown(record,fileState){
  if(!fileState?.size)return 'empty';
  if(!record)return 'different';
  const version=record.markdownVersion;
  if(version!=null && version!==1 && version!==CURRENT_MARKDOWN_VERSION)return 'unsupported';
  if(fileState.digest===markdownProjection(record).markdownSha256)return 'current';
  if((version===1 || version==null) && fileState.digest===markdownProjection(record,1).markdownSha256)return 'legacy';
  return 'different';
}

module.exports={CURRENT_MARKDOWN_VERSION,renderLiteralBlock,renderMarkdownV1,renderMarkdownV2,
  markdownProjection,markdownDigest,classifyExistingMarkdown};
