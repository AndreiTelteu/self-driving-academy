/**
 * Kōsei adaptive rain gardens and urban planting.
 *
 * Decodes the `biome` pack (JSON header + 1024x1024 RG botanical atlas +
 * 18-byte vertices + uint16 indices) and instances six plant forms plus
 * egrets and swallowtails. All distances are metres. Flapping, flex, wind
 * and wet lighting run on the GPU in the shaders below.
 *
 * Invariants:
 *   - pack layout is fixed; unpack() validates the exact byte length
 *   - sites come from runtime.city.bioSpots and runtime.city.gardens
 *   - LOD/batch selection runs only when the camera moves appreciably
 *
 * createBiome(scene) -> { group, update, meshCount }
 */

import { THREE } from '../core/three.js';
import { getPack } from '../core/packs.js';
import { runtime } from '../core/runtime.js';

const T=THREE,{sin,cos,abs,sqrt,min,max,floor,PI}=Math,TAU=PI*2;
const woody=['maple','sakura','pine'],forms=[...woody,'vine','shrub','bed'];
function unpack(){
 const data=getPack('biome'),d=new DataView(data.buffer,data.byteOffset,data.byteLength);
 let off=4+d.getUint32(0,true);
 const items=JSON.parse(new TextDecoder().decode(data.subarray(4,off)));
 const atlas=new T.DataTexture(data.subarray(off,off+2*1024*1024),1024,1024,T.RGFormat,T.UnsignedByteType);
 atlas.name='16 botanical studies';atlas.generateMipmaps=true;atlas.minFilter=T.LinearMipmapLinearFilter;
 atlas.magFilter=T.LinearFilter;atlas.needsUpdate=true;
 off+=2*1024*1024;
 const meshes={};
 for(const [name,count,length] of items){
  const g=new T.InstancedBufferGeometry(),p=new Float32Array(count*3),n=new Int8Array(count*3),c=new Uint8Array(count*3),u=new Uint16Array(count*2),f=new Uint8Array(count*2),idx=new Uint16Array(length);
  for(let i=0;i<count;i++,off+=18){
   for(let k=0;k<3;k++){
    p[3*i+k]=d.getInt16(off+2*k,true)/2400;
    n[3*i+k]=d.getInt8(off+6+k);
    c[3*i+k]=d.getUint8(off+9+k);
   }
   u[2*i]=d.getUint16(off+12,true);u[2*i+1]=d.getUint16(off+14,true);
   f[2*i]=d.getUint8(off+16);f[2*i+1]=d.getUint8(off+17);
  }
  for(let i=0;i<length;i++,off+=2)idx[i]=d.getUint16(off,true);
  for(const [attr,buf,k,normalized] of [['position',p,3,false],['normal',n,3,true],['tissue',c,3,true],['uv',u,2,true],['response',f,2,false]])g.setAttribute(attr,new T.BufferAttribute(buf,k,normalized));
  g.setIndex(new T.BufferAttribute(idx,1));meshes[name]=g;
 }
 if(off!==data.byteLength)throw new Error('Bad botanical mesh pack');
 return {atlas,meshes}
}
const vert=`
 attribute vec4 locationScale;
 attribute vec4 pose;
 attribute vec3 tissue;
 attribute vec2 response;
 uniform float seconds,wet,fogD;
 uniform vec3 sun;
 varying vec2 st;
 varying vec3 lit;
 varying float kind,air;
 varying vec2 radiance;
 const float PI=3.14159265;
 vec2 turn(vec2 p,float a){float s=sin(a),c=cos(a);return mat2(c,s,-s,c)*p;}
 void main(){
   vec3 q=position,n=normal;vec3 origin=locationScale.xyz;
   float phase=pose.y;
   float scale=locationScale.w;
   float vibrato=seconds+phase;
   float magnitude=response.y/255.;
   #ifdef PLANT
     if(response.x>5.5){
       float seed=phase+127.*magnitude;
       float age=fract(seconds*.098+magnitude+.31*phase);
       vec2 off=(uv*4.-3.5)*vec2(.077,-.077)/.984;
       q.xy-=off;
       float fall=age*(.81+.19*age);
       float twist=seconds*3.1+seed+sin(seconds*2.+seed);
       q.y=mix(q.y,-.77,fall)+.18*sin(twist);
       vec2 drift=vec2(age*(6.4+3.*wet+3.1*cos(seed))+.73*sin(seconds*1.11+seed),
                       age*(1.7+2.6*sin(seed))+.61*cos(seconds*1.43+seed));
       q.xz+=turn(drift,pose.x);
       vec2 curl=turn(vec2(off.x,0.),twist*.75);
       q.xy+=turn(vec2(curl.x,off.y),twist);
       q.z+=curl.y;
       n.xz=turn(n.xz,twist*.75);n.xy=turn(n.xy,twist);
     }else{
       float wave=sin(seconds*1.7+origin.x*.17+origin.z*.23+q.y*.48);
       float breeze=wave*.62+sin(seconds*3.65+phase+q.y*.7)*.24+sin(seconds*6.23+q.x*4.+phase)*.14;
       float sway=magnitude*breeze*(.72+.4*wet);
       q.xz+=turn(vec2(.074,.045),pose.x)*sway;
       q.y+=.036*sway;
       n.xz+=vec2(.082,.065)*sway;
     }
     float torsion=pose.w;
     q.y*=torsion;n.y/=torsion;
   #elif defined(EGRET)
     float span=abs(q.x);
     float fly=seconds*9.78+phase;
     float beat=sin(fly);
     float strength=.16+.84*smoothstep(-.45,.23,sin(seconds*.72+.6*phase));
     if(response.x>4.5){
       float x=span-.081;
       float angle=(beat+.07)*strength*.77+.36*strength*smoothstep(.38,.77,span)*sin(fly-1.16);
       q.xy=vec2(.081,.068)+turn(vec2(x,q.y-.068),angle);q.x*=sign(position.x);
       n.xy=turn(n.xy,angle*sign(position.x));
       q.z-=.06*strength*cos(fly)*smoothstep(.34,.78,span);
     }
     q.y-=.061*strength*beat;
     q.xy=turn(q.xy,pose.w);n.xy=turn(n.xy,pose.w);
     q.zy=turn(q.zy,pose.z);n.zy=turn(n.zy,pose.z);
   #else
     float beat=sin(54.*seconds+phase);
     q.xy=turn(q.xy,sign(q.x)*(.43+.93*beat)); n.xy=turn(n.xy,sign(position.x)*(.43+.93*beat));
     q.xy=turn(q.xy,pose.w);n.xy=turn(n.xy,pose.w);
   #endif
   q.xz=turn(q.xz,-pose.x);
   n.xz=turn(n.xz,-pose.x);n=normalize(n);
   vec3 p=origin+q*scale;
   vec3 v=cameraPosition-p;
   float dist=length(v);v/=max(.0001,dist);
   kind=response.x;
   vec3 color=tissue*tissue;
   float up=max(0.,n.y);
   float diffuse=max(0.,dot(n,sun));
   float facing=clamp(1.-abs(dot(v,n)),0.,1.);
   float against=max(0.,dot(-v,sun));
   float voh=max(0.,dot(normalize(v+sun),n));
   float leaf=float(abs(kind-1.)<.5);
   float edge=against*against*against*facing;
   float pulse=1.+.19*sin(vibrato*1.75+q.y*.72);
   float vertical=.49+.51*smoothstep(-.09,2.9,p.y);
   vec3 temp=vec3(.68,.87,1.2)*(.32+.32*up)+vec3(1.26,1.03,.79)*(.22+.51*diffuse);
   temp+=leaf*(vec3(.39,.33,.17)*edge+.075);
   lit=color*temp*vertical;
   #ifndef EGRET
     lit*=pose.z;
   #endif
   lit*=mix(vec3(1.18,1.,.84),vec3(.75,1.,1.18),.5+.5*sin(phase*16.4));
   float spec=pow(voh,28.)*.049+pow(voh,134.)*.17;
   lit+=spec*vec3(.74,.86,1.)*(.35+.65*wet)*(.23+leaf*.69);
   lit+=pow(facing,4.)*(.05+.03*wet)*vec3(.23,.47,.54);
   if(kind>2.5&&kind<3.5)lit=color*(2.09+.88*pulse);
   if(kind>3.5)lit=color*vec3(.95,1.08,1.12)*(.66+.42*diffuse);
   if(kind>5.5)lit=color*(.78+.46*abs(dot(n,sun)));
   radiance=vec2(leaf,clamp(1.-dist/108.,0.,1.));st=uv;
   float a=dist*fogD;air=exp(-a*a);
   gl_Position=projectionMatrix*viewMatrix*vec4(p,1.);
 }`;
