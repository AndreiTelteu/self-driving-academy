/**
 * Street-scale detail for the four faces of each city block: kerbs, sidewalks,
 * signals, catenaries, vending machines, the Kosei Tower mast and the Aoba Line
 * viaduct, all sharing one 2048px street-print atlas.
 *
 * Invariants: geometry is authored in metres and instanced per camera-distance
 * layer; the factory only reads `scene.fog` and keeps no cross-domain state.
 *
 * Exports `createStreets(scene)` -> `{ sections, group, update(dt, time, camera, wet) }`.
 */
import { THREE } from '../core/three.js';

// Street-scale detail for the four faces of each city block.
// The atlas and meshes are designed in metres. No network requests or image files.
'use strict';
const T = THREE, TAU = Math.PI * 2, W = 2048;
const streets = [
  ['青 葉','Aoba', 11], ['港','Minato', 6], ['臨 海','Bayside', 15], ['桜 木','Sakuragi', 8]
];
function streetAtlas() {
  let seed = 27821;
  const rnd = () => ((seed = (Math.imul(seed,1664525) + 1013904223) >>> 0) / 4294967296);
  const atlas = document.createElement('canvas');
  atlas.width = atlas.height = W;
  const g = atlas.getContext('2d');
  const rect = (x,y,w,h,c) => { g.fillStyle=c; g.fillRect(x,y,w,h); };
  const text = (s,x,y,size,c,wide=2048,style='bold') => {
    g.textAlign='center'; g.textBaseline='middle';
    g.font=style+' '+size+'px Arial, "Yu Gothic", "MS Gothic", sans-serif';
    g.fillStyle=c; g.fillText(s,x,y,wide);
  };
  const circle = (x,y,r,c) => {g.beginPath();g.arc(x,y,r,0,TAU);g.fillStyle=c;g.fill();};
  function line(x1,y1,x2,y2,w,c) {
    g.beginPath(); g.moveTo(x1,y1);g.lineTo(x2,y2);g.strokeStyle=c;g.lineWidth=w;g.stroke();
  }
  function fade(x,y,w,h,c1,c2) {
    const fill=g.createLinearGradient(x,y,x,y+h);
    fill.addColorStop(0,c1); fill.addColorStop(1,c2);
    rect(x,y,w,h,fill);
  }
  // Roads face north, east, south and west, in order.
  const white='#f2fcff', dark='#10203a';
  for(let d=0; d<4; d++) {
    g.save(); g.translate((d%2)*1024, Math.floor(d/2)*384);
    const straight=streets[d], left=streets[(d+3)%4], right=streets[(d+1)%4];
    fade(0,0,1024,384,'#093da2','#0067c3');
    g.lineWidth=7;g.strokeStyle=white;
    g.beginPath(); g.roundRect(12,12,1000,360,14);g.stroke();
    text(straight[0],320,81,69,white,306);
    text(straight[1],320,138,35,white,300);
    text('光 星',763,81,68,white,312);
    text('Kosei',763,138,35,white,284);
    text(left[0],187,202,54,white,245);
    text(left[1],187,244,30,white,245);
    text(right[0],845,202,54,white,245);
    text(right[1],845,244,30,white,245);
    function route(x,y,n){
      g.fillStyle=white;g.beginPath();g.moveTo(x-21,y-28);g.lineTo(x+21,y-28);g.quadraticCurveTo(x+48,y-28,x+32,y-3);
      g.lineTo(x+13,y+24);g.quadraticCurveTo(x,y+41,x-13,y+24);g.lineTo(x-32,y-3);g.quadraticCurveTo(x-48,y-28,x-21,y-28);
      g.fill();text(n,x,y-5,30,'#0753b0');
    }
    route(114,87,straight[2]);route(378,220,left[2]);route(644,220,right[2]);
    function arrow(x,y,angle,len){
      g.save();g.translate(x,y);g.rotate(angle);
      rect(-10,19,20,len-19,white);
      g.beginPath();g.moveTo(0,0);g.lineTo(-35,59);g.lineTo(0,42);g.lineTo(35,59);g.closePath();g.fillStyle=white;g.fill();g.restore();
    }
    arrow(512,33,0,311); arrow(59,294,-Math.PI/2,458); arrow(965,294,Math.PI/2,458);
    text('100 m',623,339,26,white);
    g.restore();
  }
  // Original illuminated vending machines. Every drink is drawn independently.
  const soda=['#f8413e','#1584bb','#073675','#ffbe26','#9bdf8b','#fd832d','#123081','#edf6ff','#1d221e','#efcf93'];
  for(let i=0;i<2;i++){
    g.save();g.translate(i*352,768);
    const paint=i?'#1a57b8':'#b92234';
    rect(0,0,352,512,paint);
    fade(7,7,338,294,'#ceecff','#fefaff');
    for(let row=0;row<3;row++){
      for(let j=0;j<10;j++){
        const x=14+33*j,y=17+96*row;
        const c=soda[Math.floor(rnd()*soda.length)], bottle=rnd()>.55;
        rect(x,y+16,24,47,'#8292a2');
        rect(x,y+13,21,48,c); rect(x+3,y+12,16,4,c);
        if(bottle){rect(x+5,y+4,11,11,c);rect(x+4,y,13,6,'#6192af');}
        rect(x+2,y+16,4,40,'rgba(255,255,255,.50)');
        rect(x+1,y+22,19,19,'rgba(255,255,255,.32)');
        text('新',x+11,y+31,12,'white');
      }
      rect(11,81+row*96,330,21,'#80909f');
      for(let j=0;j<10;j++){
        rect(16+33*j,82+row*96,18,9,row===2?'#ff6223':'#0e89ec');
        rect(18+33*j,92+row*96,15,6,'#64faff');
      }
    }
    text(i?'AQUA':'SORA',109,349,50,white,170,'italic 900');
    text(i?'天然水  •  みなと':'空コーヒー',110,388,21,white);
    rect(226,309,112,125,'#252e3a');rect(236,320,50,16,'#74d2ec');circle(310,352,15,'#ccd3dc');circle(310,352,9,dark);
    rect(235,374,70,18,'#7e8c91');rect(239,378,62,6,'black');
    rect(28,425,233,59,'#c3c5c8');fade(36,434,216,45,'#0f1523','#2d3b44');
    for(let j=0;j<6;j++) rect(275,448+j*6,55,3,'#344457');
    g.restore();
    g.save();g.translate(704+i*96,768);
    rect(0,0,96,512,paint);g.rotate(-Math.PI/2);text(i?'AQUA':'SORA',-237,47,76,white,408,'italic 900');
    g.restore();
  }
  // Circular road plates and warning sleeves.
  circle(992,864,95,white);circle(992,864,90,'#d81832');circle(992,864,72,'#e4f1f7');
  text('50',992,871,108,'#123a73',141);
  circle(1184,864,95,white);circle(1184,864,90,'#ce132b');circle(1184,864,73,'#0e4898');
  line(1131,811,1237,917,19,'#ce132b');
  rect(896,960,192,320,'#ffd023');
  for(let j=1;j<6;j++)line(897,962+53*j,1087,962+53*j-53,24,'#23272a');
  rect(1092,960,188,320,'#1c2530');
  text('P',1186,1061,176,'#67e8ff'); text('24h',1188,1192,78,white);text('空',1188,1251,48,'#85ff9e');
  for(let i=0;i<4;i++){
    const x=1280+384*(i%2),y=768+80*Math.floor(i/2);
    rect(x,y,384,80,'#d3ecf2'); rect(x+4,y+4,376,72,'#16609d');
    text(streets[i][0]+'  一丁目',x+192,y+29,34,white);
    text(streets[i][1]+'  1-chome',x+192,y+61,23,white);
  }
  for(let i=0;i<4;i++){
    const x=1280+i*128; const c=['#e64926','#073559','#0085a7','#eee9c3'][i];
    const ink=i===3?'#c04057':white;
    rect(x,928,128,352,c);
    const msg=['夏祭り','光星区','花火祭','朝市場'][i];
    circle(x+64,998,39,ink);circle(x+74,988,31,c);
    for(let j=0;j<3;j++)text(msg[j],x+64,1086+67*j,60,ink);
    text('KOSEI',x+64,1261,20,ink);
  }
  // Ginkgo leaf silhouettes. Multiscale clusters break the outline of every crown.
  for(let i=0;i<59;i++){
    const a=rnd()*TAU, r=Math.sqrt(rnd())*196, x=256+Math.cos(a)*r, y=1536+Math.sin(a)*r;
    for(let j=0;j<50;j++){
      const b=rnd()*TAU, f=Math.sqrt(rnd())*44;
      const p=x+Math.cos(b)*f, q=y+Math.sin(b)*f;
      const t=.52+rnd()*.51;
      g.beginPath();g.ellipse(p,q,2+rnd()*4,5+rnd()*8,b,0,TAU);
      g.fillStyle='rgb('+Math.floor((109+(.35-(q-1350)/385)*64)*t)+','+Math.floor((142+(.65-(q-1350)/385)*65)*t)+','+Math.floor((88+rnd()*35)*t)+')';
      g.fill();
    }
  }
  // One seamless 5 m x 7.5 m sidewalk panel with tactile strip, drain and sill.
  g.save();g.translate(512,1280);g.scale(1024/1000,640/1500);
  rect(0,0,1000,1500,'#3a424c');
  for(let row=0;row<30;row++)for(let col=0;col<10;col++){
    const t=Math.floor(83+rnd()*25), x=col*100,y=row*50;
    rect(x+1,y+1,98,48,'rgb('+t+','+(t+5)+','+(t+12)+')');
    rect(x+1,y+1,98,2,'#8795a4');
  }
  for(let j=0;j<25;j++){
    rect(484,j*60,60,60,'#463631');rect(485,j*60+1,58,58,'#ac832f');
    for(let k=0;k<4;k++){
      rect(490+k*13,j*60+4,9,53,'#e1b647');rect(490+k*13,j*60+4,2,53,'#fae59d');
    }
  }
  rect(955,0,45,1500,'#a7a8a4');rect(954,0,2,1500,'#2c3438');
  for(let j=0;j<10;j++)rect(955,j*150,45,4,'#37404a');
  rect(874,650,78,179,'#252e38');for(let j=0;j<13;j++) rect(878,652+j*13,70,5,'#8c9094');
  const grad=g.createLinearGradient(0,0,1000,0);
  grad.addColorStop(0,'rgba(3,8,17,.82)');grad.addColorStop(.18,'rgba(3,8,17,.08)');
  grad.addColorStop(.6,'rgba(5,9,14,0)');grad.addColorStop(.91,'rgba(3,8,17,.27)');grad.addColorStop(1,'rgba(3,8,17,0)');
  rect(0,0,1000,1500,grad);g.restore();
  // Observation gallery, lamp grid, access markings.
  fade(1536,1280,512,256,'#164260','#c1eaff');
  for(let j=0;j<16;j++){
    let x=1536+j*32;
    rect(x,1280,4,256,'#303746');
    for(let k=0;k<3;k++)rect(x+11,1300+k*79,11,6,'#fcedc1');
    if(rnd()>.48)rect(x+4,1280,28,256,'rgba(55,30,18,.28)');
  }
  for(let j=0;j<3;j++)rect(1536,1285+j*83,512,6,'#42505a');
  rect(1536,1536,512,128,'#231410');
  text('光 星 展 望 塔',1792,1575,57,'#ffe8b9');
  text('K O S E I    T O W E R',1792,1636,32,white);
  fade(1536,1664,512,128,'#a9edff','#f5fbff');
  for(let j=0;j<18;j++)for(let k=0;k<4;k++)rect(1541+j*28,1670+k*31,23,25,'white');
  // Railway enamel, route boards and glass with strap handles and passengers.
  rect(1536,1792,512,128,'#09283d');rect(1536,1908,512,12,'#eb4e29');
  text('光星鉄道',1792,1835,59,white);text('K O S E I   R A I L',1792,1883,29,'#ecf1ee');
  rect(0,1920,768,128,'#15314a');rect(0,1920,16,128,'#fa7625');
  text('青葉線',112,1965,54,white);text('Aoba Line',112,2018,34,white);
  text('光星中央駅',480,1965,61,white);
  text('Kosei-Chuo Station',480,2017,37,'#c2e5fc');
  rect(1792,928,256,352,'#102034');
  for(let i=0;i<4;i++){
    const y=928+i*88;
    text(streets[i][0]+'駅',1920,y+30,43,white);
    text(streets[i][1]+' Station',1920,y+68,24,'#d0ebff');
  }
  rect(768,1920,384,80,'#d3ecf2');rect(772,1924,376,72,'#16609d');
  text('光星中央',960,1949,34,white);text('Kosei-Chuo',960,1981,23,white);
  for(let k=0;k<3;k++){
    const x=1152+k*256;
    fade(x,1920,256,128,'#e9f4ea','#738595');
    rect(x,1921,256,9,'#fffbe1');rect(x,1949,256,28,'#8499a1');
    for(let i=0;i<4;i++){
      const a=x+4+i*63;
      rect(a,1951,60,24,['#839797','#b59c6e','#4f789b','#bc866e'][(i+k)%4]);
      rect(a+5,1954,33,13,'#d7dcd5');
      rect(a+16,1978,28,69,'#6d7f84');
      line(a+3,1932,a+3,1966,3,'#40525e');circle(a+3,1970,6,'#40525e');
      circle(a+3,1970,3,'#e2edeb');
    }
    for(let i=0;i<(k+1)*2;i++){
      const a=x+19+rnd()*214, y=1985+rnd()*37;
      circle(a,y,12,'#2a3544');
      g.beginPath();g.ellipse(a,y+38,21,27,0,0,TAU);g.fillStyle='#243441';g.fill();
    }
    rect(x,1920,4,128,'#263d54');rect(x+252,1920,4,128,'#263d54');
  }
  rect(1984,1984,64,64,'white');
  // Imperfect paving tones, applied to the atlas once.
  const px=g.getImageData(512,1280,1024,640), data=px.data;
  for(let i=0;i<data.length;i+=4){
    const k=(rnd()-.5)*38;
    data[i]+=k; data[i+1]+=k; data[i+2]+=k;
  }
  g.putImageData(px,512,1280);
  const tex=new T.CanvasTexture(atlas);tex.colorSpace=T.SRGBColorSpace;
  tex.anisotropy=4;tex.flipY=false;tex.name='Kosei  |  street print';
  return tex;
}

