const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const {createReadStream}=require('node:fs');
const {createHash}=require('node:crypto');

// -X imports the isolated probe inside the actual executable, including frozen
// distributions. No second interpreter or assumed wheel/exe equivalence.
const probe=`
import sys, json
from gallery_dl import extractor
def offline(event, args):
    if event in ("socket.connect", "socket.getaddrinfo"):
        raise RuntimeError("offline")
sys.addaudithook(offline)
class Called(Exception):
    pass
class API:
    headers = {"x-twitter-auth-type": ""}
    def __getattr__(self, name):
        def call(*args, **kwargs):
            raise Called(name)
        return call
def route(key):
    url = "https://x.com/" + ("search?q=fixture" if key == "search" else "fixture/" + key)
    obj = extractor.find(url)
    if not obj:
        return None
    obj.api = API()
    obj.user = "q=fixture" if key == "search" else "fixture"
    obj.tweet_id = "123"
    obj.kwdict = {}
    try:
        list(obj.tweets())
    except Called as e:
        return str(e)
print("SNS_ROUTES=" + json.dumps({k: route(k) for k in
    ["tweets", "posts", "with_replies", "search", "status/123"]}))
`;

const urls=['fixture/tweets','fixture/posts','fixture/with_replies','fixture/status/123','search?q=fixture'];
function classifyRoutes(methods={},recognized=true){
  const searchSupported=methods.search==='search_timeline';
  const singlePostSupported=methods['status/123']==='tweet_result_by_rest_id';
  const ok=recognized && searchSupported && singlePostSupported;
  const combined=ok && methods.tweets==='user_tweets_and_replies' && methods.posts==='user_original_timeline';
  const legacy=ok && methods.tweets==='user_tweets' && methods.with_replies==='user_tweets_and_replies';
  return {profile:combined?'combined-tweets':legacy?'legacy-with-replies':'unknown',
    primary:legacy?'with_replies':'tweets',fallback:legacy?'tweets':'posts',
    repliesIncluded:combined || legacy,searchSupported,singlePostSupported};
}

function resolveXRoutes(account,capabilities){
  const profile=capabilities?.x?.profile;
  const legacy=profile==='legacy-with-replies';
  const base='https://x.com/'+account.handle+'/';
  return {primary:base+(legacy?'with_replies':'tweets'),fallback:base+(legacy?'tweets':'posts'),
    verified:capabilities?.x?.repliesIncluded===true && ['combined-tweets','legacy-with-replies'].includes(profile)};
}

async function sha256(file){
  const hash=createHash('sha256');
  for await(const chunk of createReadStream(file))hash.update(chunk);
  return hash.digest('hex');
}
async function inspectGalleryDlCapabilities(executable,{signal,runner,version}={}){
  runner ||= require('./sources').command;
  async function invoke(args){
    const result=await runner(executable,args,signal,20000);
    if(result.rateLimited || result.stderrTruncated)throw Object.assign(Error('unverified'),{rateLimited:result.rateLimited});
    return result.stdout;
  }
  version ||= (await invoke(['--config-ignore','--version'])).trim();
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'sns-routes-'));
  try{
    await fs.writeFile(path.join(dir,'sns_route_check.py'),probe,{flag:'wx',mode:0o600});
    const output=await invoke(['--config-ignore','-X',dir,'-E','--',...urls.map(url=>'https://x.com/'+url)]);
    const line=output.split(/\r?\n/).find(line=>line.startsWith('SNS_ROUTES='));
    const recognized=(output.match(/"twitter"\s*\/\s*"[^"]+"/g)||[]).length===urls.length;
    const methods=line?JSON.parse(line.slice('SNS_ROUTES='.length)):{};
    return {version,x:classifyRoutes(methods,recognized),methods};
  }finally{await fs.rm(dir,{recursive:true,force:true,maxRetries:3});}
}

module.exports={inspectGalleryDlCapabilities,resolveXRoutes,classifyRoutes,sha256};