const frag=`
 varying vec2 st;
 varying vec3 lit;
 varying float kind,air;
 varying vec2 radiance;
 uniform vec3 fogC;
 uniform sampler2D details;
 void main(){
   vec2 v=texture2D(details,st).rg;
   // The individual botanical studies share a mip chain. Feather each
   // tile's guard band to prevent the next tile bleeding into leaf tips.
   vec2 edge=.5-abs(fract(st*4.)-.5);
   float mask=smoothstep(.007,.104,min(edge.x,edge.y));
   if(radiance.x>.5&&v.g*mask<.29+.15*radiance.y)discard;
   if(kind>2.5&&kind<3.5&&v.g<.4)discard;
   vec3 c=lit*(.066+1.28*v.r);
   if(radiance.x>.5)c*=.88+.22*v.g;
   gl_FragColor=vec4(mix(fogC,c,air),1.);
 }`;
function instances(group,geo,name,material,n){
 const loc=new T.InstancedBufferAttribute(new Float32Array(n*4),4,false),pose=new T.InstancedBufferAttribute(new Float32Array(n*4),4,false);
 loc.setUsage(T.DynamicDrawUsage);pose.setUsage(T.DynamicDrawUsage);
 geo.setAttribute('locationScale',loc);geo.setAttribute('pose',pose);geo.instanceCount=0;
 const object=new T.Mesh(geo,material);object.frustumCulled=false;object.name=name;
 object.renderOrder=4;group.add(object);
 return {n:0,object,
   push(x,y,z,scale,yaw,seed,tint,aspect){
    if(this.n>=n)return;
    loc.setXYZW(this.n,x,y,z,scale);pose.setXYZW(this.n++,yaw,seed,tint,aspect);
   },
   finish(){
    object.visible=this.n>0;geo.instanceCount=this.n;
    if(this.n){
     loc.clearUpdateRanges();loc.addUpdateRange(0,this.n*4);
     pose.clearUpdateRanges();pose.addUpdateRange(0,this.n*4);
     loc.needsUpdate=pose.needsUpdate=true
    }
    this.n=0;
   }};
}
export function createBiome(scene){
 const {meshes,atlas}=unpack(),group=new T.Group();
 group.name='Kōsei | living infrastructure';scene.add(group);
 let seed=121372;
 const rnd=()=>((seed=Math.imul(seed,1664525)+1013904223)>>>0)/4294967296;
 const rr=(a,b)=>a+rnd()*(b-a);
 const light=scene.children.find(o=>o.isDirectionalLight);
 const uniforms={seconds:{value:0},wet:{value:.71},sun:{value:light?light.position.clone().normalize():new T.Vector3(-.54,.8,.22).normalize()},
    fogD:{value:scene.fog?.density||.005},fogC:{value:scene.fog?.color||new T.Color(0x526680)},details:{value:atlas}};
 function make(type){
  return new T.ShaderMaterial({uniforms,defines:{[type]:1},side:T.DoubleSide,vertexShader:vert,fragmentShader:frag,alphaToCoverage:false})
 }
 const groups={},plant=make('PLANT'),bird=make('EGRET'),butterfly=make('EMPEROR');
 const foliage=[];
 for(const name of forms)for(let lod=0;lod<=2;lod++){
  const key=name+lod;
  groups[key]=instances(group,meshes[key],key,plant,[60,320,1140][lod]);foliage.push(groups[key])
 }
 const flock=instances(group,meshes.egret,'Little egrets',bird,66);
 const gliders=instances(group,meshes.emperor,'Swallowtails',butterfly,144);
 const beds=[],cells=new Map();
 const key=(x,z)=>x*256+z;
 function add(kind,x,y,z,s=1,yaw=0,stretch=1){
  if(!forms.includes(kind)||!Number.isFinite(x+y+z+s+yaw+stretch))return;
  const id=key(floor(x/60),floor(z/60));
  if(!cells.has(id))cells.set(id,[]);
  const style=kind==='bed'?0:kind==='shrub'?1:kind==='vine'?2:3;
  const a=rr(0,TAU);
  const item={kind,x,y,z,s,yaw,style,stretch,a,tint:style===0?1:rr(.74,1.21)};
  cells.get(id).push(item);
  if(kind==='bed'||kind==='shrub'&&rnd()<.17&&y<5.6)beds.push(item);
 }
 const oldSpots=runtime.city.bioSpots;
 for(const f of oldSpots)add(f.kind,f.x,f.y,f.z,f.s||1,f.yaw??rr(0,TAU),f.stretch||rr(.85,1.18));
 // Green roofs are registered by the building generator in local planter space.
 for(const g of runtime.city.gardens){
  const {x,y,z,yaw,w,depth}=g;
  const sx=cos(yaw),sz=-sin(yaw),fx=sin(yaw),fz=cos(yaw);
  const segments=max(1,floor(w/(2.71+.32*rnd())));
  for(let k=0;k<segments;k++){
   const dd=w*((.5+k)/segments-.5),u=x+dd*sx,v=z+dd*sz;
   const radius=depth*.5;
   const scl=min(1.16,max(.54,radius*.78));
   add('shrub',u,y-.04,v,scl,rr(0,TAU),rr(.79,1.46));
   if(depth>1.5&&rnd()<.24)add(rnd()<.72?'pine':'maple',u,y-.06,v,rr(.35,.66)*scl,rr(0,TAU),rr(.82,1.08));
   if(rnd()<.66)add('vine',u+fx*(radius+.06),y,v+fz*(radius+.06),rr(.72,1.26),yaw,rr(.54,1.84))
  }
 }
 // Sidewalk trees replace the old crossed sprites. Crowns are lifted above
 // the pedestrian streams. Gaps frame the central waterfall and kiosk signs.
 for(let i=-5;i<=5;i++)for(let j=-6;j<=5;j++)for(let side=0;side<4;side++){
  const X=[1,0,-1,0][side],Z=[0,1,0,-1][side];
  const xc=side%2===0?i*120:j*120+60,zc=side%2===0?j*120+60:i*120;
  const n=((i+6)*133+(j+8)*47+side*71)%17;
  for(const along of [-9,31,-16.4,15.4,-28.5,6.3]){
   const x=xc-X*10.87-Z*along,z=zc-Z*10.87+X*along;
   const axial=abs(abs(x)-10.87)<.001;
   const entry=axial&&z>10&&z<70;
   const old=n<8&&(along===-9||along===31);
   const rail=abs(z+180)<7;
   if(!entry&&!old&&rnd()<.46)continue;
   if(entry&&x<0&&z<41)continue;
   add('bed',x,.153,z,1,side*PI/2,1);
   let tree=old||rnd()<.45;
   if(!old&&along===-28.5&&n<=4)tree=false;
   if(entry)tree=x<0?abs(z-51)<1:abs(z-29)<1||abs(z-53.7)<1;
   if(axial&&z<0&&z>-38&&x<0)tree=false;
   if(tree){
    let which=rnd();let kind=which<.19?'sakura':which<.44?'pine':'maple';
    if(entry)kind=x<0?'sakura':z>49?'maple':'pine';
    const size=entry?(x<0?.98:z>49?.70:.92):rr(.68,.91);
    add(kind,x,.374,z,size,rr(0,TAU),min(rail?.92:1.5,rr(.86,1.08)))
   }
  }
 }
 for(const sign of [-1,1])for(let j=0;j<5;j++){
  const x=29+16*j,z=-300+sign*39;
  add(j%2===0?'sakura':'pine',x,.1,z,rr(.85,1.21),rr(0,TAU));
  for(let i=0;i<4;i++)add('shrub',x-4+i*2.6,.17,z,rr(.72,1.17),rr(0,TAU));
 }
 // A sampled, closed spline follows the waterfall shelves and then crosses
 // the avenue at seven metres. The derivatives generate pitch and banking.
 const channel=new T.CatmullRomCurve3([[-34,4.2,43],[-48,3.6,55],[-56,5.8,62],[-62,9.8,55],[-64,14.75,43],[-48,13.4,43],[-27,9.3,37],[-8,8.7,42],[10,10.,40],[22,13,15],[12,12,-2],[-4,12,-22],[-20,16,-20],[-27,18,-3],[-24,13.7,21]].map(p=>new T.Vector3(...p)),true);
 const gulls=[];
 const flockLayout=[[0,0,0],[1.23,.4,-2.5],[-2.1,.06,-3.5],[2.97,.4,-5.1],[-4.,.39,-6.36],[4.79,.7,-7.7],[-5.3,.92,-8.9],[1.69,.73,-8.72]];
 for(let k=0;k<5;k++)for(const [spread,y,delay] of flockLayout)gulls.push({k,spread,y,delay,ph:rr(0,TAU),s:rr(.78,1.14)});
 const p=new T.Vector3(),d=new T.Vector3(),dd=new T.Vector3();
 function birds(t,x,z){
  const coast=channel.getLength();
  for(const f of gulls){
   let X,Y,Z,heading,bank,pitch;
   if(f.k===0){
    if(x*x+z*z>315*315)continue;
    const u=((t*9.08+f.delay)/coast+.308+2)%1;
    channel.getPointAt(u,p);channel.getTangentAt(u,d);channel.getTangentAt((u+.036)%1,dd);
    heading=Math.atan2(d.x,d.z);pitch=Math.asin(d.y);
    X=p.x+cos(heading)*f.spread;Z=p.z-sin(heading)*f.spread;
    Y=p.y+f.y*1.3+sin(t+.4*f.ph)*.20;
    bank=max(-.58,min(.58,(d.x*dd.z-d.z*dd.x)*.65));
   }else{
    const west=f.k===1||f.k===2;
    const east=f.k===4;
    const a=(t*.103+f.ph*.0023+f.delay*.018)+f.k*1.53;
    X=(west?-300:east?340:0)+cos(a)*(west?21:47)+f.spread;
    Z=(f.k===1?-268:f.k===2?229:east?187:420)+sin(a)*(west?117:65);
    Y=(west?24:east?113:64)+f.y+sin(a*4.+f.ph*.23)*2.4;
    heading=Math.atan2(-sin(a)*(west?21:47),cos(a)*(west?117:65));bank=.17;
    pitch=.12*cos(a*4.+f.ph*.23);
   }
   if((X-x)**2+(Z-z)**2>190*190)continue;
   flock.push(X,Y,Z,f.s,heading,f.ph,pitch,bank);
  }
  flock.finish();
  for(const b of beds){
   if((b.x-x)**2+(b.z-z)**2>37*37)continue;
   const n=b.a>4.9?3:1;
   for(let j=0;j<n;j++){
    const a=t*1.47+b.a+2.17*j,bend=cos(a*.61);
    const X=b.x+cos(a)*(.56+.29*bend),Z=b.z+sin(a)*(.73+.44*bend),Y=b.y+1.34+.36*sin(1.64*a)+.132*sin(4.17*a)+.86*bend;
    gliders.push(X,Y,Z,1.15+.41*sin(b.a),-a,b.a+j*2.5,1.24,bend*.51);
   }
  }
  gliders.finish();
 }
 let lastX=Infinity,lastZ=Infinity,lx=0,lz=0,ly=0,lastMode=-1,lastLens=0,dir=new T.Vector3();
 const near=[25,26,19,35],mid=[46,47,49,85],far=[112,143,155,268];
 function update(dt,time,camera,wet,state){
  uniforms.seconds.value=time;uniforms.wet.value=wet;
  if(scene.fog){uniforms.fogD.value=scene.fog.density;uniforms.fogC.value=scene.fog.color}
  const {x,y,z}=camera.position;
  birds(time,x,z);
  camera.getWorldDirection(dir);
  const mode=runtime.sim?.params?.quality||0;
  const lens=camera.aspect*Math.tan(camera.fov*PI/360);
  if(abs(x-lastX)+abs(z-lastZ)+abs(y-ly)<1.35&&abs(lx-dir.x)+abs(lz-dir.z)<.047&&mode===lastMode&&abs(lastLens-lens)<.04)return;
  lastX=x;lastZ=z;ly=y;lx=dir.x;lz=dir.z;lastMode=mode;
  const f=mode===3?.63:mode===2?1.18:1.;
  lastLens=lens;
  const clip=cos(Math.atan(lens)+.35),edge=cos(Math.atan(lens)+.16);
  const cellsOut=6;
  const ix=floor(x/60),iz=floor(z/60);
  for(let i=ix-cellsOut;i<=ix+cellsOut;i++)for(let j=iz-cellsOut;j<=iz+cellsOut;j++){
   const cell=cells.get(key(i,j));if(!cell)continue;
   for(const o of cell){
    const dx=o.x-x,dz=o.z-z,dy=o.y-y,D2=dx*dx+dz*dz+dy*dy;
    if(D2>310*310)continue;
    const distance=sqrt(D2),depth=dx*dir.x+dy*dir.y+dz*dir.z;
    if(distance>49&&depth<distance*clip-11)continue;
    const style=o.style,size=max(.66,min(1.3,o.s));
    const visual=distance/size;
    if(visual>far[style]*(mode===3?.75:1.))continue;
    let lod=visual<near[style]*f?0:visual<mid[style]*f?1:2;
    // Retain a low-detail ring outside the chase view for rear mirrors
    // and local probes. Keep trees that straddle a frustum edge detailed.
    if(depth<distance*edge-(style===3?7*size:4)){
     lod=distance>30?2:max(lod,1);
    }
    groups[o.kind+lod].push(o.x,o.y,o.z,o.s,o.yaw,o.a,o.tint,o.stretch);
   }
  }
  for(const batch of foliage)batch.finish()
 }
 return {group,update,meshCount:Object.keys(meshes).length}
}
