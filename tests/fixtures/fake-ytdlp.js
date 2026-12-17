const fs=require('node:fs');
const args=process.argv.slice(2);
const out=args[args.indexOf('-o')+1].replace('%(ext)s','mp4');
fs.copyFileSync(process.env.SNS_TEST_VIDEO,out);
process.stdout.write(JSON.stringify({filepath:out,width:1080,height:1920}));
