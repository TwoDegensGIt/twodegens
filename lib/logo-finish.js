import { Worker, workerData, parentPort, isMainThread } from 'node:worker_threads';
import { decodePng, pngSize, iconPng } from './png.js';
import { createSurface, fill, circle, ring, picture, polygon, mix } from './raster.js';

const ink=[16,14,41], cream=[255,249,233], gold=[255,219,96], mint=[110,245,202];
const colors=[
  [[78,49,171],[125,86,240],gold],
  [[255,134,72],[255,221,89],cream],
  [[29,171,160],mint,gold],
  [[219,62,105],[255,141,105],cream],
  [[24,20,61],[61,54,138],mint],
  [[73,115,244],[87,222,255],cream],
  [[150,49,182],[246,114,236],gold],
  [[248,189,107],cream,mint],
  [[32,103,161],[124,95,244],cream],
  [[251,81,86],gold,mint],
];

function sparkle(s,x,y,r,tint) {
  for(const [size,paint] of [[r,ink],[r*.68,tint]]){
    for(const a of [-1,1]) for(const b of [-1,1]){
      const p=[x+a*.25*size,y+b*.26*size];
      polygon(s,{points:[[x,y],[x+a*size,y],p],paint});
      polygon(s,{points:[[x,y],p,[x,y+b*size*1.17]],paint});
    }
  }
}

// Paint full-bleed squares. The subject and highlights stay within a circular crop.
export function finishLogos(bytes,start,count) {
  const {width,height}=pngSize(bytes);
  if(width>1024||height>1024||width<32||height<32)throw Error('Invalid sticker size');
  const img=decodePng(bytes);
  const out=[];
  for(let n=start;n<start+count;n++){
    const [base,light,accent]=colors[n%colors.length];
    const s=createSurface(320,320);
    const style=n%4;
    fill(s,(x,y)=>{
      const r=Math.hypot(x-160,y-160);
      const ray=Math.cos(Math.atan2(y-160,x-160)*18+.45)>0;
      const v=style===0 ? .18+.46*(1-r/230)+(ray?.32:0)
        :style===1 ? (x+y<280?.93:x+y<417?.71:.44)
        :style===2 ? (r<112?.7:r<144?.94:.4)
        : .95-.65*y/320;
      return mix(base,light,v);
    });
    if(style===2)ring(s,{cx:160,cy:160,r:142,width:4,paint:ink});
    for(let x=0;x<320;x+=10)for(let y=0;y<320;y+=10){
      const r=Math.hypot(x-160,y-160);
      if(r>96)circle(s,{cx:x+(y%20?5:0),cy:y,r:Math.min(2.7,(r-96)*.046),paint:ink,opacity:.14});
    }
    if(style===1||style===3)for(let j=0;j<13;j++){
      const a=j*2*Math.PI/13+.13;
      const point=(r,t)=>[160+Math.cos(t)*r,160+Math.sin(t)*r];
      polygon(s,{points:[point(105,a),point(148,a+.04),point(114,a+.075)],paint:cream,opacity:.93});
    }
    const w=[268,251,235,269][style];
    picture(s,{img,cx:160,cy:160,w,h:w,angle:[0,10,-8,4][style]});
    sparkle(s,66,86,17,accent);
    sparkle(s,257,222,20,cream);
    sparkle(s,236,251,9,accent);
    out.push('data:image/png;base64,'+iconPng(s).toString('base64'));
  }
  return out;
}

// Keep PNG processing off the room and escrow event loop.
export function renderLogos(bytes,start,count) {
  return work({bytes,start,count});
}

// The metadata export is local and uses no additional image generation.
let publishing = Promise.resolve();
export function publishLogo(bytes) {
  const result = publishing.then(()=>work({bytes,publish:true}));
  publishing=result.then(()=>{},()=>{});
  return result;
}
function work(job) {
  return new Promise((resolve,reject)=>{
    const worker=new Worker(new URL(import.meta.url),{workerData:job,env:{},execArgv:[]});
    worker.once('message',resolve);
    worker.once('error',reject);
    worker.once('exit',()=>reject(Error('Logo worker closed')));
  });
}
if(!isMainThread && workerData?.bytes) {
  const bytes=Buffer.from(workerData.bytes);
  if(workerData.publish) {
    const s=createSurface(1000,1000);
    picture(s,{img:decodePng(bytes),cx:500,cy:500,w:1004,h:1004});
    parentPort.postMessage(iconPng(s));
  } else parentPort.postMessage(finishLogos(bytes,workerData.start,workerData.count));
}
