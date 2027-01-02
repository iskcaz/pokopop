#!/usr/bin/env node
// Resize the approved public PokoPop PNG icon into Android launcher resources.
// Uses only Node built-ins so a clean workspace needs no image package.
import { readFileSync, writeFileSync } from "node:fs";
import { deflateSync, inflateSync } from "node:zlib";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const source = readFileSync(join(root, "apps/mobile-web/public/icon-512.png"));
const signature = Buffer.from([137,80,78,71,13,10,26,10]);
if (!source.subarray(0,8).equals(signature)) throw new Error("PNG 图标签名不正确");
let width=0,height=0,bitDepth=0,colorType=0,interlace=0;
const chunks=[];
for(let offset=8;offset+12<=source.length;){
 const length=source.readUInt32BE(offset),type=source.toString("ascii",offset+4,offset+8),data=source.subarray(offset+8,offset+8+length);
 if(offset+12+length>source.length)throw new Error("PNG 图标已截断");
 if(type==="IHDR"){width=data.readUInt32BE(0);height=data.readUInt32BE(4);bitDepth=data[8];colorType=data[9];interlace=data[12]}
 if(type==="IDAT")chunks.push(data);
 offset+=12+length;if(type==="IEND")break;
}
if(bitDepth!==8||colorType!==6||interlace!==0||!width||!height)throw new Error("需要 8-bit RGBA non-interlaced PNG 图标");
const channels=4,stride=width*channels,filtered=inflateSync(Buffer.concat(chunks));
if(filtered.length!==(stride+1)*height)throw new Error("PNG 图标像素长度不匹配");
const pixels=Buffer.alloc(stride*height);let p=0;
for(let y=0;y<height;y++){
 const filter=filtered[p++],row=y*stride;
 for(let x=0;x<stride;x++){
  const raw=filtered[p++],left=x>=channels?pixels[row+x-channels]:0,up=y?pixels[row-stride+x]:0,upperLeft=y&&x>=channels?pixels[row-stride+x-channels]:0;
  let value=raw;
  if(filter===1)value=(raw+left)&255;
  else if(filter===2)value=(raw+up)&255;
  else if(filter===3)value=(raw+Math.floor((left+up)/2))&255;
  else if(filter===4){const estimate=left+up-upperLeft,dl=Math.abs(estimate-left),du=Math.abs(estimate-up),dul=Math.abs(estimate-upperLeft);value=(raw+(dl<=du&&dl<=dul?left:du<=dul?up:upperLeft))&255}
  else if(filter!==0)throw new Error("PNG filter 不受支持: "+filter);
  pixels[row+x]=value;
 }
}
function crc32(buf){let c=0xffffffff;for(const b of buf){c^=b;for(let k=0;k<8;k++)c=(c>>>1)^((c&1)?0xedb88320:0)}return(c^0xffffffff)>>>0}
function chunk(type,data){const name=Buffer.from(type),out=Buffer.alloc(12+data.length);out.writeUInt32BE(data.length,0);name.copy(out,4);data.copy(out,8);out.writeUInt32BE(crc32(out.subarray(4,8+data.length)),8+data.length);return out}
function encode(w,h,rgba){const ihdr=Buffer.alloc(13);ihdr.writeUInt32BE(w,0);ihdr.writeUInt32BE(h,4);ihdr[8]=8;ihdr[9]=6;const raw=Buffer.alloc((w*4+1)*h);for(let y=0;y<h;y++)rgba.copy(raw,y*(w*4+1)+1,y*w*4,(y+1)*w*4);return Buffer.concat([signature,chunk("IHDR",ihdr),chunk("IDAT",deflateSync(raw,{level:9})),chunk("IEND",Buffer.alloc(0))])}
function resize(sourceW,sourceH,outW,outH,centered=false){
 const out=Buffer.alloc(outW*outH*4),scale=centered?Math.min(outW/sourceW,outH/sourceH):Math.max(outW/sourceW,outH/sourceH);
 const drawW=sourceW*scale,drawH=sourceH*scale,left=(outW-drawW)/2,top=(outH-drawH)/2;
 for(let y=0;y<outH;y++)for(let x=0;x<outW;x++){
  const sx=(x+.5-left)/scale-.5,sy=(y+.5-top)/scale-.5,ix=Math.max(0,Math.min(sourceW-1,Math.floor(sx))),iy=Math.max(0,Math.min(sourceH-1,Math.floor(sy)));
  const fx=Math.max(0,Math.min(1,sx-ix)),fy=Math.max(0,Math.min(1,sy-iy)),dst=(y*outW+x)*4;
  if(x+.5<left||x+.5>=left+drawW||y+.5<top||y+.5>=top+drawH)continue;
  const x1=Math.min(sourceW-1,ix+1),y1=Math.min(sourceH-1,iy+1);
  for(let c=0;c<4;c++){const a=pixels[(iy*sourceW+ix)*4+c],b=pixels[(iy*sourceW+x1)*4+c],d=pixels[(y1*sourceW+ix)*4+c],e=pixels[(y1*sourceW+x1)*4+c];out[dst+c]=Math.round((a*(1-fx)+b*fx)*(1-fy)+(d*(1-fx)+e*fx)*fy)}
 }
 return out;
}
const densities=[["mdpi",1],["hdpi",1.5],["xhdpi",2],["xxhdpi",3],["xxxhdpi",4]];
for(const [density,multiplier] of densities){
 const dir=join(root,"apps/android/android/app/src/main/res",`mipmap-${density}`),size=48*multiplier;
 for(const name of ["ic_launcher.png","ic_launcher_round.png"])writeFileSync(join(dir,name),encode(size,size,resize(width,height,size,size)));
 const canvas=108*multiplier,art=72*multiplier,foreground=Buffer.alloc(canvas*canvas*4),scaled=resize(width,height,art,art);
 for(let y=0;y<art;y++)scaled.copy(foreground,((canvas-art)/2+y)*canvas*4+((canvas-art)/2)*4,y*art*4,(y+1)*art*4);
 writeFileSync(join(dir,"ic_launcher_foreground.png"),encode(canvas,canvas,foreground));
}
console.log("Generated Android PokoPop launcher icons for five densities from the public PNG source.");
