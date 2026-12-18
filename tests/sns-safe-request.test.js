const test = require('node:test');
const assert = require('node:assert/strict');
const {Duplex, PassThrough} = require('node:stream');
const zlib = require('node:zlib');
const {createSafeRequester,verifiedAgent} = require('../src/main/sns/safeRequest');
const ig = 'https://www.instagram.com/';
const ip = '1.1.1.1';

// Exercise the Node HTTP writer and IncomingMessage parser on a memory socket.
function fake({address=ip,peer=ip,authorized=true,status=200,encoding='identity',body='{}',stall=false,
  location='https://example.invalid/'}={}) {
  const state={writes:'',lookups:0,connections:0};
  const deps={
    async lookup() { state.lookups++; return [{address:ip,family:4}]; },
    connect(opts) {
      state.connections++;
      assert.equal(opts.host,ip);
      const tcp=state.tcp=Object.assign(new PassThrough(),{remoteAddress:address});
      if(!stall)process.nextTick(()=>tcp.emit('connect'));
      return tcp;
    },
    secure(opts) {
      state.options=opts;
      let replied=false;
      const socket=state.tls=Object.assign(new Duplex({
        read(){},
        write(data,_,cb) {
          state.writes+=data.toString();
          cb();
          if(replied)return;
          replied=true;
          process.nextTick(()=>{
            this.push(Buffer.from('HTTP/1.1 '+status+' OK\r\nContent-Encoding: '+encoding+
              '\r\nSet-Cookie: a=one; Expires=Sun, 01 Jan 2040 00:00:00 GMT\r\nSet-Cookie: b=two\r\n'+
              'Location: '+location+'\r\nContent-Length: '+Buffer.byteLength(body)+'\r\n\r\n'));
            this.push(body);
            this.push(null);
          });
        }
      }),{authorized,remoteAddress:peer,encrypted:true});
      process.nextTick(()=>socket.emit('secureConnect'));
      return socket;
    }
  };
  return {state,deps,request:purpose=>createSafeRequester(purpose,deps)};
}

test('tool redirects rebuild headers and repeat DNS, peer and TLS checks with one deadline',async t=>{
  const {download}=require('../scripts/prepare-windows-tools');
  const fs=require('node:fs/promises'),path=require('node:path');
  const dir=await fs.mkdtemp(path.join(require('node:os').tmpdir(),'sns-redirect-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const source='https://github.com/yt-dlp/yt-dlp/releases/download/version/app';
  const location='https://release-assets.githubusercontent.com/asset';
  const file=path.join(dir,'asset');
  for(const address of ['127.0.0.1',ip]){
    const hops=[fake({status:302,location}),fake({address,body:'content'})];
    let calls=0,deadline;
    const fetcher=(url,opts)=>{
      const hop=hops[calls++];
      deadline ||= opts.signal;
      assert.equal(opts.signal,deadline);
      assert.deepEqual(opts.headers,{'Accept-Encoding':'identity'});
      const request=hop.request(opts.purpose)(url,opts);
      opts.headers.cookie='synthetic';
      return request;
    };
    const task=download(source,file,{fetcher});
    if(address===ip){
      await task;
      assert.equal(await fs.readFile(file,'utf8'),'content');
      assert.equal(hops[1].state.options.servername,new URL(location).hostname);
      assert.doesNotMatch(hops[1].state.writes,/cookie:|authorization:|csrf/i);
    }else{
      await assert.rejects(task,/unsafe-address/);
      assert.equal(hops[1].state.writes,'');
    }
    assert.deepEqual(hops.map(hop=>hop.state.lookups),[1,1]);
  }
  let calls=0;
  await assert.rejects(download(source,file,{fetcher:async()=>{calls++;return Response.redirect(location);}}),/Too many redirects/);
  assert.equal(calls,6);
});

test('Agent never returns a socket, cancels an unfinished dial and ignores late DNS',async()=>{
  const controller=new AbortController();
  let resolve,calls=0;
  const agent=verifiedAgent('www.instagram.com',controller.signal,{lookup:()=>new Promise(r=>{resolve=r;}),connect:assert.fail});
  assert.equal(agent.keepAlive,false);
  assert.equal(agent.maxCachedSessions,0);
  assert.equal(agent.createConnection({},error=>{assert.ok(error);calls++;}),undefined);
  controller.abort();
  resolve([{address:ip,family:4}]);
  await new Promise(r=>setImmediate(r));
  assert.equal(calls,1);
  const {state,request}=fake({stall:true});
  const timer=setTimeout(()=>{},500);
  try{await assert.rejects(request('ig-api')(ig,{timeout:15}));}
  finally{clearTimeout(timer);}
  assert.ok(state.tcp.destroyed);
});

test('TCP mismatch, TLS mismatch or CA failure exposes zero HTTP bytes',async()=>{
  for(const options of [{address:'127.0.0.1'},{address:'8.8.8.8'},{peer:'8.8.8.8'},{authorized:false}]){
    const {state,request}=fake(options);
    await assert.rejects(request('ig-api')(ig,{headers:{cookie:'synthetic'}}));
    assert.equal(state.writes,'');
    assert.ok(state.tcp.destroyed);
    if(options.address)assert.equal(state.options,undefined);
  }
});

for(const [encoding,encode] of [['gzip',zlib.gzipSync],['deflate',zlib.deflateSync],['br',zlib.brotliCompressSync]]){
  test('bounded '+encoding+', original Host, SNI, form and separate cookies',async()=>{
    const {state,request}=fake({encoding,body:encode('{"ok":true}')});
    const response=await request('ig-api')(ig+'api/graphql',{method:'POST',body:new URLSearchParams({q:'a b'})});
    assert.equal(response.url,ig+'api/graphql');
    assert.deepEqual(await response.json(),{ok:true});
    assert.equal(response.headers.getSetCookie().length,2);
    assert.equal(state.lookups,1);
    assert.equal(state.options.servername,'www.instagram.com');
    assert.equal(state.options.rejectUnauthorized,true);
    assert.equal(state.options.checkServerIdentity,require('node:tls').checkServerIdentity);
    assert.match(state.writes,/host: www\.instagram\.com/i);
    assert.match(state.writes,/application\/x-www-form-urlencoded/i);
    assert.match(state.writes,/q=a\+b/);
    const large=fake({encoding,body:encode('x'.repeat(5000))});
    await assert.rejects(async()=> (await large.request('ig-api')(ig,{maxBytes:100})).text(),/response-limit/);
  });
}
test('binary requests enforce identity, forbid credentials and preserve manual or error redirects',async()=>{
  for(const [purpose,url] of [['media','https://pbs.twimg.com/item'],['tool-download','https://github.com/yt-dlp/yt-dlp/releases/download/version/app']]){
    const {state,request}=fake({status:302});
    for(const key of ['authorization','cookie','x-csrftoken','host','x-fb-lsd']){
      await assert.rejects(request(purpose)(url,{headers:{[key]:'synthetic'}}),/invalid-header/);
    }
    assert.equal(state.lookups,0);
    const r=await request(purpose)(url,{redirect:'manual'});
    assert.equal(r.status,302);
    assert.match(state.writes,/accept-encoding: identity/i);
    assert.equal(state.connections,1);
    await assert.rejects(request(purpose)(url,{redirect:'error'}),/redirect/);
    await assert.rejects(fake({encoding:'gzip'}).request(purpose)(url),/unsupported-encoding/);
  }
});
