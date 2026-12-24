import { createRequire } from "node:module";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";

const palette = ['f8f2e9','b978ed','35aff0','ff8429','71eac0','288df1','98f5ef','fa59a6','ffca25'];
type Rgb = readonly number[];
const rgb = (hex: string): Rgb => { const b = Buffer.from(hex, 'hex'); return [b[0], b[1], b[2]]; };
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

export type AvatarEnvironment = "windows" | "macos" | "linux" | "docker" | "default";

// Coarse generation-time environment only. Detection runs when an avatar is
// generated without an explicit environment, never on import. The marker
// probe is lazy and Linux-only; a missing or unavailable marker means linux.
export function detectEnvironment(
  platform: string = process.platform,
  dockerMarkerPresent: () => boolean = () => existsSync("/.dockerenv"),
): AvatarEnvironment {
  switch (platform) {
    case "darwin": return "macos";
    case "win32": return "windows";
    case "linux": {
      try { return dockerMarkerPresent() ? "docker" : "linux"; }
      catch { return "linux"; }
    }
    default: return "default";
  }
}

const blend = (a: Rgb, b: Rgb, t: number): Rgb => [a[0] + (b[0]-a[0])*t, a[1] + (b[1]-a[1])*t, a[2] + (b[2]-a[2])*t];
const white: Rgb = [255,255,255];

function windowsScene(x: number, y: number): Rgb {
  if (Math.abs(x) < 11 || Math.abs(y) < 11) return [229,254,255];
  if (x < 0) return y < 0 ? [144,216,241] : [88,144,206];
  return y < 0 ? [109,177,234] : [72,103,171];
}

// Lightweight frost wallpaper; no Apple icon and no full-size buffers.
function macosScene(x: number, y: number): Rgb {
  const t = Math.min(1, Math.sqrt((x+116)**2+(y+146)**2)/404);
  const bg = t < .5 ? blend([249,240,244],[231,212,226],2*t) : blend([231,212,226],[194,165,190],2*t-1);
  if (y >= -132) return y < -121 ? blend(bg,[107,62,60],(-121-y)*.023) : bg;
  const u = x - 94*Math.max(-1,Math.min(1,Math.round(x/94))), v = y+186, d = u*u+v*v;
  const bar = blend(bg,white,y < -134 ? .59 : .92);
  if (d > 1225) return blend(bar,[74,42,66],Math.max(0,1-(u*u+(v-5)**2)/1850)*.62);
  const base = x < -47 ? [253,54,49] : x > 47 ? [13,198,70] : [255,175,2];
  const streak = Math.max(0,1-Math.abs(v+.46*u+17)/6);
  return blend(base,white,Math.min(1,.05+Math.max(0,-v/100)+.34*streak+Math.max(0,(d-930)/940)));
}

function linuxScene(x: number, y: number, sin: number): Rgb {
  const q = x + Math.min(0, sin*128);
  // Bounded prompt check: the strokes and underscore cannot reach outside this box.
  if (q > -70 && q < 65 && y > 165 && y < 240 && (stroke(q,y,-51,181,-24,202,9) || stroke(q,y,-24,202,-51,223,9) || (-4 < q && q < 52 && 210 < y && y < 226))) return [239,255,246];
  if (y > 124) return [63,67,74];
  if (y < -96-.36*x) return [181,250,255];
  if (y < -24-.36*x) return [73,221,236];
  return [108,191,213];
}

const dockerBubbles: Array<[number, number, number]> = [[-194,62,41],[-218,-13,22],[102,-169,43],[45,-218,20]];
const dockerHull: number[][] = [[-86,3],[86,3],[59,33],[-60,33]];
function dockerScene(x: number, y: number, sinA: number, sinB: number): Rgb {
  let color: Rgb = [184,221,248];
  if (y > 50+19*sinA) color = [117,194,238];
  if (y > 108+25*sinB) color = [72,143,214];
  for (const [cx,cy,r] of dockerBubbles) {
    if ((x-cx)**2+(y-cy)**2 < r*r) {
      const hx = cx-.29*r, hy = cy-.32*r;
      color = (x-hx)**2+(y-hy)**2 < (.32*r)**2 ? [255,251,240] : [86,181,231];
    }
  }
  // Three cargo blocks above a tapered hull in the lower water.
  const sy = y-182;
  if (sy >= -31 && sy <= 33 && x >= -86 && x <= 86) {
    const cargo = sy <= -6 && ((-64 <= x && x <= -26) || (-17 <= x && x <= 21) || (30 <= x && x <= 68));
    if (cargo || (sy >= 3 && inside(x,sy,dockerHull))) color = [255,251,240];
  }
  return color;
}