// Batched meshes. Position, optical radiance and the atlas operation travel together.
const empty = [2014,2014,2,2], white=[1,1,1], black=[.013,.02,.031],
  steel=[.17,.22,.27], alloy=[.31,.37,.42], gray=[.082,.11,.143], rail=[.39,.45,.47],
  bulb=[2.84,2.54,2.25], amber=[1.7,.72,.14], brake=[4.4,.036,.012];
const mul = (rgb,k) => [rgb[0]*k,rgb[1]*k,rgb[2]*k];
class Detail {
  constructor() {this.pos=[];this.ton=[];this.uvs=[];this.ind=[];}
  vert(x,y,z,c,op,u,v) {
    this.pos.push(x,y,z);this.ton.push(c[0],c[1],c[2],op);
    this.uvs.push(u/W,v/W);
  }
  quad(a,b,c,d,t,uv=empty,op=0,lo=1){
    const n=this.pos.length/3, [u,v,w,h]=uv, L=lo===1?t:mul(t,lo);
    this.vert(...a,t,op,u,v); this.vert(...b,t,op,u+w,v);
    this.vert(...c,L,op,u+w,v+h); this.vert(...d,L,op,u,v+h);
    this.ind.push(n,n+1,n+2,n,n+2,n+3);
  }
  front(x,y,z,w,h,t,uv=empty,op=0) {
    let l=x-w/2,r=x+w/2,b=y-h/2,a=y+h/2;
    this.quad([l,a,z],[r,a,z],[r,b,z],[l,b,z],t,uv,op);
  }
  side(x,y,z,w,h,t,uv=empty,op=0) {
    let l=z+w/2,r=z-w/2,b=y-h/2,a=y+h/2;
    this.quad([x,a,l],[x,a,r],[x,b,r],[x,b,l],t,uv,op);
  }
  top(x,y,z,w,h,t,uv=empty,op=0) {
    let l=x-w/2,r=x+w/2,b=z+h/2,a=z-h/2;
    this.quad([l,y,a],[r,y,a],[r,y,b],[l,y,b],t,uv,op);
  }
  box(x,y,z,w,h,d,t,op=0) {
    this.front(x,y,z+d/2,w,h,t,empty,op);
    this.front(x,y,z-d/2,w,h,mul(t,.72),empty,op);
    this.side(x+w/2,y,z,d,h,mul(t,.91),empty,op);
    this.side(x-w/2,y,z,d,h,mul(t,.64),empty,op);
    this.top(x,y+h/2,z,w,d,mul(t,1.36),empty,op);
    this.top(x,y-h/2,z,w,d,mul(t,.35),empty,op);
  }
  post(x,z,y,h,r,t,r2=r,n=7,op=0){
    for(let j=0;j<n;j++){
      const a=TAU*j/n,b=TAU*(j+1)/n, X=Math.cos(a),Z=Math.sin(a),U=Math.cos(b),V=Math.sin(b);
      const factor=.39+Math.abs(X+.52*Z)*.4+(j===1?.59:0);
      this.quad([x+r2*X,h,z+r2*Z],[x+r2*U,h,z+r2*V],
        [x+r*U,y,z+r*V],[x+r*X,y,z+r*Z],mul(t,factor),empty,op,.71);
    }
  }
  disc(x,y,z,r,t,op=0,n=12){
    const index=this.pos.length/3;
    for(let i=0;i<n;i++){
      this.vert(x+Math.cos(i*TAU/n)*r,y+Math.sin(i*TAU/n)*r,z,t,op,2016,2016);
      if(i>1)this.ind.push(index,index+i-1,index+i);
    }
  }
  // A double-plane beam gives each wire a small but consistent profile from both sides.
  strut(ax,ay,az,bx,by,bz,r,c,op=0){
    const vert=Math.abs(ay-by)>Math.abs(ax-bx) && Math.abs(ay-by)>Math.abs(az-bz);
    const dx=vert?r:0,dy=vert?0:r;
    this.quad([ax+dx,ay+dy,az],[bx+dx,by+dy,bz],[bx-dx,by-dy,bz],[ax-dx,ay-dy,az],c,empty,op,.6);
    if(Math.abs(ax-bx)>Math.abs(az-bz)||vert)
      this.quad([ax,ay,az+r],[bx,by,bz+r],[bx,by,bz-r],[ax,ay,az-r],mul(c,.77),empty,op);
    else this.quad([ax+r,ay,az],[bx+r,by,bz],[bx-r,by,bz],[ax-r,ay,az],mul(c,.77),empty,op);
  }
  geometry() {
    const g=new T.InstancedBufferGeometry();
    g.setAttribute('position',new T.Float32BufferAttribute(this.pos,3));
    g.setAttribute('radiance',new T.Float32BufferAttribute(this.ton,4));
    g.setAttribute('uv',new T.Float32BufferAttribute(this.uvs,2));
    g.setIndex(this.ind);
    return g;
  }
}
function streetMaterial(scene,atlas){
  return new T.ShaderMaterial({
    side:T.DoubleSide,
    uniforms:{
      atlas:{value:atlas}, skyColor:{value:scene.fog?scene.fog.color:new T.Color(0x526680)},
      density:{value:scene.fog?.density||.006}, secs:{value:0}, damp:{value:1}
    },
    vertexShader:`
      attribute vec4 radiance, placement;
      attribute vec4 variant;
      uniform float secs,density;
      uniform vec3 skyColor;
      varying vec3 glow;
      varying vec2 coords;
      varying float air;
      varying float stone;
      varying vec3 surface;
      varying vec2 localXZ;
      void main(){
        vec3 p=position;
        p.xz=placement.xy+mat2(placement.z,placement.w,-placement.w,placement.z)*position.xz;
        float op=radiance.w;
        glow=radiance.xyz;
        coords=uv;
        stone=0.;
        float fogScale=1.;
        surface=p;
        localXZ=position.xz;
        if(op==0. && max(glow.x,max(glow.y,glow.z)) < 1.01){
          float exposure=.64+min(.35,.05*max(p.y,0.));
          float occlusion=.27+.73*smoothstep(.15,.8,p.y);
          glow*=vec3(.9,.96,1.08)*exposure*occlusion;
        } else if(op==1.){ // overhead sign
          coords+=vec2(mod(variant.x,2.)*.5,floor(variant.x*.5)*.1875);
        } else if(op==2.) {
          coords+=variant.w==4.?vec2(-.25,.5625):vec2(mod(variant.w,2.)*.1875,floor(variant.w*.5)*.0390625);
        } else if(op==3.) {
          coords.x+=variant.y*.0625;
        } else if(op>=4.&&op<=6.) {
          float t=mod(secs+(abs(placement.z)<.5?12.:0.),24.);
          float color=(t<10.)?4.:(t<12.?5.:6.);
          if(op!=color) glow=vec3(.005,.012,.02)+glow*.005;
        } else if(op==7.) {
          stone=1.+variant.z;
        } else if(op==8.) {
          fogScale=.39;
          glow*=1.+.22*sin(.65*p.y);
        } else if(op==9.) {
          fogScale=.31;
          glow*=.18+1.2*smoothstep(.32,.71,sin(3.28*secs));
        } else if(op==10.) {
          p.xz+=vec2(.044,.025)*sin((p.x+p.y+p.z)*.79+secs*2.19)*smoothstep(.6,3.,p.y);
          glow*=vec3(.72,.62,.96)+vec3(.06,.03,-.02)*variant.y;
        } else if(op==11.) {
          glow*=placement.z<0.?vec3(1.,.11,.029):vec3(.03,.31,.81);
        } else if(op==12.) {
          glow*=variant.y==2.?vec3(5.,4.8,4.3):variant.y==0.?vec3(.005):vec3(.03);
        } else if(op==13.) {
          glow*=variant.y==0.?vec3(3.8,.02,.01):vec3(.005);
        } else if(op==14.) {
          stone=-1.;
        } else if(op==15.) {
          if(variant.w==4.)coords=(vec2(232.,1923.)+(uv*2048.-vec2(1795.,931.))*vec2(2.132,1.488))/2048.;
          else coords.y+=variant.w*.04296875;
        } else if(op==16.) {
          stone=-2.;
        } else if(op==17.) {
          stone=-3.;
        }else if(op==18.){
          stone=-4.;
        }
        vec4 viewPos=modelViewMatrix*vec4(p,1.);
        float D=length(viewPos.xyz)*density*fogScale;
        air=exp(-D*D);
        gl_Position=projectionMatrix*viewPos;
      }
    `,
    fragmentShader:`
      uniform sampler2D atlas;
      uniform vec3 skyColor;
      uniform float damp;
      varying vec3 glow;
      varying vec2 coords;
      varying float air;
      varying float stone;
      varying vec3 surface;
      varying vec2 localXZ;
      void main(){
        vec4 fill=texture2D(atlas,coords);
        if(fill.a<.40)discard;
        vec3 c=fill.rgb*glow;
        if(stone< -3.5){
          vec2 p=surface.xz;
          vec2 a=floor(p*vec2(16.,23.));
          vec3 k=fract(vec3(a.xyx)*vec3(.1118,.1931,.1074));
          k+=dot(k,k.yzx+13.31);
          float pebble=fract((k.x+k.y)*k.z);
          float grain=mix(pebble,.44,smoothstep(18.,53.,length(cameraPosition-surface)));
          c=vec3(.042,.051,.064)*(.3+1.78*grain);
          c*=.28+.72*smoothstep(0.,.57,abs(abs(abs(localXZ.y)-1.84)-.58));
          c*=.72+.28*smoothstep(0.,.21,abs(mod(p.x,.625)-.3125));
        }else if(stone< -2.5) {
          vec2 p=localXZ;
          vec2 grid=abs(fract(p*1.28)-.5);
          float path=step(abs(p.x),5.5)+step(abs(p.y),5.);
          float plaza=step(max(abs(p.x),abs(p.y)),27.);
          c=mix(vec3(.027,.053,.041),vec3(.109,.128,.153),max(plaza,min(1.,path)));
          c*=.74+.26*(1.-smoothstep(.4,.5,max(grid.x,grid.y)));
          float d=length(max(abs(p)-vec2(9.35),vec2(0.)));
          c*=.28+.72*smoothstep(0.,3.7,d);
          vec2 foot=abs(abs(p)-23.);
          c*=.18+.82*smoothstep(2.86,6.5,max(foot.x,foot.y));
          float t=mod(p.x+26.5,9.)-4.5;
          c+=vec3(.27,.126,.037)*exp(-.55*length(vec2(t,abs(p.y)-41.)))*step(7.,abs(p.x));
        } else if(stone< -1.5) {
          float h=surface.y;
          c*=.31+.52*smoothstep(6.5,10.,h);
          c+=vec3(.023,.037,.047)*(.5+.5*cos(surface.z*3.7));
        } else if(stone< -.5) {
          float h=surface.y;
          c*=.37+.66*smoothstep(11.85,13.62,h);
          c*=.81+.19*smoothstep(0.,.41,abs(mod(surface.x+1.795,3.75)-1.875));
        } else if(stone>.5) {
          float dist=-localXZ.x;
          float z=localXZ.y;
          float ds=min(abs(abs(z)-36.),abs(z));
          float hotspot=1./(1.+.083*ds*ds);
          float fres=pow(1.-clamp(normalize(cameraPosition-surface).y,0.,1.),5.);
          c*=.43+.63*hotspot;
          c+=vec3(.042,.062,.094)*(fres+.18)*damp*(.38+hotspot);
          float flags=stone-.99;
          float nearPole=length(vec2(dist-10.45,ds));
          nearPole=min(nearPole,length(vec2(dist-10.74,z-45.32)));
          if(mod(flags,2.)>=1.) nearPole=min(nearPole,length(vec2(dist-10.72,abs(z)-22.)));
          if(flags>=8.)nearPole=min(nearPole,length(vec2(dist-10.79,z+34.)));
          float occ=mix(.07,1.,smoothstep(.13,1.08,nearPole));
          if(mod(flags,4.)>=2.) {
            vec2 delta=vec2(dist-10.82,min(abs(z+9.),abs(z-31.)));
            float pit=length(max(abs(delta)-vec2(.61,1.07),vec2(0.)));
            occ*=mix(.08,1.,smoothstep(-.08,1.13,pit));
            occ*=1.-.22*exp(-.19*dot(delta,delta));
          }
          if(mod(flags,8.)>=4.) {
            vec2 box=max(abs(vec2(dist-14.53,z-7.25))-vec2(.42,1.41),vec2(0.));
            float d=length(box);
            c+=vec3(.086,.113,.182)*exp(-1.64*d);
            occ*=mix(.1,1.,smoothstep(0.,.6,d));
          }
          float rail=min(min(abs(z+39.5)-2.5,abs(z+22.5)-8.5),min(abs(z-10.)-8.,abs(z-29.5)-4.5));
          occ*=1.-.46*(1.-smoothstep(.015,.49,length(vec2(max(0.,rail),dist-10.23))));
          c*=occ;
        }
        vec3 rgb=mix(skyColor,c,clamp(air,0.,1.));
        gl_FragColor=vec4(mix(clamp(rgb,0.,12.),skyColor,isnan(rgb)),1.);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `
  });
}

