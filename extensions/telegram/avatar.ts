import { createRequire } from "node:module";
import { writeFileSync } from "node:fs";
import { createHash } from "node:crypto";

const palette = ['f8f2e9','b978ed','35aff0','ff8429','71eac0','288df1','98f5ef','fa59a6','ffca25'];
const rgb = (hex: string) => Buffer.from(hex, 'hex');
const background = rgb('032c34'), eyes = rgb('fff8ee');
const size = 512;
const outline: number[][] = [[0,-35]];
// Rounded pi crossbar and two substantial, separated legs.
for (const [a,b,c] of [
  [[-20,-35],[-39,-30],[-44,-18]],
  [[-52,-2],[-38,5],[-27,-3]],
  [[-29,6],[-38,19],[-35,27]],
  [[-32,36],[-24,39],[-17,35]],
  [[-8,31],[-7,17],[0,17]],
  [[7,17],[7,31],[16,34]],
  [[25,38],[35,31],[34,20]],
  [[34,11],[31,2],[29,-3]],
  [[39,1],[48,-6],[44,-17]],
  [[40,-30],[20,-35],[0,-35]],
]) {
  const p = outline.at(-1)!;
  for (let i=1;i<=32;i++) {
    const t=i/32, u=1-t;
    outline.push(p.map((v,j)=>u**3*v+3*u*u*t*a[j]+3*u*t*t*b[j]+t**3*c[j]));
  }
}
// Signed distance to a rounded rectangle.
function rounded(x: number, y: number, w: number, h: number, r: number) {
  const a=Math.abs(x)-w+r,b=Math.abs(y)-h+r;
  return Math.hypot(Math.max(a,0),Math.max(b,0))+Math.min(Math.max(a,b),0)<=r;
}
// Rounded strokes for chevrons and the occasional three-ray accent.
function stroke(x: number, y: number, ax: number, ay: number, bx: number, by: number, r: number) {
  const dx=bx-ax,dy=by-ay,t=Math.max(0,Math.min(1,((x-ax)*dx+(y-ay)*dy)/(dx*dx+dy*dy)));
  return (x-ax-t*dx)**2+(y-ay-t*dy)**2<=r*r;
}
function star(x: number, y: number) {
  const a=((Math.atan2(y,x)+Math.PI/2)%(2*Math.PI)+2*Math.PI)%(Math.PI*2/5);
  const t=Math.min(a,Math.PI*2/5-a),q=Math.PI/5;
  return Math.hypot(x,y)<=4.8*2.15*Math.sin(q)/(2.15*Math.sin(q-t)+4.8*Math.sin(t));
}
function eye(x: number, y: number, expression: number, left: boolean) {
  switch(expression) {
    case 1: return Math.abs(Math.hypot(x,y-2)-3.4)<=1.25 && y<=2;
    case 2: return rounded(x,y,2.4,left?3.2:5.4,2.4);
    case 3: return rounded(x,y,3,1.35,1.35);
    case 4: return x*x+y*y<=3**2;
    case 5: return stroke(x,y,-3.3,2,0,-3,1.3)||stroke(x,y,0,-3,3.3,2,1.3);
    case 6: return Math.abs(Math.hypot(x,y+2)-3.4)<=1.25 && y>=-2;
    case 7: return Math.abs(x)<5&&Math.abs(y)<5&&star(x,y);
    default: return rounded(x,y,2.4,5.4,2.4);
  }
}
export function generateAvatar(handle: string): Buffer {
  const name = handle.replace(/^@/, "").toLowerCase();
  if (!/^[a-z0-9_]{1,32}$/.test(name)) throw new Error("Invalid Telegram bot handle.");
  // A local development checkout can run Pi without installing the cosmetic encoder.
  const jpeg = createRequire(import.meta.url)("jpeg-js") as typeof import("jpeg-js");
  const h = createHash("sha256").update(name).digest();
  const body=rgb(palette[h[0]%palette.length]);
  const angle=(h[1]%5-2)*5*Math.PI/180;
  const expression=h[2]%8, rays=h[3]%4===0, side=h[4]%2?1:-1;
  const cos=Math.cos(angle), sin=Math.sin(angle);
  const raw=Buffer.alloc(size*size*4,255);
  const vertices=outline.map(([u,v])=>[u*cos-v*sin,u*sin+v*cos]);
  const spans=Array.from({length:size*2},(_,i)=>{
    const y=(i+.5-size)*56/size, hits: number[]=[];
    for(let j=0,k=vertices.length-1;j<vertices.length;k=j++) {
      const [a,b]=vertices[j], [c,d]=vertices[k];
      if((b>y)!==(d>y)) hits.push(a+(c-a)*(y-b)/(d-b));
    }
    return hits.sort((a,b)=>a-b);
  });
  for(let y=0;y<size;y++) for(let x=0;x<size;x++) {
    const sum=[0,0,0];
    for(const dy of [.25,.75]) for(const dx of [.25,.75]) {
      const a=(x+dx-size/2)*112/size,b=(y+dy-size/2)*112/size;
      const u=a*cos+b*sin,v=-a*sin+b*cos;
      let color=background;
      if(spans[y*2+(dy===.75?1:0)].filter(t=>t>a).length%2) {
        color=body;
        if(rounded(u,v,17.5,10.5,9)) color=background;
        if (eye(u-6.7,v,expression,false)||eye(u+6.7,v,expression,true)) color=eyes;
      }
      if(rays && v<-30 && (stroke(side*u,v,14,-39,14,-47,1.65)||stroke(side*u,v,22,-38,25,-44,1.65)||stroke(side*u,v,29,-35,34,-39,1.65))) color=eyes;
      for(let c=0;c<3;c++) sum[c]+=color[c];
    }
    for(let c=0;c<3;c++) raw[(y*size+x)*4+c]=Math.round(sum[c]/4);
  }
  return jpeg.encode({ data: raw, width: size, height: size }, 95).data;
}

if (import.meta.main) {
  const [, , handle, output = "avatar.jpg"] = process.argv;
  if (!handle) throw new Error("Usage: node avatar.ts @bot_handle [avatar.jpg]");
  writeFileSync(output, generateAvatar(handle));
}