// Procedural Linux companion inspired by Tux, the Linux mascot created by
// Larry Ewing with GIMP. This original procedural shape implies no endorsement.
const tuxBody: number[][] = [[0,-45]];
for (const [a,b,c] of [
  [[14,-45],[20,-36],[20,-23]],
  [[20,-10],[35,-5],[35,17]],
  [[35,34],[20,40],[0,40]],
]) {
  const p = tuxBody.at(-1)!;
  for (let i=1;i<=16;i++) {
    const t=i/16, u=1-t;
    tuxBody.push(p.map((v,j)=>u**3*v+3*u*u*t*a[j]+3*u*t*t*b[j]+t**3*c[j]));
  }
}

export function shuffleAvatar(): Buffer {
  return renderAvatar(randomUUID());
}

export function renderAvatar(seed: string, environment: AvatarEnvironment = detectEnvironment()): Buffer {
  // A local development checkout can run Pi without installing the cosmetic encoder.
  const jpeg = createRequire(import.meta.url)("jpeg-js") as typeof import("jpeg-js");
  const h = createHash("sha256").update(seed).digest();
  const background=rgb(pastels[h[5]%pastels.length]);
  const body=rgb(palette[h[0]%palette.length]);
  const angle=(h[1]%5-2)*5*Math.PI/180;
  const expression=h[2]%11;
  const cos=Math.cos(angle), sin=Math.sin(angle);
  const raw=Buffer.alloc(size*size*4,255);
  const vertices=outline.map(([u,v])=>[u*cos-v*sin,u*sin+v*cos]);
  const scale = environment === "macos" ? .96 : 1;
  const yOffset = environment === "macos" ? 32 : environment === "docker" ? -39 : 0;
  const radius = environment === "macos" ? .77 : .75;
  const spans=Array.from({length:size*2},(_,i)=>{
    const y=((i+.5-size)/2-yOffset)*120/size/scale-1, hits: number[]=[], edges: number[][]=[];
    for(let j=0,k=vertices.length-1;j<vertices.length;k=j++) {
      const [a,b]=vertices[j], [c,d]=vertices[k];
      if((b>y)!==(d>y)) hits.push(a+(c-a)*(y-b)/(d-b));
      if (Math.min(b,d)-radius<=y && y<=Math.max(b,d)+radius && (a!==c||b!==d)) edges.push([a,b,c,d]);
    }
    return { hits, edges };
  });
  // Linux companion placement, computed once from the rotated outline.
  let tux: {px:number, py:number, side:number, cos:number, sin:number} | undefined;
  if (environment === "linux") {
    const crest = (x: number) => {
      const xu = x*120/size;
      let best = Number.POSITIVE_INFINITY;
      for(let j=0,k=vertices.length-1;j<vertices.length;k=j++) {
        const [a,b]=vertices[j], [c,d]=vertices[k];
        if (c === a) continue;
        const t = (xu-a)/(c-a);
        if (t < 0 || t > 1) continue;
        best = Math.min(best, (b+t*(d-b)+1)*size/120);
      }
      return best;
    };
    const side = angle === 0 ? 1 : Math.sign(angle);
    const px = -52*side;
    const py = crest(px)-16*1.34;
    const tilt = .72*Math.atan((crest(px+22)-crest(px-22))/44)-.06*side;
    tux = {px, py, side, cos: Math.cos(tilt), sin: Math.sin(tilt)};
  }
  const dockerSins = environment === "docker" ? Array.from({length: size*2},(_,i)=>{
    const x = i/2+.25-size/2;
    return [Math.sin(x/68+2), Math.sin(x/89)];
  }) : [];
  const tuxColor = (x: number, y: number): Rgb | undefined => {
    if (!tux) return undefined;
    const u0 = (x-tux.px)/1.34, v0 = (y-tux.py)/1.34;
    if (Math.abs(u0) > 65 || Math.abs(v0) > 65) return undefined;
    const xx = u0*tux.cos+v0*tux.sin, yy = -u0*tux.sin+v0*tux.cos;
    const mx = Math.abs(xx);
    // Every companion shape lies within this box; reject before polygon tests.
    if (mx > 38 || yy < -46 || yy > 49) return undefined;
    const gold: Rgb = [255,185,40];
    const fx = .93*(mx-21)+.37*(yy-32), fy = .93*(yy-32)-.37*(mx-21);
    if ((fx/14)**2+(fy/9.3)**2 < 1) return gold;
    if ((fx/16.3)**2+(fy/11.6)**2 < 1) return ink;
    if (mx/12+Math.abs(yy+13)/6.7 < 1) return gold;
    if (((Math.abs(xx-tux.side*1.3)-7)/3.2)**2+((yy+20.6)/4.3)**2 < 1) return ink;
    const oval = (cx:number, cy:number, w:number, hh:number) => ((mx-cx)/w)**2+((yy-cy)/hh)**2 < 1;
    if (oval(7,-22,6.1,8.5) || oval(0,12,21,23)) return eyes;
    if (mx <= 35 && yy >= -45 && yy <= 40 && inside(mx,yy,tuxBody)) return ink;
    return undefined;
  };
  for(let y=0;y<size;y++) for(let x=0;x<size;x++) {
    const sum=[0,0,0];
    for(const dy of [.25,.75]) for(const dx of [.25,.75]) {
      const px = x+dx-size/2, py = y+dy-size/2;
      const a=px*120/size/scale,b=(py-yOffset)*120/size/scale-1;
      const u=a*cos+b*sin,v=-a*sin+b*cos;
      const dockerSin = dockerSins[x*2+(dx===.75?1:0)];
      let color: Rgb = environment === "windows" ? windowsScene(px,py)
        : environment === "macos" ? macosScene(px,py)
        : environment === "linux" ? linuxScene(px,py,sin)
        : environment === "docker" ? dockerScene(px,py,dockerSin[0],dockerSin[1])
        : background;
      const {hits,edges}=spans[y*2+(dy===.75?1:0)];
      const isInside = () => hits.filter(t=>t>a).length%2 === 1;
      if(edges.some(([x1,y1,x2,y2])=>a>=Math.min(x1,x2)-radius && a<=Math.max(x1,x2)+radius && stroke(a,b,x1,y1,x2,y2,radius))) {
        color = environment === "macos" ? (isInside() ? [176,159,187] : [107,74,127]) : ink;
      } else if(isInside()) {
        if (environment === "macos") {
          const shine = Math.max(0,1-Math.abs(px+py*.46+90)/52);
          color = blend(body,color,.32);
          color = blend(color,white,.16-.0008*py+.24*shine+(v< -20+.006*u*u ? .09 : 0));
          if(rounded(u,v+6,19,13,11)) {
            color = blend(ink,[55,89,109],Math.max(0,(-v-4)/15));
            if (eye(u-7.5,v+6,expression,false)||eye(u+7.5,v+6,expression,true)) color = eyes;
          }
        } else {
          color=body;
          if(rounded(u,v+6,19,13,11)) {
            color=ink;
            if (eye(u-7.5,v+6,expression,false)||eye(u+7.5,v+6,expression,true)) color=eyes;
          }
        }
      }
      if (environment === "linux") color = tuxColor(px,py) ?? color;
      for(let c=0;c<3;c++) sum[c]+=color[c];
    }
    for(let c=0;c<3;c++) raw[(y*size+x)*4+c]=Math.round(sum[c]/4);
  }
  return jpeg.encode({ data: raw, width: size, height: size }, 95).data;
}
