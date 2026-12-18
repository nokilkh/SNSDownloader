const {safeErrorCode}=require('../src/main/sns/diagnostics');
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs/promises');
const manifest=require('./windows-tools.json');
const {versionAtLeast,resolveExecutable}=require('../src/main/sns/sources');
const {sha256,inspectGalleryDlCapabilities}=require('../src/main/sns/galleryRoutes');

const {validateManifest}=require('./tool-manifest');

async function verifyBinary(file,entry,{limit=64*1024*1024}={}){
  const stat=await fs.lstat(file);
  assert.ok(stat.isFile() && stat.nlink===1 && stat.size>256 && stat.size<=limit &&
    (!entry.bytes || stat.size===entry.bytes),'Invalid binary size');
  if(process.platform==='win32')await require('../src/main/sns/windowsAcl').assertPlainWindowsFile(file);
  assert.equal(await sha256(file),entry.sha256,'Executable checksum mismatch');
  await verifyPeX64(file);
}

async function verifyPeX64(file){
  const stat=await fs.lstat(file);
  assert.ok(stat.isFile() && stat.size>=64,'Invalid PE executable');
  const handle=await fs.open(file,'r');
  try{
    const header=Buffer.alloc(64);
    assert.equal((await handle.read(header,0,64,0)).bytesRead,64);
    assert.equal(header.readUInt16LE(),0x5a4d,'Missing MZ');
    const start=header.readUInt32LE(60);
    assert.ok(start>=64 && start+26<=stat.size,'Invalid PE header');
    assert.equal((await handle.read(header,0,26,start)).bytesRead,26);
    assert.equal(header.readUInt32LE(),0x4550,'Missing PE');
    assert.equal(header.readUInt16LE(4),0x8664,'Expected x64');
    const sections=header.readUInt16LE(6),optionalSize=header.readUInt16LE(20);
    assert.ok(sections>=1 && sections<=96 && optionalSize>=112 &&
      start+24+optionalSize+sections*40<=stat.size,'Invalid PE section table');
    assert.equal(header.readUInt16LE(24),0x20b,'Expected PE32+');
  }finally{await handle.close();}
}

async function checkRoutes(file,entry,runner){
  if(entry)await verifyBinary(file,entry);
  const digest=await sha256(file);
  const {version,x}=await inspectGalleryDlCapabilities(file,{runner});
  assert.match(version,/^\d+\.\d+\.\d+$/);
  if(entry)assert.equal(version,entry.version);
  assert.ok(versionAtLeast(version),'Unsupported gallery-dl version');
  assert.equal(x.profile,'combined-tweets','Unverified gallery-dl routes');
  assert.equal(await sha256(file),digest,'Executable changed during probe');
  return {version,digest,profile:x.profile};
}
module.exports={validateManifest,verifyBinary,verifyPeX64,checkRoutes,inspectGalleryDlCapabilities};
async function main(){
  const win=process.platform==='win32' && !process.argv.includes('--system');
  const entry=win?validateManifest(manifest):null;
  const file=win?path.resolve('resources/tools/windows',entry.file):resolveExecutable('gallery-dl')?.path;
  if(!file)throw Error('missing-tool');
  console.log(await checkRoutes(file,entry));
}
if(require.main===module)main().catch(error=>{
  console.error('Route check',safeErrorCode(error));
  process.exitCode=1;
});
