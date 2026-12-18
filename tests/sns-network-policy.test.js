const test = require('node:test');
const assert = require('node:assert/strict');
const {publicIP, resolvePublicAddresses, checkURL, mediaURL} = require('../src/main/sns/networkPolicy');

test('policy separates platform media, API, script, embed and release paths', () => {
  assert.ok(mediaURL('https://video.twimg.com/movie.mp4','X'));
  assert.equal(mediaURL('https://video.twimg.com/movie.mp4','IG'),false);
  for (const url of ['https://twimg.com.evil.invalid/', 'https://bad-twimg.com/', 'http://pbs.twimg.com/',
    'https://user@pbs.twimg.com/', 'https://pbs.twimg.com:8888/', 'https://a..twimg.com/', 'https://[::1]/']) {
    assert.throws(()=>checkURL(url,'media'));
  }
  const ig = 'https://www.instagram.com/';
  assert.throws(()=>checkURL(ig+'p/abc/embed/','ig-api'));
  assert.throws(()=>checkURL(ig+'api/graphql','post-embed'));
  assert.equal(checkURL(ig+'p/abc/embed/','post-embed').hostname,'www.instagram.com');
  assert.throws(()=>checkURL('https://static.cdninstagram.com/file.js','ig-static'));
  assert.throws(()=>checkURL('https://github.com/example/tool/releases/download/latest/a','tool-download'));
  assert.throws(()=>checkURL('https://objects.githubusercontent.com/abc','tool-download',{origin:'codeberg.org'}));
});

test('special, translated, mapped, zoned and noncanonical IPs fail closed', () => {
  for (const ip of ['0.0.0.0','10.0.0.1','127.0.0.1','127.1','100.100.100.200','169.254.169.254',
    '168.63.129.16','192.168.1.1','172.31.0.1','192.0.2.8','198.18.1.2','203.0.113.1','224.1.1.1','255.255.255.255',
    '::','::1','2::1','300::1','::ffff:1.1.1.1','::ffff:7f00:1','fe80::1','fc00::1','ff02::1','2001:db8::1','2001::1',
    '2002:101:101::','64:ff9b::101:101','2606:4700::1%en0','3fff::1','bad']) {
    assert.throws(()=>publicIP(ip),/unsafe-address/);
  }
  assert.equal(publicIP('2606:4700:0:0::1111'),'2606:4700::1111');
  assert.equal(publicIP('1.1.1.1'),'1.1.1.1');
});

test('all DNS answers are considered before dialing',async()=>{
  const good={address:'1.1.1.1',family:4};
  for(const records of [[],[good,{address:'::1',family:6}],[{...good,family:6}]]) {
    await assert.rejects(resolvePublicAddresses('x.com',{lookup:async(host,opts)=>{
      assert.equal(host,'x.com');
      assert.deepEqual(opts,{all:true,verbatim:true});
      return records;
    }}),/unsafe-address/);
  }
});
