const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {execFileSync}=require('node:child_process');
const pkg=require('../package.json'),lock=require('../package-lock.json');
const {MIN_X_GALLERY_DL_VERSION,versionAtLeast}=require('../src/main/sns/sources');
assert.match(pkg.version,/^2\.\d+\.\d+$/);assert.equal(lock.version,pkg.version);assert.equal(lock.packages[''].version,pkg.version);
assert.equal(pkg.name,'sns-downloader');
assert.equal(pkg.build.appId,'com.nokilkh.snsdownloader');assert.equal(pkg.productName,'SNS Downloader');
assert.equal(pkg.main,'src/main/sns/main.js');
assert.deepEqual(pkg.build.files,['src/main/sns/**/*','src/renderer/sns/**/*','package.json','README.md','LICENSE','!**/*.test.js']);
for(const entry of ['src/main/sns/preload.js','src/renderer/sns/index.html','src/renderer/sns/app.js','src/renderer/sns/styles.css'])assert.ok(fs.existsSync(entry),entry);
const winPrep=fs.readFileSync(path.join(__dirname,'prepare-windows-tools.js'),'utf8');
const pinnedGalleryDl=/const galleryDlVersion = '([^']+)';/.exec(winPrep)?.[1];
assert.ok(versionAtLeast(pinnedGalleryDl,MIN_X_GALLERY_DL_VERSION),`Windows gallery-dl version (${pinnedGalleryDl}) must be >= ${MIN_X_GALLERY_DL_VERSION}`);
// Validate contents of every built ASAR, rather than relying on ignore patterns alone.
if(process.argv.includes('--packages')) {
  const asar=require('@electron/asar');let checked=0,windowsChecked=0;
  const walk=dir=>{for(const entry of fs.readdirSync(dir,{withFileTypes:true})){const file=path.join(dir,entry.name);if(entry.isDirectory())walk(file);else if(entry.name==='app.asar'){
    const files=asar.listPackage(file).map(name=>name.replace(/\\/g,'/'));for(const name of files)assert.ok(!/\/(?:\.private-v2|deployment|exported|\.backup-state)\/|deployment-access|session\.json|admin-password/.test(name),name);
    for(const name of files)assert.ok(/^\/(?:src|node_modules)(?:\/|$)|^\/(?:package.json|README.md|LICENSE)$/.test(name),name);
    for(const name of files.filter(n=>n.startsWith('/src/')))assert.ok(/^\/src\/(?:main|renderer)(?:\/sns(?:\/|$)|$)/.test(name),name);
    for(const name of files.filter(n=>n.startsWith('/node_modules/')))assert.ok(!/^\/node_modules\/cheerio(?:\/|$)/.test(name),name);
    const packed=JSON.parse(asar.extractFile(file,'package.json'));assert.equal(packed.version,pkg.version);
    const normalizedPath=file.replace(/\\/g,'/');
    const appDir=path.dirname(path.dirname(file));
    const tools=path.join(path.dirname(file),'tools/windows');
    const isWindowsPackage=/(?:^|\/)win(?:-(?:ia32|arm64))?-unpacked\//.test(normalizedPath) || fs.existsSync(path.join(appDir,'SNS Downloader.exe'));
    if(isWindowsPackage || fs.existsSync(tools)){
      assert.ok(fs.existsSync(tools),`Missing bundled Windows tools directory for ${file}`);
      for(const name of ['yt-dlp.exe','gallery-dl.exe','ffmpeg.exe','ffprobe.exe','deno.exe','LICENSE-DENO.txt'])assert.ok(fs.existsSync(path.join(tools,name)),`Missing bundled tool: ${name}`);
      if(process.platform==='win32'){
        const ver=execFileSync(path.join(tools,'gallery-dl.exe'),['--version'],{encoding:'utf8'}).trim();
        assert.ok(versionAtLeast(ver,MIN_X_GALLERY_DL_VERSION),`Bundled gallery-dl.exe (${ver}) must be >= ${MIN_X_GALLERY_DL_VERSION}`);
      }
      windowsChecked++;
    }
    checked++;
  }}};
  walk('dist');assert.ok(checked>0,'No packaged app.asar found');
  if(process.argv.includes('--windows') || process.platform==='win32'){
    assert.ok(windowsChecked>0,'Expected at least one Windows packaged app.asar with bundled tools');
  }
  console.log(`Verified ${checked} packaged app.asar archive(s) (${windowsChecked} Windows package(s)).`);
}
console.log('Release identity, version and package boundaries verified.');
