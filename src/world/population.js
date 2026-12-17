/**
 * District residents and autonomous service agents.
 *
 * Responsibility: build the instanced crowd (residents, courier quadrupeds,
 * fliers, canopies) and animate every instance on the GPU from its gait stream.
 * Invariants: one InstancedMesh per character kind and LOD; UV tags carry the
 * articulation and dye IDs; the block layout is seeded and deterministic.
 * Exports: createPopulation(scene) -> { group, update, stats }.
 */

import { THREE } from '../core/three.js';
import { Eden } from '../core/geometry.js';

/* District residents and autonomous service agents, built in tools/population.py.
   One motion stream per instance. UV tags contain articulation IDs and dye IDs,
   so each level of detail uses one indexed draw regardless of joint count. */
const T=THREE, {PI,sin,cos,min,max,hypot,abs,floor,sqrt}=Math,TAU=PI*2;
const vsrc=`
attribute vec4 gait;
uniform float crowdClock;
uniform vec2 passingCar;
mat2 swing(float a){float c=cos(a),s=sin(a);return mat2(c,s,-s,c);}
void pivotX(inout vec3 p,inout vec3 n,vec2 yz,float a){
 mat2 R=swing(a);p.yz=R*(p.yz-yz)+yz;n.yz=R*n.yz;
}
void pivotY(inout vec3 p,inout vec3 n,vec2 xz,float a){
 mat2 R=swing(a);p.xz=R*(p.xz-xz)+xz;n.xz=R*n.xz;
}
float watchDriver(float yaw){
 vec2 toCar=passingCar-instanceMatrix[3].xz;
 float distanceToCar=length(toCar);
 vec2 heading=toCar/max(distanceToCar,.001);
 float front=-dot(heading,normalize(instanceMatrix[2].xz));
 float lateral=dot(heading,normalize(instanceMatrix[0].xz));
 float notice=(1.-smoothstep(11.,21.,distanceToCar))*smoothstep(-.75,.1,front);
 return mix(yaw,.85*lateral,notice);
}
void articulate(inout vec3 p,inout vec3 n){
 float bone=floor(uv.x*32.+.5);
 float phase=gait.x,stride=gait.y,shade=gait.z,person=gait.w;
 float glance=crowdClock*.89+person*24.;
 #if defined(FLIER)
  if(bone>1.5){
    float x=mod(bone,2.)*2.-1.;
    float z=step(3.5,bone)*2.-1.;
    pivotY(p,n,vec2(.437*x,.301*z),phase*x*z*17.);
  }
 #elif defined(QUADRUPED)
  if(bone==1.){
    pivotX(p,n,vec2(.537,-.302),.13*sin(glance*1.73)+.04*sin(phase*2.));
    pivotY(p,n,vec2(0.,-.302),watchDriver(.38*sin(glance)+.06*sin(phase)));
  }
  if(bone>=2.&&bone<10.){
    float side=mod(floor((bone-2.)*.5),2.)*2.-1.;
    float fore=step(5.5,bone)*2.-1.;
    float wave=sin(phase)*side*fore*stride;
    float lift=max(0.,cos(phase)*side*fore)*stride;
    if(mod(bone,2.)>.5)pivotX(p,n,vec2(.256,.131*fore),-.58*lift*fore);
    pivotX(p,n,vec2(.479,.233*fore),wave*.43+.32*lift*fore);
  }
  if(bone>=10.){
    if(bone>=12.)pivotY(p,n,vec2(0.,.623),.28*sin(glance*3.02-1.7));
    if(bone>=11.)pivotY(p,n,vec2(0.,.431),.24*sin(glance*3.02-.8));
    pivotY(p,n,vec2(0.,.236),.26*sin(glance*3.02));
    pivotX(p,n,vec2(.526,.236),.14*cos(glance*2.7));
  }
  p.y-=stride*(.0185-.0185*cos(2.*phase));
 #else
  float cycle=sin(phase)*stride;
  float gaitY=.005*sin(glance*1.93)-.041*cycle*cycle;
  float consult=(1.-step(.10,stride))*smoothstep(.35,.85,sin(glance*.746));
  if(bone==1.){
    pivotY(p,n,vec2(0.,0.),mix(watchDriver(.32*sin(glance)+.07*sin(phase)),-.29,consult));
    pivotX(p,n,vec2(1.5,-.01),-.052+.041*cos(glance*1.9)-.39*consult);
  }
  if(bone>1.5&&bone<7.5){
    float side=step(4.5,bone)*2.-1.;
    float action=step(.5,mod(bone-2.,3.));
    float stance=.314*side*cycle;
    float lift=max(0.,side*cos(phase))*stride;
    float knee=.80*lift*lift+.055*stride;
    float tilt=stance+knee*.468;
    if(mod(bone-2.,3.)>1.5)pivotX(p,n,vec2(.109,0.),knee-tilt-.20*lift);
    if(action>.5)pivotX(p,n,vec2(.487,-.014),-knee);
    pivotX(p,n,vec2(.925,.004),tilt);
  }
  if(bone>7.5&&bone<11.5){
    float side=step(9.5,bone)*2.-1.;
    float fold=step(0.,side)*shade;
    float shoulder=mix(-.295*cycle*side-.074+.015*sin(glance),0.,fold);
    float elbow=mix(.162+.089*max(0.,-cycle*side)+.032*cos(glance),1.681,fold);
    if(side<0.){
      shoulder=mix(shoulder,.27,consult);
      elbow=mix(elbow,1.75,consult);
    }
    if(mod(bone,2.)>.5)pivotX(p,n,vec2(1.143,.013),elbow);
    if(bone==9.)pivotY(p,n,vec2(-.246,.013),.44*consult);
    pivotX(p,n,vec2(1.397,.003),shoulder);
  }
  if(bone==12.)pivotX(p,n,vec2(1.216,-.309),.043*sin(glance+phase*.29));
  if(bone==0.||bone==1.||bone>7.5){
    pivotY(p,n,vec2(0.,0.),-.057*cycle);
    pivotX(p,n,vec2(.963,0.),-.019*stride+.011*cos(glance));
  }
  p.x+=.017*cos(phase)*stride*clamp(p.y,0.,1.);
  p.y+=gaitY;
 #endif
}
`;
const dyes=`
float pigment=floor(uv.y*16.+.5);
vec3 dye=instanceColor;
float identity=gait.w;
if(pigment==1.)vColor.xyz=dye;
else if(pigment==2.)vColor.xyz=dye*.29;
else if(pigment==3.)vColor.xyz=dye*.63;
else if(pigment==4.)vColor.xyz=dye*.47+vec3(.072,.079,.091);
else if(pigment==5.)vColor.xyz=color*mix(vec3(.40,.32,.32),vec3(1.12,1.29,1.35),identity);
else if(pigment==6.)vColor.xyz=color*mix(1.,7.,step(.77,identity));
else if(pigment==7.)vColor.xyz=color*mix(1.,1.9,step(.77,identity));
else if(pigment==8.)vColor.xyz=mix(color,vec3(1.,.268,.036),step(.56,identity));
else vColor.xyz=color;
vColor.xyz*=.52+.58*smoothstep(.0,.95,position.y);
`;
function material(kind){
 const m=Eden.mat(),fork=m.clone(),base=m.onBeforeCompile;
 fork.side=kind==='CANOPY'?T.DoubleSide:T.FrontSide;
 fork.defines={...fork.defines,[kind]:1};fork.customProgramCacheKey=()=> 'population-4-'+kind;
 fork.userData.secs={value:0};fork.userData.driver={value:new T.Vector2()};
 fork.onBeforeCompile=s=>{
  base(s);
  s.uniforms.crowdClock=fork.userData.secs;s.uniforms.passingCar=fork.userData.driver;
  s.vertexShader=vsrc+s.vertexShader
    .replace('#include <color_vertex>','#include <color_vertex>\n'+dyes)
    .replace('#include <beginnormal_vertex>','#include <beginnormal_vertex>\nvec3 popCoord=position; articulate(popCoord,objectNormal);')
    .replace('#include <begin_vertex>','vec3 transformed=popCoord;');
 };
 return fork;
}
function agents(parent,name,cap,mat){
 const geo=Eden.geo('population',name),obj=new T.InstancedMesh(geo,mat,cap);
 obj.name='District / '+name;parent.add(obj);obj.count=0;obj.frustumCulled=false;
 const posture=new T.InstancedBufferAttribute(new Float32Array(cap*4),4).setUsage(T.DynamicDrawUsage);
 geo.setAttribute('gait',posture);obj.instanceMatrix.setUsage(T.DynamicDrawUsage);
 const color=new T.Color();obj.setColorAt(0,color);obj.instanceColor.setUsage(T.DynamicDrawUsage);
 return {obj,reset(){obj.count=0},place(M,tint,phase,stride,umbrella,salt){
   if(obj.count>=cap)return;
   const i=obj.count++;obj.setMatrixAt(i,M);obj.setColorAt(i,color.setHex(tint));
   posture.setXYZW(i,phase,stride,umbrella,salt);
 },commit(){
   obj.visible=!!obj.count;
   if(obj.visible){obj.instanceMatrix.needsUpdate=true;obj.instanceColor.needsUpdate=true;posture.needsUpdate=true;}
 }};
}
function scanLight(parent){
 // The lower cap of the frustum doubles as a moving ground projection.
 // Single-sided cylinder walls and a reversed cap prevent additive doubling.
 const geometry=new T.CylinderGeometry(.05,.85,1,36,1,false);
 const index=geometry.index.array;
 for(let i=0;i<index.length;i+=3){
  if(geometry.attributes.normal.getY(index[i])<-.9)
   [index[i+1],index[i+2]]=[index[i+2],index[i+1]];
 }
 const clock={value:0};
 const m=new T.ShaderMaterial({transparent:true,blending:T.AdditiveBlending,depthWrite:false,
  uniforms:{clock},
  vertexShader:`varying vec3 coord; varying float panel; varying float attenuation; varying float angle;
   void main(){
    coord=position;panel=-normal.y;
    vec4 mv=modelViewMatrix*instanceMatrix*vec4(position,1.);
    attenuation=1.-smoothstep(30.,53.,-mv.z);
    vec3 direction=normalize(normalMatrix*vec3(normal.x,.23,normal.z));
    angle=dot(direction,-normalize(mv.xyz));
    gl_Position=projectionMatrix*mv;
   }`,
  fragmentShader:`varying vec3 coord; varying float panel; varying float attenuation; varying float angle; uniform float clock;
  void main(){
   float f;
   if(panel>.95){
    float r=length(coord.xz)/.85;
    float line=exp(-300.*pow(abs(r-.843),2.));
    float dash=exp(-170.*pow(abs(coord.x*cos(clock*2.)-coord.z*sin(clock*2.)),2.));
    f=(1.-smoothstep(.0,1.,r))*.085+.16*line+.12*dash*(1.-smoothstep(.76,.97,r));
   }else{
    float h=clamp(coord.y+.5,0.,1.);
    float sweep=sin(3.14159265*fract(h+.51*clock));
    f=(.017+.037*h+.089*pow(h,6.))*smoothstep(.0,.81,angle)*(.91+.18*pow(max(0.,sweep),14.));
   }
   gl_FragColor=vec4(.09,.72,1.,f*attenuation);
  }`});
 const mesh=new T.InstancedMesh(geometry,m,8);
 mesh.name='Courier / LiDAR projection';mesh.frustumCulled=false;mesh.instanceMatrix.setUsage(T.DynamicDrawUsage);
 parent.add(mesh);
 const M=new T.Matrix4();
 return {reset(time){mesh.count=0;clock.value=time},place(x,h,z){
  if(mesh.count>=8)return;
  const length=h-.345;
  mesh.setMatrixAt(mesh.count++,M.makeScale(1,length,1).setPosition(x,.028+length*.5,z));
 },commit(){mesh.visible=mesh.count>0;mesh.instanceMatrix.needsUpdate=true}};
}
function footing(parent){
 const m=new T.ShaderMaterial({transparent:true,depthWrite:false,polygonOffset:true,polygonOffsetFactor:-1,side:T.FrontSide,
  vertexShader:`varying vec2 coord; void main(){coord=uv*2.-1.;gl_Position=projectionMatrix*modelViewMatrix*instanceMatrix*vec4(position,1.);}`,
  fragmentShader:`varying vec2 coord;void main(){
    float r=dot(coord,coord);
    float a=(1.-smoothstep(.022,.90,r))*.40+.42*exp(-r*12.);
    gl_FragColor=vec4(.002,.005,.008,a);
  }`});
 const mesh=new T.InstancedMesh(new T.PlaneGeometry().rotateX(-PI*.5),m,310);
 mesh.frustumCulled=false;mesh.count=0;mesh.name='Long exposure contacts';
 mesh.instanceMatrix.setUsage(T.DynamicDrawUsage);parent.add(mesh);
 const M=new T.Matrix4(),s=new T.Vector3();
 return {reset(){mesh.count=0},add(x,z,angle,w,d){
   if(mesh.count>=310)return;
   mesh.setMatrixAt(mesh.count++,M.makeRotationY(-angle).scale(s.set(w,1,d)).setPosition(x,.157,z));
 },commit(){mesh.visible=mesh.count>0;mesh.instanceMatrix.needsUpdate=true}};
}
const fabrics=[0x192233,0x1a2542,0x40566b,0x36484a,0xe0c8ad,0xc6bcaa,0xb85337,0x2c4859,0x3c484f,0x7195ae,0x454054,0x813341,0x257379,0xb8556e,0x27263a,0xd1742b,0x8d7657,0x313246,0x904136,0xb2c4cc,0x926aaa,0xf6a236];
const mech=[0xe49533,0xff522c,0x1ea096,0x298bd7,0xc53c28,0xcedeeb,0xe7cf9c,0x617282];
const covers=[0x121625,0x2c3d59,0xa73a39,0xee7056,0x304652,0xe8dfd0,0x284969,0x942959,0x823e36,0x21676e,0x696479];
function generateBlocks(){
 let seed=174235;
 const rand=()=>((seed=Math.imul(seed,1664525)+1013904223)>>>0)/4294967296;
 const pick=arr=>arr[floor(rand()*arr.length)];
 const blocks=[];
 for(let row=-5;row<=5;row++)for(let col=-5;col<5;col++)for(const east of [false,true])for(const side of [-1,1]){
   const axis=row*120,centre=120*col+60,x=east?centre:axis+side*12.6,z=east?axis+side*12.6:centre;
   const garden=abs(x)<115&&abs(z)<115 || x>-360&&x<-240;
   const opening=axis===0&&!east&&centre===60;
   const actors=[];
   const density=garden?.52:max(.16,1.-hypot(x,z)/654);
   const count=opening?14:floor(6+rand()*4+14*density);
   for(let i=0;i<count;i++){
     const bot=rand()<.15;
     const type=bot?'Porter':rand()<.52?'Mika':'Jun';
     // A shared flow speed within each block keeps passers-by separated.
     const style=rand(),pace=1.135+.103*(col%2);
     const stay=rand()<.23;
     actors.push({kind:type,shade:pick(bot?mech:fabrics),style,cover:pick(covers),raincut:bot?1.3:.1+.995*rand(),height:bot?.8+.194*rand():.905+.171*rand(),start:(i+.52*rand())*174/count,
       speed:stay?0:pace,lean:rand()*.155-.076,idle:rand()*2.65-1.35});
   }
   if(opening&&side<0){
     // The close encounter stays outside both the traffic and player lanes.
     actors[0]={...actors[0],kind:'Hachi',shade:0xff8625,start:39.9,speed:1.135,height:1.1,raincut:2};
     actors[1]={...actors[1],kind:'Porter',shade:0x11cbb8,start:131.5,speed:0,height:1.02,raincut:2,idle:1.2};
     actors[2]={...actors[2],kind:'Mika',start:35.7,speed:1.135,height:.97,cover:0xd7353f,shade:0xf19e34,raincut:.36};
     actors[3]={...actors[3],kind:'Jun',start:32.7,speed:1.135,height:1,shade:0x4f738e,raincut:.298};
     actors[10]={...actors[10],kind:'Jun',shade:0xdfb68b,start:127.4,speed:1.135,height:.93,raincut:2};
   }else if(opening){
     actors[0]={...actors[0],kind:'Kitsune',start:32,speed:1.135,height:1.05,raincut:2};
     actors[1]={...actors[1],kind:'Jun',start:128,speed:0,height:1.014,shade:0xbe2820,raincut:2,idle:-1.46};
   }else if(garden||rand()<.15){
     actors[0]={...actors[0],kind:garden&&rand()<.76?'Kitsune':'Hachi',shade:pick(mech),speed:1.135+.103*(col%2),height:.89+.21*rand(),raincut:2};
   }
   blocks.push({x,z,east,side,axis,centre,actors});
 }
 return blocks;
}
export function createPopulation(scene){
 const parent=new T.Group();parent.name='Shuto / residents and couriers';scene.add(parent);
 const mats={};for(const key of ['PERSON','QUADRUPED','FLIER','CANOPY'])mats[key]=material(key);
 const all=[],batch={};
 for(const name of ['Mika','Jun','Porter','Kasa','Hachi','Kitsune','Swift']){
   const mat=mats[name==='Swift'?'FLIER':name==='Kasa'?'CANOPY':['Hachi','Kitsune'].includes(name)?'QUADRUPED':'PERSON'];
   for(let i=0;i<(mat===mats.QUADRUPED||name==='Swift'?2:3);i++){
     const key=name+i;
     batch[key]=agents(parent,key,[36,152,300][i],mat);all.push(batch[key])
   }
 }
 const blocks=generateBlocks(),contact=footing(parent),scan=scanLight(parent),M=new T.Matrix4(),v=new T.Vector3(),forward=new T.Vector3();
 let citizens=0,machines=0,foxes=0;
 const drones=[];
 for(let i=-5;i<=5;i++)for(let k=-5;k<=4;k++){
   const hero=i===0&&k===0;
   if(hero||(((i+5)*47+(k+5)*7)%4===0))
    drones.push({x:i*120,z:k*120+60,spin:hero?-.137:(k%2?.218:-.218),a:hero?-3.424:((i*17+k*9)%5),color:hero?0xff812e:mech[abs(i+k)%mech.length]});
 }
 function update(dt,time,camera,wet,car){
   for(const b of all)b.reset();
   for(const m of Object.values(mats)){
    m.userData.secs.value=time;
    m.userData.driver.value.set(car?.x??camera.position.x,car?.z??camera.position.z);
   }
   contact.reset();scan.reset(time);citizens=machines=foxes=0;
   camera.getWorldDirection(forward);
   const px=camera.position.x,pz=camera.position.z;
   const fov=Math.atan(Math.tan(camera.fov*PI/360)*camera.aspect);
   const limit=cos(min(fov+.2,1.54));
   for(const b of blocks){
     if((b.x-px)**2+(b.z-pz)**2>182*182)continue;
     for(const p of b.actors){
       const quad=p.kind==='Kitsune'||p.kind==='Hachi',moving=p.speed>0;
       const wave=(p.start+p.speed*time)%174;
       const frac=abs(wave-87),along=b.centre+43.5-frac;
       let angle=(b.east?PI*.5:PI);
       const turn=sqrt(min(1,frac,87-frac));
       const across=b.axis+b.side*(moving?12.56+(wave<87?.545:-.545)*turn+p.lean:13.64);
       const x=b.east?along:across,z=b.east?across:along;
       const dx=x-px,dz=z-pz;
       const d2=dx*dx+dz*dz;
       if(d2>(quad?72*72:128*128))continue;
       const d=sqrt(d2),sight=dx*forward.x+dz*forward.z;
       if(d>8&&sight<limit*d-2)continue;
       if(moving){
         angle+=b.side*PI*(wave<87?(1-turn)*.5:(1+turn)*.5);
         angle+=.04*sin(.74*time+p.style*15);
       }else{
         angle=(b.east?(b.side>0?0:PI):(-b.side*PI*.5))+p.lean+p.idle*.393;
       }
       const blend=d>=46?2:d>=(quad?28:18.75)?1:0;
       const level=quad?min(1,blend):blend;
       const open=wet>p.raincut?1:0;
       const pace=moving?(quad?8.92:5.5)*p.speed/p.height:1.05;
       const phase=time*pace+p.style*TAU;
       M.makeRotationY(-angle).scale(v.setScalar(p.height)).setPosition(x,.153,z);
       batch[p.kind+level].place(M,p.shade,phase,moving?.97:.023,open,p.style);
       if(open)batch['Kasa'+level].place(M,p.cover,phase,moving?.97:.023,open,p.style);
       if(d<75)contact.add(x,z,angle,quad?.79:.92,quad?1.59:1.12);
       if(p.kind==='Kitsune')foxes++;
       else if(quad||p.kind==='Porter')machines++;
       else citizens++;
     }
   }
   for(const d of drones){
     if((d.x-px)**2+(d.z-pz)**2>128*128)continue;
     const t=time*d.spin+d.a;
     const x=d.x+cos(t)*8.78,z=d.z+sin(t)*18.1;
     const h=3.52+.436*sin(2.*t)+.149*cos(time*1.64+d.a);
     const dx=x-px,dz=z-pz;
     if(dx*dx+dz*dz>90*90)continue;
     const yaw=Math.atan2(-sin(t)*8.78*d.spin,-cos(t)*18.1*d.spin);
     M.makeRotationY(-yaw).multiply(rotor.makeRotationX(.117+.069*sin(time*1.66+d.a))).multiply(rotor.makeRotationZ(.17*sin(t+.67))).setPosition(x,h,z);
     batch['Swift'+(dx*dx+dz*dz<29*29?0:1)].place(M,d.color,time*1.12,1,0,.22);machines++;
     if(dx*dx+dz*dz<54*54)scan.place(x,h,z);
   }
   for(const b of all)b.commit();contact.commit();scan.commit();
 }
 const rotor=new T.Matrix4();
 return {group:parent,update,get stats(){
  return {citizens,machines,foxes,draws:all.filter(a=>a.obj.count>0).length,triangles:all.reduce((n,b)=>n+b.obj.geometry.index.count*b.obj.count/3,0)};
 }};
};