function section(base, more, fine) {
  const b=base,m=more,f=fine;
  // The end mitres join the neighbouring perpendicular sidewalk without overlap.
  for(let j=0;j<12;j++) b.top(-12.5,.15,-41.25+j*7.5,5,7.5,[.77,.91,1.12],[513,1281,1022,638],7);
  b.side(-10,.073,0,90,.154,steel);
  for(const e of [-1,1]){
    b.quad([-15,.15,45*e],[-10.35,.15,49.65*e],[-10,.15,48.78*e],[-10,.15,45*e],[.134,.163,.193],empty,7);
    b.side(-10,.073,e*46.89,3.78,.154,steel);
    b.quad([-10.35,.15,49.65*e],[-10,.15,48.78*e],[-10,-.01,48.78*e],[-10.35,-.01,49.65*e],steel);
    m.top(-10.112,.152,46.78*e,.217,3.56,alloy);
    for(let k=0;k<3;k++)m.top(-11.85,.154,e*(47.72+k*.17),2.56,.14,[.61,.34,.04]);
  }
  // Suspended, horizontally arranged signals with separate lamp baffles.
  const z=45.32, x=-10.74;
  b.post(x,z,.15,6.35,.135,steel,.099,6);
  b.strut(x,5.96,z,-5.4,5.96,z,.082,steel);
  m.strut(x,6.29,z,-7.29,5.96,z,.042,steel);
  m.strut(x,5.51,z,-9.09,5.96,z,.04,steel);
  b.front(-8.69,5.42,z+.146,2.28,.52,[1.15,1.16,1.2],[1282,770,380,76],2);
  m.box(-8.69,5.42,z,2.32,.56,.255,steel);
  b.box(-5.83,5.47,z,1.51,.58,.285,steel);
  b.front(-5.83,5.47,z+.145,1.43,.512,black);
  m.strut(-5.83,5.74,z,-5.83,5.97,z,.067,steel);
  const lights=[[.035,6.7,3.95],[5.2,2.89,.17],brake];
  for(let i=0;i<3;i++){
    const u=-6.28+i*.45;
    b.disc(u,5.47,z+.201,.17,lights[i],4+i,14);
    m.disc(u,5.47,z+.177,.21,[.032,.043,.052],0,12);
    f.top(u,5.68,z+.251,.417,.22,gray);
    for(const side of [-1,1])f.side(u+side*.203,5.545,z+.237,.19,.25,black);
  }
  m.box(x,2.82,z+.147,.36,.74,.246,steel);
  m.front(x,2.82,z+.28,.308,.66,black);
  for(let i=0;i<2;i++){
    const h=2.672+i*.301;
    const C=lights[i*2],op=4+2*i;
    f.disc(x,h+.083,z+.288,.03,C,op,6);
    f.front(x,h+.004,z+.287,.076,.114,C,empty,op);
    for(const e of [-1,1]) {
      f.strut(x,h-.033,z+.287,x+e*.047,h-.118,z+.287,.015,C,op);
      f.strut(x,h+.054,z+.287,x+e*.078,h-.011,z+.287,.012,C,op);
    }
  }
}
function overhead(b,m) {
  const z=-34,x=-10.79;
  b.post(x,z,.15,8.8,.187,steel,.143,8);
  m.post(x,z,.15,.68,.24,gray,.24,8);
  for(const y of [5.81,7.97]){
    b.strut(x,y,z,-1.21,y,z,.091,steel);
    m.post(x,z,y-.136,y+.136,.203,alloy,.203,8);
  }
  for(let i=0;i<7;i++){
    const X=-9.34+i*1.34;
    m.strut(X,5.47,z+.124,X,8.31,z+.124,.067,gray);
    if(i<6)m.strut(X,5.81,z,X+1.34,7.97,z,.045,gray);
  }
  b.box(-5.34,6.89,z+.226,7.82,2.93,.128,steel);
  b.front(-5.34,6.89,z+.295,7.78,2.89,[.95,1.06,1.15],[2,2,1020,380],1);
  for(let i=0;i<3;i++){
    const X=-8.14+i*2.82;
    m.strut(X,8.28,z+.15,X,8.65,z+.72,.038,steel);
    m.box(X,8.65,z+.72,.77,.15,.18,gray);
    m.top(X,8.57,z+.72,.66,.148,bulb);
  }
}


