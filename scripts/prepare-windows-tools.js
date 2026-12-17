const fs = require('fs');
const os = require('os');
const path = require('path');
const {pipeline}=require('node:stream/promises');
const {Readable,Transform}=require('node:stream');
const {validateManifest,checkRoutes}=require('./check-gallery-routes');
const {sha256}=require('../src/main/sns/galleryRoutes');
const manifest=require('./windows-tools.json');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const projectRoot = path.resolve(__dirname, '..');
const toolsDir = path.join(projectRoot, 'resources', 'tools', 'windows');
const ytDlpVersion = '2026.08.19';
const ytdlpBase = `https://github.com/yt-dlp/yt-dlp/releases/download/${ytDlpVersion}/`;
const denoVersion = 'v2.9.7';
const denoBase = `https://github.com/denoland/deno/releases/download/${denoVersion}/`;
const ffmpegBase = 'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/';
const ffmpegAsset = 'ffmpeg-master-latest-win64-gpl.zip';
const ffmpegUrl = ffmpegBase + ffmpegAsset;

function checkLocation(location,origin){
  const url=new URL(location);
  const valid=origin==='codeberg.org'?
    url.hostname===origin && /^\/(?:mikf\/gallery-dl\/releases\/download\/|attachments\/)/.test(url.pathname):
    [origin,'release-assets.githubusercontent.com','objects.githubusercontent.com'].includes(url.hostname);
  if(!valid || url.protocol!=='https:' || url.port || url.username || url.password)throw Error('Disallowed asset origin');
  return url;
}

async function download(url,destination,{fetcher=fetch,limit=256*1024*1024,expected,timeout=120000}={}){
  const host=new URL(url).hostname;
  const signal=AbortSignal.timeout(timeout);
  if(!['github.com','raw.githubusercontent.com','codeberg.org'].includes(host))throw Error('Disallowed asset origin');
  for(let i=0;i<=5;i++){
    const checked=checkLocation(url,host);
    const response=await fetcher(checked,{redirect:'manual',signal,headers:{'Accept-Encoding':'identity'}});
    if([301,302,303,307,308].includes(response.status)){
      await response.body?.cancel();
      const target=response.headers.get('location');
      if(!target)throw Error('Invalid redirect');
      url=new URL(target,checked).href;
      continue;
    }
    const length=Number(response.headers.get('content-length'));
    if(response.status!==200 || !response.body || length>limit){
      await response.body?.cancel();
      throw Error('Asset unavailable or too large');
    }
    const hash=crypto.createHash('sha256');
    let bytes=0;
    const bounded=new Transform({transform(chunk,_,done){
      bytes+=chunk.length;
      if(bytes>limit)return done(Error('Asset too large'));
      hash.update(chunk);
      done(null,chunk);
    }});
    await pipeline(Readable.fromWeb(response.body),bounded,fs.createWriteStream(destination,{flags:'w',mode:0o600}),{signal});
    if(!bytes || (length && bytes!==length))throw Error('Truncated asset');
    const digest=hash.digest('hex');
    if(expected && digest!==expected)throw Error('Asset checksum mismatch');
    return digest;
  }
  throw Error('Too many redirects');
}

// The bundled wheel and the locally inspected 1.32.22 Python distribution
// carry identical license bytes. Only extract the license, never run the wheel.
function galleryLicense(){
  return execFileSync(require('7zip-bin').path7za,['e','-so',
    path.join(projectRoot,'resources/tools/macos/gallery_dl-1.32.21-py3-none-any.whl'),
    'gallery_dl-1.32.21.dist-info/licenses/LICENSE'],{timeout:10000});
}

async function prepareGallery(dir,{data=manifest,fetcher,runner,license=galleryLicense,isolated=false}={}){
  const entry=validateManifest(data,{release:!isolated});
  const target=path.join(dir,entry.file);
  const tmp=fs.mkdtempSync(path.join(dir,'.gallery-'));
  try{
    const file=path.join(tmp,entry.file);
    if(fs.existsSync(target) && fs.lstatSync(target).isFile() && await sha256(target)===entry.sha256)
      fs.copyFileSync(target,file);
    else await download(entry.url,file,{expected:entry.sha256,limit:64*1024*1024,fetcher});
    const name='LICENSE-GALLERY-DL.txt';
    const licensePath=path.join(tmp,name);
    fs.writeFileSync(licensePath,license());
    if(await sha256(licensePath)!==entry.licenseSha256)throw Error('License checksum mismatch');
    const evidence=await checkRoutes(file,entry,runner);
    if(!isolated){
      fs.renameSync(licensePath,path.join(dir,name));
      fs.renameSync(file,target);
    }
    return evidence;
  }finally{fs.rmSync(tmp,{recursive:true,force:true,maxRetries:3});}
}

function findFile(root, filename) {
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const entryPath = path.join(root, entry.name);
    if (entry.isFile() && entry.name.toLowerCase() === filename.toLowerCase()) return entryPath;
    if (entry.isDirectory()) {
      const result = findFile(entryPath, filename);
      if (result) return result;
    }
  }
  return null;
}

function assertExecutable(filePath, label) {
  if (!fs.existsSync(filePath) || fs.statSync(filePath).size < 1024 * 1024) {
    throw new Error(`${label} was not downloaded correctly: ${filePath}`);
  }
}

