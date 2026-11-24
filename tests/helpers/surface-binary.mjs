function envelope(magic, header, columns) {
  const metadata=Buffer.from(JSON.stringify(header));
  const prefix=Buffer.alloc(8);
  prefix.write(magic);
  prefix.writeUInt32LE(metadata.length,4);
  return Buffer.concat([prefix,metadata,...columns]);
}

// This fixture writer uses Buffer's scalar writes before transposing columns.
function shuffle(values, width, method) {
  const row=Buffer.alloc(width), result=Buffer.alloc(width*values.length);
  for(const [i,value] of values.entries()) {
    row[method](value,0);
    for(let byte=0;byte<width;byte++)result[byte*values.length+i]=row[byte];
  }
  return result;
}

export function encodeCoreFixture(header,{bitmap,packed,score,fraction}) {
  return envelope('OSM3',header,[Buffer.from(bitmap),
    shuffle(packed,header.memberBytes,header.memberBytes===2?'writeUInt16LE':'writeUInt32LE'),
    shuffle(score,header.scoreBytes,header.scoreBytes===4?'writeInt32LE':'writeDoubleLE'),
    ...(fraction?[shuffle(fraction,8,'writeDoubleLE')]:[])]);
}

export function encodeFactorFixture(header,values) {
  return envelope('OSF3',header,[shuffle(values,8,'writeDoubleLE')]);
}

export const binary = (buffer, headers={}) => new Response(buffer,{headers:{'content-type':'application/octet-stream',...headers}});