function utilities(b, m){
  const x=-10.72;
  for(const z of [-22,22]){
    b.post(x,z,.15,11.6,.176,[.174,.184,.205],.106,6);
    for(const y of [8.88,10.76,11.36]){
      b.strut(x-1.03,y,z,x+.46,y,z,.052,gray);
      m.strut(x-.67,y,z,x,y-.61,z,.026,gray);
      m.post(x,z,y-.108,y+.093,.149,steel,.15,5);
    }
    for (const h of [8.88,10.76,11.36]) {
      for(const px of [x-.88,x+.34]){
        m.post(px,z,h,h+.17,.068,alloy,.08,5);
        m.post(px,z,h+.091,h+.13,.082,gray,.082,5);
      }
    }
    m.post(x-.37,z,9.72,10.36,.24,steel,.24,8);
    m.post(x-.37,z,10.29,10.39,.26,alloy,.26,8);
    m.strut(x-.38,9.76,z,x,9.76,z,.08,gray);
    m.box(x,5.63,z+.229,.35,.51,.22,gray);
    m.front(x,1.21,z+.18,.295,1.15,[.64,.59,.55],[898,973,188,298]);
    m.side(x+.177,1.21,z,.295,1.15,[.64,.59,.55],[898,973,188,298]);
  }
  function cable(px,h,f,r,a,u) {
    const n=7, sag=t=>h-f*4*t*(1-t),end=Math.abs(u)>22?n:Math.ceil((u-a)/8);
    for(let j=0;j<end;j++){
      let t=j/end,w=(j+1)/end;
      b.strut(px,sag(t),a+(u-a)*t,px,sag(w),a+(u-a)*w,r,[.005,.01,.016]);
    }
  }
  for(const [a,u] of [[-22,22],[22,98]]) {
    let k=u>22?1.56:1;
    cable(x+.34,11.51,.89*k,.019,a,u);
    cable(x-.88,11.51,.89*k,.019,a,u);
    cable(x-.88,10.90,.94*k,.021,a,u);
    cable(x-.41,9.01,.74*k,.026,a,u);
    cable(x-.88,9.01,.69*k,.041,a,u);
  }
}
function vending(b,m){
  for(let i=0;i<2;i++){
    const z=7.7-i*1.24,x=-14.53;
    const paint=i?[.024,.13,.46]:[.46,.033,.044];
    b.box(x,1.117,z,.824,1.81,1.203,paint);
    b.side(x+.417,1.117,z,1.18,1.79,[1.72,1.74,1.84],[2+i*352,770,348,508]);
    b.front(x,1.117,z+.609,.74,1.76,[.57,.61,.67],[706+i*96,770,92,508]);
    b.front(x,1.117,z-.609,-.74,1.76,[.57,.61,.67],[706+i*96,770,92,508]);
    m.side(x+.419,1.476,z,1.126,.98,[2.26,2.32,2.47],[11+i*352,780,327,285]);
    m.box(x+.444,.431,z+.115,.066,.173,.75,black);
    m.box(x+.464,.481,z+.115,.053,.054,.703,steel);
    m.box(x+.444,.811,z-.375,.055,.124,.299,black);
    for(const e of [-1,1])m.box(x,.172,z+.481*e,.715,.088,.112,gray);
    b.top(x+.31,.157,z,1.51,1.273,black);
  }
  b.post(-14.51,8.773,.15,.98,.277,steel,.312,9);
  m.post(-14.51,8.773,.98,1.08,.315,alloy,.21,9);
  m.top(-14.51,1.078,8.773,.32,.32,black);
}
function tower(b,m) {
  // Each side of the broadcast mast is a truss with a curved lower arch and separate floodlights.
  const red=[1.67,.202,.043], orange=[2.53,.57,.098], ivory=[1.88,1.32,.84], off=[.37,.31,.27];
  const width = [[3.79,23],[9,18.6],[18,15],[27,12.4],[36,10.2],[44,8.9],[52,7.95],[60,7.25],[68,6.61],[76,6.2],
    [84,5.81],[92,5.34],[100,4.87],[108,4.41],[116,3.9],[124,3.35],[132,2.75],[139,2.01],[145,1.18]];
  for(let j=0;j<4;j++){
    const ux=[1,0,-1,0][j],uz=[0,1,0,-1][j];
    const p=(x,h,r)=>[x*ux-r*uz,h,x*uz+r*ux];
    const beam=(a,c,r,t)=>b.strut(...a,...c,r,t,8);
    b.box(...p(23,1.76,23),6.55,3.51,6.55,gray);
    b.box(...p(23,3.19,23),6.91,.45,6.91,steel);
    b.box(...p(23,3.93,23),5.13,1.22,5.13,[.39,.102,.046],8);
    for(let k=0;k<width.length-1;k++){
      const [y,w]=width[k],[H,r]=width[k+1];
      const v=p(w,y,w),L=p(-r,H,r),V=p(r,H,r);
      const tint=(k<11||k===14||k===15)?red:ivory;
      beam(v,V,.075*w,tint);
      if(k>=2)beam(L,V,.041*w,orange);
      else for(const s of [-1,1])beam(p(r*s,H,r),p((r-3.5)*s,H,r),.28,orange);
      if(k>=3){
        const n=k<6?3:2;
        for(let q=0;q<n;q++){
          const a=p(-w+2*w*q/n,y,w),e=p(-r+2*r*q/n,H,r),f=p(-w+2*w*(q+1)/n,y,w),g=p(-r+2*r*(q+1)/n,H,r);
          beam(a,g,.018*w,tint);beam(e,f,.018*w,tint);
          if(q>0)beam(a,e,.018*w,mul(tint,.66));
        }
        beam(p(-w,y-.47,w),p(w,y-.47,w),.017*w,mul(tint,.69));
      } else {
        const x0=w-3.5,x1=r-3.5;
        for(const s of [-1,1]){
          beam(p(x0*s,y,w),p(x1*s,H,r),.27,tint);
          beam(p(w*s,y,w),p(x1*s,H,r),.25,orange);
          beam(p(x0*s,y,w),p(r*s,H,r),.23,orange);
        }
      }
    }
    // Arch and diagonal ties.
    const arch=t=>p(12.04*Math.cos(t),8.9+15.75*Math.sin(t),15.6-3.53*Math.sin(t));
    for(let k=0;k<18;k++){
      const t=k*Math.PI/18,v=(k+1)*Math.PI/18,Q=arch(t),R=arch(v);
      beam(Q,R,.52,orange);
      beam(Q,p(12.04*Math.cos(t),27,12.4),.15,red);
    }
    for (const [h,r,H] of [[77.5,9.61,5.83],[131.6,5.22,5.41]]) {
      const lo=h-H*.5,hi=h+H*.5;
      b.quad(p(-r,hi,r),p(r,hi,r),p(r,lo,r),p(-r,lo,r),[2.46,1.54,.93],[1539,1283,506,250],8);
      for(const y of [lo,hi])beam(p(-r,y,r),p(r,y,r),.49,ivory);
      beam(p(-r,lo-.91,r),p(r,lo-.91,r),.33,off);
      b.box(...p(r-.22,hi+.38,r-.22),.62,.67,.62,[5,.031,.016],9);
    }
  }
  b.post(0,0,2.16,135,1.92,off,.95,8,8);
  for(let i=0;i<7;i++){
    let y=145+5.6*i, r=1.25-i*.144;
    b.post(0,0,y,y+5.61,r,i%2?ivory:red,r-.135,8,8);
    b.post(0,0,y,y+.46,r+.18,orange,r+.18,8,8);
  }
  b.box(0,184.4,0,.73,1.02,.73,[10,.046,.033],9);
  b.box(0,2.4,0,18.2,4.8,18.2,gray);
  b.box(0,4.51,0,19.8,.52,19.8,steel);
  b.box(0,4.09,0,18.8,.182,18.8,orange);
  for(const d of [-1,1]){
    b.front(0,2.37,9.111*d,15.71,2.87,[1.44,1.17,1.09],[1539,1283,506,250]);
    b.side(9.111*d,2.37,0,15.71,2.87,[1.44,1.17,1.09],[1539,1283,506,250]);
  }
  b.front(0,3.64,9.39,8.34,2.1,[2.46,1.55,1.12],[1539,1538,506,124]);
  // Shrine-like gardens, cypress walkways and pools of warm path light.
  b.top(18,.15,0,90,90,white,empty,17);
  for(const d of [-1,1]){
    for(let j=0;j<10;j++) {
      const x=-22+j*9;
      if(Math.abs(x)<7)continue;
      b.box(x,.47,d*41,.43,.74,.43,gray);
      b.box(x,.85,d*41,.45,.14,.45,[2.61,1.33,.47]);
    }
  }
}


