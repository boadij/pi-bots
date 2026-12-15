import { createRequire } from "node:module";
import { writeFileSync } from "node:fs";
import { createHash } from "node:crypto";

const palette = ['f8f2e9','b978ed','35aff0','ff8429','71eac0','288df1','98f5ef','fa59a6','ffca25'];
const rgb = (hex: string) => Buffer.from(hex, 'hex');
const pastels = ['dfd0f2','f0cad9','c9e3da','cadcf4','f0ddb3','d7e3bd','efcbb7','d9d9e3'];
const ink = rgb('032c34'), eyes = rgb('fff8ee');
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
// Rounded strokes for the silhouette and eye expressions.
function stroke(x: number, y: number, ax: number, ay: number, bx: number, by: number, r: number) {
  const dx=bx-ax,dy=by-ay,t=Math.max(0,Math.min(1,((x-ax)*dx+(y-ay)*dy)/(dx*dx+dy*dy)));
  return (x-ax-t*dx)**2+(y-ay-t*dy)**2<=r*r;
}
const star = [[0,-6],[1.8,-1.9],[6,-1.8],[2.8,1.2],[3.7,5.2],[0,3],[-3.7,5.2],[-2.8,1.2],[-6,-1.8],[-1.8,-1.9]];
function inside(x: number, y: number, vertices: number[][]) {
  let hit=false;
  for(let j=0,k=vertices.length-1;j<vertices.length;k=j++) {
    const [a,b]=vertices[j], [c,d]=vertices[k];
    if((b>y)!==(d>y) && x<a+(c-a)*(y-b)/(d-b)) hit=!hit;
  }
  return hit;
}
const sparkle: number[][] = [[0,-7]];
for (const [a,b] of [[[1,-1],[6,0]],[[1,1],[0,7]],[[-1,1],[-6,0]],[[-1,-1],[0,-7]]]) {
  const p=sparkle.at(-1)!;
  for(let i=1;i<=16;i++) {
    const t=i/16,u=1-t;
    sparkle.push(p.map((v,j)=>u*u*v+2*u*t*a[j]+t*t*b[j]));
  }
}
const arch = Array.from({length:17},(_,i): [number, number]=>{const t=i/16; return [-4.5+9*t,2-20*t*(1-t)];});
function eye(x: number, y: number, expression: number, left: boolean) {
  if(Math.abs(x)>6.5||Math.abs(y)>8) return false;
  switch(expression) {
    case 1: case 6: return arch.slice(1).some(([a,b],i)=>stroke(x,expression===6?-y:y,...arch[i],a,b,1.75));
    case 2: return rounded(x,y,3.5,left?4.5:7,3.5);
    case 3: return rounded(x,y,5.5,2,2);
    case 4: return x*x+y*y<=4.3**2;
    case 5: return stroke(x,y,-4.5,3,0,-3,1.65)||stroke(x,y,0,-3,4.5,3,1.65);
    case 7: return inside(x,y,star);
    case 8: return inside(x,y,sparkle);
    case 9: return rounded(x,y,4.5,4.5,1);
    case 10: return stroke(x,y,-3.5,-3.5,3.5,3.5,1.75)||stroke(x,y,-3.5,3.5,3.5,-3.5,1.75);
    default: return rounded(x,y,3.5,7,3.5);
  }
}
export function generateAvatar(handle: string): Buffer {
  const name = handle.replace(/^@/, "").toLowerCase();
  if (!/^[a-z0-9_]{1,32}$/.test(name)) throw new Error("Invalid Telegram bot handle.");
  // A local development checkout can run Pi without installing the cosmetic encoder.
  const jpeg = createRequire(import.meta.url)("jpeg-js") as typeof import("jpeg-js");
  const h = createHash("sha256").update(name).digest();
  const background=rgb(pastels[h[5]%pastels.length]);
  const body=rgb(palette[h[0]%palette.length]);
  const angle=(h[1]%5-2)*5*Math.PI/180;
  const expression=h[2]%11;
  const cos=Math.cos(angle), sin=Math.sin(angle);
  const raw=Buffer.alloc(size*size*4,255);
  const vertices=outline.map(([u,v])=>[u*cos-v*sin,u*sin+v*cos]);
  const spans=Array.from({length:size*2},(_,i)=>{
    const y=(i+.5-size)*60/size-1, hits: number[]=[], edges: number[][]=[];
    for(let j=0,k=vertices.length-1;j<vertices.length;k=j++) {
      const [a,b]=vertices[j], [c,d]=vertices[k];
      if((b>y)!==(d>y)) hits.push(a+(c-a)*(y-b)/(d-b));
      if (Math.min(b,d)-.75<=y && y<=Math.max(b,d)+.75 && (a!==c||b!==d)) edges.push([a,b,c,d]);
    }
    return { hits, edges };
  });
  for(let y=0;y<size;y++) for(let x=0;x<size;x++) {
    const sum=[0,0,0];
    for(const dy of [.25,.75]) for(const dx of [.25,.75]) {
      const a=(x+dx-size/2)*120/size,b=(y+dy-size/2)*120/size-1;
      const u=a*cos+b*sin,v=-a*sin+b*cos;
      let color=background;
      const {hits,edges}=spans[y*2+(dy===.75?1:0)];
      if(edges.some(([x1,y1,x2,y2])=>a>=Math.min(x1,x2)-.75 && a<=Math.max(x1,x2)+.75 && stroke(a,b,x1,y1,x2,y2,.75))) {
        color=ink;
      } else if(hits.filter(t=>t>a).length%2) {
        color=body;
        if(rounded(u,v+6,19,13,11)) {
          color=ink;
          if (eye(u-7.5,v+6,expression,false)||eye(u+7.5,v+6,expression,true)) color=eyes;
        }
      }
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
