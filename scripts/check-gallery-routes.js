const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs/promises');
const manifest=require('./windows-tools.json');
const {versionAtLeast,resolveExecutable}=require('../src/main/sns/sources');
const {sha256,inspectGalleryDlCapabilities}=require('../src/main/sns/galleryRoutes');

function validateManifest(data,{release=false}={}){
  assert.equal(data.schema,1);
  const entry=data.galleryDl;
  assert.match(entry.version,/^\d+\.\d+\.\d+$/);
  assert.ok(versionAtLeast(entry.version));
  assert.equal(entry.architecture,'x64');
  assert.equal(entry.file,'gallery-dl.exe');
  assert.equal(entry.url,'https://codeberg.org/mikf/gallery-dl/releases/download/v'+entry.version+'/'+entry.file);
  for(const hash of [entry.sha256,entry.licenseSha256])assert.match(hash,/^[a-f0-9]{64}$/);
  assert.ok(['candidate','verified'].includes(entry.verification));
  if(release)assert.equal(entry.verification,'verified','Windows gallery-dl is still a candidate');
  return entry;
}

async function verifyBinary(file,entry){
  const stat=await fs.lstat(file);
  assert.ok(stat.isFile() && stat.size>256 && stat.size<=64*1024*1024,'Invalid binary size');
  assert.equal(await sha256(file),entry.sha256,'gallery-dl checksum mismatch');
  await verifyPeX64(file);
}

async function verifyPeX64(file){
  const stat=await fs.lstat(file);
  assert.ok(stat.isFile() && stat.size>=64,'Invalid PE executable');
  const handle=await fs.open(file,'r');
  try{
    const header=Buffer.alloc(64);
    await handle.read(header,0,64,0);
    assert.equal(header.readUInt16LE(),0x5a4d,'Missing MZ');
    const start=header.readUInt32LE(60);
    assert.ok(start>=64 && start+26<=stat.size,'Invalid PE header');
    await handle.read(header,0,26,start);
    assert.equal(header.readUInt32LE(),0x4550,'Missing PE');
    assert.equal(header.readUInt16LE(4),0x8664,'Expected x64');
    assert.equal(header.readUInt16LE(24),0x20b,'Expected PE32+');
  }finally{await handle.close();}
}

async function checkRoutes(file,entry,runner){
  if(entry)await verifyBinary(file,entry);
  const digest=await sha256(file);
  const {version,x}=await inspectGalleryDlCapabilities(file,{runner});
  if(entry)assert.equal(version,entry.version);
  assert.ok(versionAtLeast(version),'Unsupported gallery-dl version');
  assert.equal(x.profile,'combined-tweets','Unverified gallery-dl routes');
  assert.equal(await sha256(file),digest,'Executable changed during probe');
  return {version,digest,profile:x.profile};
}
module.exports={validateManifest,verifyBinary,verifyPeX64,checkRoutes,inspectGalleryDlCapabilities};
if(require.main===module){
  const win=process.platform==='win32' && !process.argv.includes('--system');
  const entry=win?validateManifest(manifest):null;
  const file=win?path.resolve('resources/tools/windows',entry.file):resolveExecutable('gallery-dl')?.path;
  if(!file)throw Error('Missing gallery-dl');
  checkRoutes(file,entry).then(console.log).catch(error=>{console.error(error.message);process.exitCode=1;});
}
