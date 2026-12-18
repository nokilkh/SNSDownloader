const assert = require('node:assert/strict');

const tools = ['yt-dlp.exe','ffmpeg.exe','ffprobe.exe','deno.exe','gallery-dl.exe'];
const licenses = ['LICENSE-DENO.txt','LICENSE-YT-DLP.txt','LICENSE-FFMPEG.txt','LICENSE-GALLERY-DL.txt'];
const wheel = 'tools/macos/gallery_dl-1.32.21-py3-none-any.whl';
const wheelDigest = 'f3f3e62bf3863cae6e1635045748c50fc51d52c111ca64b068d618e9334e8811';
const hashFile = 'src/main/sns/windows-tool-hashes.json';

// Independent review pins. A change to the input JSON alone cannot approve a new download.
const policies = {
  galleryDl: {repo:'codeberg.org/mikf/gallery-dl',version:'1.32.22',file:'gallery-dl.exe',
    sha256:'93b935caee40296ce1d0a0498bd8cd711d9da77502e7c213bef2db6e1a9655b7',
    licenseSha256:'8177f97513213526df2cf6184d8ff986c675afb514d4e68a404010521b880643'},
  ytDlp: {repo:'github.com/yt-dlp/yt-dlp',version:'2026.08.19',file:'yt-dlp.exe',bytes:17840399,
    sha256:'66674953fe251b89f4d08c5f0e35e0728679bd67ab3d7d05c0562af101dd3e7a'},
  deno: {repo:'github.com/denoland/deno',version:'v2.9.7',file:'deno-x86_64-pc-windows-msvc.zip',bytes:42630221,
    sha256:'a0c3101b4158d1dfb7d6a78a7bf0f3de80c96bb423c152beec8beb22786f2238'},
  ffmpeg: {repo:'github.com/FFmpeg-Builds/FFmpeg-Builds',tag:'autobuild-2026-11-30-12-45',
    file:'ffmpeg-n9.1-7-gb19b76de55-win64-gpl-9.1.zip',bytes:204967991,
    sha256:'9eed0a1d7afe36f2ecb44c03104a545c62ef87cc017f7d862ea18bffe0204a14'}
};

function validateAssetEntry(entry, policy) {
  const {repo,...expected} = policy;
  const ref = expected.tag || (expected.licenseSha256 ? 'v' : '') + expected.version;
  expected.architecture = 'x64';
  expected.url = 'https://' + repo + '/releases/download/' + ref + '/' + expected.file;
  if (expected.licenseSha256) {
    assert.ok(['candidate','verified'].includes(entry.verification));
    expected.verification = entry.verification;
  }
  assert.deepEqual(entry,expected,'Unreviewed Windows asset');
  return entry;
}
function validateManifest(data,{release=false}={}) {
  assert.equal(data.schema,1);
  const entry = validateAssetEntry(data.galleryDl,policies.galleryDl);
  if (release && entry.verification !== 'verified')
    throw Object.assign(Error('Windows gallery-dl is still a candidate'), {code:'candidate'});
  return entry;
}
function validateToolsManifest(data,{release=false}={}) {
  if (release) return validateReleaseEligibility(data);
  assert.deepEqual(Object.keys(data).sort(),['schema',...Object.keys(policies)].sort());
  validateManifest(data);
  for (const key of ['ytDlp','deno','ffmpeg']) validateAssetEntry(data[key],policies[key]);
  return data;
}

// No verified member paths, inner hashes or binary redistribution/NOTICE review yet.
// Only reviewed source changes can populate this table. Probe output is never approval.
const reviewed = Object.freeze({members:{},hashes:{},redistribution:false});
function validateReleaseEligibility(data) {
  validateToolsManifest(data);
  validateManifest(data,{release:true});
  assert.ok(reviewed.redistribution,'Windows binary licenses and notices are not verified');
  for (const name of [...tools,...licenses]) assert.match(reviewed.hashes[name],/^[a-f0-9]{64}$/);
  for (const name of ['deno.exe','ffmpeg.exe','ffprobe.exe','LICENSE-FFMPEG.txt'])
    assert.ok(reviewed.members[name],'Missing reviewed ZIP path');
  assert.equal(reviewed.hashes['gallery-dl.exe'],data.galleryDl.sha256);
  assert.equal(reviewed.hashes['yt-dlp.exe'],data.ytDlp.sha256);
  assert.equal(reviewed.hashes['LICENSE-GALLERY-DL.txt'],data.galleryDl.licenseSha256);
  return reviewed;
}
module.exports = {validateManifest,validateAssetEntry,validateToolsManifest,validateReleaseEligibility,
  tools,licenses,wheel,wheelDigest,hashFile};