// Continuous elevated double track above the Aoba Line pedestrian concourses.
// The span is free of piers over the carriageway and both footpaths.
function railway(b,m){
  const paint=[.077,.157,.194], trim=[.176,.285,.311], rib=[.11,.183,.23], concrete=[.174,.187,.204];
  b.box(0,13.53,0,120,.51,8.4,concrete,18);
  for(const d of [-1,1]) {
    const z=4.08*d;
    b.box(0,12.67,z,120,1.46,.17,paint,14);
    for(const h of [11.99,13.34]) b.box(0,h,z,120,.129,.34,trim);
    b.strut(-60,14.54,z,60,14.54,z,.042,alloy);
    b.strut(-60,14.16,z,60,14.16,z,.029,steel);
    for(let j=0;j<32;j++){
      const x=j*3.75-59.92;
      b.strut(x,11.97,z+.16*d,x,13.39,z+.16*d,.071,rib);
      b.strut(x,13.77,z,x,14.54,z,.033,steel);
      if(j%2===0)m.strut(x,12.03,z+.135*d,x+3.72,13.32,z+.135*d,.046,trim);
    }
    b.front(0,12.685,4.32*d,d*4.74,1.143,[1.07,1.38,1.61],[1538,1794,508,124]);
    for(let i=0;i<2;i++){
      let x=(i===0?1:-1)*10.4;
      b.front(x,12.63,4.32*d,1.62,.85,amber,[900,976,184,296]);
      m.box(x,13.33,4.34*d,.85,.18,.29,gray);
      m.top(x,13.235,4.34*d,.66,.21,bulb);
    }
    // Bare tracks, brackets, twin overhead wires and insulators.
    b.strut(-60,19.61,1.84*d,60,19.61,1.84*d,.026,black);
    for(const j of [-1,1])b.strut(-60,13.871,1.84*d+.58*j,60,13.871,1.84*d+.58*j,.032,steel);
    for(let i=0;i<16;i++){
      const px=-56.25+i*7.5;
      m.box(px,13.82,3.72*d,7.37,.162,.49,gray);
      m.front(px,13.85,3.98*d,7.26,.041,[.041,1.72,1.82]);
      m.top(px,13.911,3.76*d,7.17,.087,[.97,.42,.092]);
      m.front(px,14.31,4.1*d,1.13,.162,black);
      m.front(px,14.31,4.11*d,.972,.086,amber);
    }
    for(let j=0;j<4;j++) {
      const x=-45+j*30;
      b.strut(x,13.6,3.78*d,x,20.46,3.78*d,.084,steel);
      b.strut(x,19.12,3.78*d,x,20.38,2.48*d,.066,gray);
      b.strut(x,20.42,1.84*d,x,19.61,1.84*d,.049,alloy);
      if(d===1)b.strut(x,20.42,-3.87,x,20.42,3.87,.095,gray);
      for(let k=0;k<4;k++) {
        const a=x+7.5*k,t=a+7.5;
        const H=q=>20.36-.52*Math.sin((q-x)/30*3.141593);
        m.strut(a,H(a),1.84*d,t,H(t),1.84*d,.018,gray);
        m.strut(a,H(a),1.84*d,a,19.61,1.84*d,.015,gray);
      }
    }
  }
  for(const d of [-1,1]){
    b.box(37.56*d,6.01,0,44.88,12.02,11.9,[.058,.082,.11]);
    b.box(16.02*d,5.81,0,1.85,11.62,10.8,concrete);
    b.box(15.59*d,11.35,0,3.92,1.19,10.53,steel);
    b.box(15.62*d,9.93,0,2.02,1.73,10.05,[.113,.127,.143]);
    b.box(15.09*d,6.52,0,.11,6.69,10.58,[.105,.158,.168],16);
    for(let i=-4;i<=4;i++){
      m.box(14.986*d,7.17,i*1.163,.104,4.88,.067,[.124,.17,.19]);
      for(let j=0;j<8;j++)m.side(14.975*d,7.12+j*.245,i*1.163,1.075,.087,gray);
    }
    for(const y of [3.34,6.63,9.72])m.box(15.02*d,y,0,.15,.17,10.81,steel);
    b.box(14.78*d,3.47,0,.87,.24,11.84,gray);
    b.box(14.93*d,1.74,0,.32,3.24,11.64,[.058,.078,.1]);
    b.side(14.71*d,1.65,0,10.86,2.84,[.63,.86,1.1],[1539,1283,506,250]);
    b.side(14.64*d,4.38,3.02*d,-2.58*d,1.42,[1.36,1.41,1.53],[3,1923,229,122]);
    b.side(14.64*d,4.38,-1.29*d,-6.04*d,1.42,[1.36,1.41,1.53],[1795,931,250,82],15);
    for(let k=-3;k<=3;k++) {
      m.box(14.65*d,1.69,k*1.78,.22,3.36,.107,steel);
      m.box(14.44*d,3.28,k*1.78,.11,.12,1.28,bulb);
    }
  }
  for(let k=-3;k<=3;k++){
    const x=k*4.2;
    m.box(x,12.91,0,.23,.73,8.14,rib);
    if(k%2===0){
      m.box(x,12.49,0,.337,.13,2.31,gray);
      m.top(x,12.42,0,.26,2.16,[1.85,2.17,2.39]);
    }
  }
}