async function main() {
  if (process.platform !== 'win32') {
    throw new Error('Windows media tools must be prepared on Windows. Use the Windows GitHub runner for build:win.');
  }

  fs.mkdirSync(toolsDir, { recursive: true });
  const isolated=process.argv.includes('--verify-only');
  console.log(await prepareGallery(toolsDir,{isolated}));
  if(isolated)return;
  const ytDlpPath = path.join(toolsDir, 'yt-dlp.exe');

  const ffmpegPath = path.join(toolsDir, 'ffmpeg.exe');
  const ffprobePath = path.join(toolsDir, 'ffprobe.exe');
  const denoPath = path.join(toolsDir, 'deno.exe');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sns-tools-'));

  try {
    const sums=path.join(tempDir,'yt-dlp-sums.txt');
    await download(ytdlpBase+'SHA2-256SUMS',sums);
    const expected=fs.readFileSync(sums,'utf8').split(/\r?\n/).map(line=>line.trim().split(/\s+/)).find(parts=>parts[1]==='yt-dlp.exe')?.[0];
    if(!/^[a-f0-9]{64}$/.test(expected || '')) throw new Error('yt-dlp checksum missing');
    if (!fs.existsSync(ytDlpPath) || await sha256(ytDlpPath)!==expected) {
      const downloadedYtDlp = path.join(tempDir, 'yt-dlp.exe');
      console.log('Downloading yt-dlp for the Windows package...');
      await download(ytdlpBase+'yt-dlp.exe', downloadedYtDlp);
      if(await sha256(downloadedYtDlp)!==expected) throw new Error('yt-dlp checksum mismatch');
      fs.copyFileSync(downloadedYtDlp, ytDlpPath);
    }
    assertExecutable(ytDlpPath, 'yt-dlp');

    const denoName='deno-x86_64-pc-windows-msvc.zip';
    const denoZip=path.join(tempDir,denoName),denoSums=path.join(tempDir,'deno-sums.txt');
    await download(denoBase+denoName+'.sha256sum',denoSums);
    await download(denoBase+denoName,denoZip);
    // Windows release assets use PowerShell Get-FileHash output, unlike Unix sha256sum.
    const denoHashes=fs.readFileSync(denoSums,'utf8').match(/\b[a-f0-9]{64}\b/gi) || [];
    if(denoHashes.length!==1 || await sha256(denoZip)!==denoHashes[0].toLowerCase()) throw new Error('Deno checksum mismatch');
    const denoExtract=path.join(tempDir,'deno');
    execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',
      `Expand-Archive -LiteralPath '${denoZip.replace(/'/g,"''")}' -DestinationPath '${denoExtract.replace(/'/g,"''")}'`],{stdio:'inherit'});
    fs.copyFileSync(findFile(denoExtract,'deno.exe'),denoPath);
    assertExecutable(denoPath,'Deno');
    await download(`https://raw.githubusercontent.com/denoland/deno/${denoVersion}/LICENSE.md`,path.join(toolsDir,'LICENSE-DENO.txt'));
    await download(`https://raw.githubusercontent.com/yt-dlp/yt-dlp/${ytDlpVersion}/LICENSE`,path.join(toolsDir,'LICENSE-YT-DLP.txt'));
    // Validate bundled executables without any account, network extraction or media download.
    execFileSync(denoPath,['--version'],{stdio:'inherit'});
    execFileSync(ytDlpPath,['--ignore-config','--js-runtimes',`deno:${denoPath}`,'--version'],{stdio:'inherit'});

    {
      const ffmpegSums = path.join(tempDir, 'ffmpeg-sums.txt');
      await download(ffmpegBase + 'checksums.sha256', ffmpegSums);
      const ffmpegExpected = fs.readFileSync(ffmpegSums, 'utf8')
        .split(/\r?\n/)
        .map(line => line.trim().split(/\s+/))
        .find(parts => parts[1]?.replace(/^\*/, '') === ffmpegAsset)?.[0]?.toLowerCase();
      if (!/^[a-f0-9]{64}$/.test(ffmpegExpected || '')) throw new Error('ffmpeg checksum missing');

      const ffmpegZip = path.join(tempDir, 'ffmpeg.zip');
      const extractDir = path.join(tempDir, 'ffmpeg');
      console.log('Downloading ffmpeg for the Windows package...');
      await download(ffmpegUrl, ffmpegZip);
      if (await sha256(ffmpegZip) !== ffmpegExpected) throw new Error('ffmpeg checksum mismatch');
      fs.mkdirSync(extractDir, { recursive: true });
      execFileSync('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Expand-Archive -LiteralPath '${ffmpegZip.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`
      ], { stdio: 'inherit' });

      const extractedFfmpeg = findFile(extractDir, 'ffmpeg.exe');
      const extractedFfprobe = findFile(extractDir, 'ffprobe.exe');
      if (!extractedFfmpeg || !extractedFfprobe) {
        throw new Error('The downloaded ffmpeg archive does not contain ffmpeg.exe and ffprobe.exe.');
      }
      const license=findFile(extractDir,'LICENSE.txt') || findFile(extractDir,'COPYING.GPLv3');
      if(!license || !fs.readFileSync(license,'utf8').includes('GNU GENERAL PUBLIC LICENSE'))throw Error('Missing FFmpeg license');
      fs.copyFileSync(license,path.join(toolsDir,'LICENSE-FFMPEG.txt'));
      fs.copyFileSync(extractedFfmpeg, ffmpegPath);
      fs.copyFileSync(extractedFfprobe, ffprobePath);
    }

    assertExecutable(ffmpegPath, 'ffmpeg');
    assertExecutable(ffprobePath, 'ffprobe');
    console.log('Windows media tools verified');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

module.exports={download,prepareGallery,galleryLicense};
if(require.main===module)main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
