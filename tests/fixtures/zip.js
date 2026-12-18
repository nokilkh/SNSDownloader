const {crc32,deflateRawSync}=require('node:zlib');

// Generate small archives in memory. Expose both headers for independent corruption.
function archive(entries,{zip64End=false}={}){
  const locals=[], central=[];
  let offset=0;
  for(const item of entries){
    const {name,body='',method=0,descriptor=false,zip64=false,attributes=0,flags=0}=item;
    const raw=Buffer.from(name), input=Buffer.from(body);
    const payload=method===8?deflateRawSync(input):input;
    const crc=crc32(input);
    const head=Buffer.alloc(30), record=Buffer.alloc(46);
    head.writeUInt32LE(0x04034b50);
    head.writeUInt16LE(zip64?45:20,4);
    head.writeUInt16LE(flags|0x800|(descriptor?8:0),6);
    head.writeUInt16LE(method,8);
    head.writeUInt32LE(descriptor?0:crc,14);
    head.writeUInt32LE(zip64?0xffffffff:descriptor?0:payload.length,18);
    head.writeUInt32LE(zip64?0xffffffff:descriptor?0:input.length,22);
    head.writeUInt16LE(raw.length,26);
    function extra(central){
      if(!zip64)return item.extra || Buffer.alloc(0);
      const data=Buffer.alloc(central?28:20);
      data.writeUInt16LE(1);
      data.writeUInt16LE(data.length-4,2);
      data.writeBigUInt64LE(BigInt(input.length),4);
      data.writeBigUInt64LE(BigInt(payload.length),12);
      if(central)data.writeBigUInt64LE(BigInt(offset),20);
      return data;
    }
    const localExtra=extra(false), centralExtra=extra(true);
    head.writeUInt16LE(localExtra.length,28);
    record.writeUInt32LE(0x02014b50);
    head.copy(record,6,4);
    record.writeUInt32LE(crc,16);
    record.writeUInt32LE(zip64?0xffffffff:payload.length,20);
    record.writeUInt32LE(zip64?0xffffffff:input.length,24);
    record.writeUInt16LE(centralExtra.length,30);
    record.writeUInt32LE(attributes>>>0,38);
    record.writeUInt32LE(zip64?0xffffffff:offset,42);
    let tail=Buffer.alloc(0);
    if(descriptor){
      tail=Buffer.alloc(zip64?24:16);
      tail.writeUInt32LE(0x08074b50);
      tail.writeUInt32LE(crc,4);
      tail.writeUInt32LE(payload.length,8);
      tail.writeUInt32LE(input.length,zip64?16:12);
      if(descriptor==='unsigned')tail=tail.subarray(4);
    }
    item.edit?.({head,record,raw,payload,tail,centralExtra,localExtra});
    const bytes=Buffer.concat([head,Buffer.from(item.localName??name),localExtra,payload,tail]);
    locals.push(bytes);
    offset+=bytes.length;
    central.push(record,raw,centralExtra);
  }
  const dir=Buffer.concat(central), end=Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length,8);
  end.writeUInt16LE(entries.length,10);
  end.writeUInt32LE(dir.length,12);
  end.writeUInt32LE(offset,16);
  const records=[];
  if(zip64End){
    const wide=Buffer.alloc(76);
    wide.writeUInt32LE(0x06064b50);
    wide.writeUInt32LE(44,4);
    wide.writeUInt32LE(entries.length,24);
    wide.writeUInt32LE(entries.length,32);
    wide.writeUInt32LE(dir.length,40);
    wide.writeUInt32LE(offset,48);
    wide.writeUInt32LE(0x07064b50,56);
    wide.writeUInt32LE(offset+dir.length,64);
    wide.writeUInt32LE(1,72);
    records.push(wide);
    end.fill(255,8,20);
  }
  return Buffer.concat([...locals,dir,...records,end]);
}
module.exports={archive};