export function createStreets(scene) {
  const atlas=streetAtlas(), material=streetMaterial(scene,atlas);
  const group=new T.Group();group.name='Kosei  |  municipal works';
  scene.add(group);
  const layers=[];
  const sections=[];
  for(let i=-5;i<=5;i++)for(let j=-6;j<=5;j++)for(let face=0;face<4;face++){
    const X=[1,0,-1,0][face],Z=[0,1,0,-1][face];
    const x=face%2===0?i*120:j*120+60,z=face%2===0?j*120+60:i*120;
    const n=((i+6)*133+(j+8)*47+face*71)%17;
    const ix=x-Z*60,iz=z+X*60;
    const district=Math.max(Math.abs(ix),Math.abs(iz))<=180?4:Math.abs(ix)>Math.abs(iz)?(ix>0?1:3):(iz>0?2:0);
    sections.push({
      x,z,X,Z,face,district,idx:((i+7)*3+(j+6)*5+face)%4,
      wires:Math.max(Math.abs(x),Math.abs(z))>=120&&(face===0&&i%2===0||face===2&&i%2!==0||face===1&&i%2!==0||face===3&&i%2===0),
      gantry:Math.abs(i)<=4&&n<=4&&Math.max(Math.abs(x),Math.abs(z))>=120,
      trees:n<8,drinks:n>=6&&n<=12
    });
  }
  function add(detail,label,range,selected=sections) {
    const g=detail.geometry(), p=new T.InstancedBufferAttribute(new Float32Array(selected.length*4),4),
      q=new T.InstancedBufferAttribute(new Float32Array(selected.length*4),4);
    g.setAttribute('placement',p); g.setAttribute('variant',q);
    q.setUsage(T.DynamicDrawUsage); p.setUsage(T.DynamicDrawUsage);
    g.instanceCount=0;
    const mesh=new T.Mesh(g,material);mesh.name=label;
    mesh.frustumCulled=false;
    group.add(mesh);layers.push({mesh,p,q,range,selected});
  }
  const base=new Detail(),mid=new Detail(),hi=new Detail();
  section(base,mid,hi);
  add(base,'Boulevards',284);add(mid,'Street furniture',133);add(hi,'Signal details',73);
  const gantry=new Detail(); overhead(gantry,gantry);
  add(gantry,'Route signs',254,sections.filter(s=>s.gantry));
  const wires=new Detail(),transformers=new Detail();
  utilities(wires,transformers);
  add(wires,'Catenaries',190,sections.filter(s=>s.wires));
  add(transformers,'Pole transformers',105,sections.filter(s=>s.wires));
  const machines=new Detail(); vending(machines,machines);
  add(machines,'Drinks machines',150,sections.filter(s=>s.drinks));
  const mast=new Detail(),park=new Detail();
  tower(mast,park);
  const plaza=[{x:42,z:-300,X:1,Z:0,idx:0,face:0}];
  add(mast,'Kosei Tower',590,plaza);
  const bridge=new Detail(),maintenance=new Detail(),spans=[];
  railway(bridge,maintenance);
  for(let i=-6;i<=6;i++)spans.push({x:120*i,z:-180,X:1,Z:0,idx:0,face:0,district:i<0?3:i>0?1:4});
  add(bridge,'Aoba Line viaduct',360,spans);add(maintenance,'Railway walkways',196,spans);
  let lastX=Infinity,lastZ=Infinity;
  const uniforms=material.uniforms;
  return {
    sections,group, update(dt,time,camera,wet){
      uniforms.damp.value=wet;uniforms.secs.value=time;
      if(scene.fog){uniforms.density.value=scene.fog.density;uniforms.skyColor.value=scene.fog.color;}
      const x=camera.position.x,z=camera.position.z;
      const moved=Math.abs(x-lastX)+Math.abs(z-lastZ)>=3;
      if(moved){lastX=x;lastZ=z;}
      for(const l of layers) {
        if(!moved)continue;
        let count=0;
        for(const s of l.selected) {
          const sx=s.x;
          const dx=x-sx,dz=z-s.z;
          const along=Math.max(0,Math.abs(dz*s.X-dx*s.Z)-50);
          const across=dx*s.X+dz*s.Z+10;
          if(along*along+across*across>l.range*l.range)continue;
          l.p.setXYZW(count,sx,s.z,s.X,s.Z);
          l.q.setXYZW(count,s.face,s.idx,(s.wires?1:0)+(s.trees?2:0)+(s.drinks?4:0)+(s.gantry?8:0),s.district||0);
          count++;
        }
        l.p.needsUpdate=l.q.needsUpdate=true;
        l.mesh.geometry.instanceCount=count;l.mesh.visible=count>0;
      }
    }
  };
};
