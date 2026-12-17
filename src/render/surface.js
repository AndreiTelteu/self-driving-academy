/**
 * Road surface + atmosphere: planar mirror, procedural asphalt, rain and sky dome.
 *
 * Invariants: the mirror pass renders layers 3, or only 1 on `quality === 3`;
 * at most 12 traffic lamps are forwarded per frame; shader strings stay untouched.
 *
 * Contract: `createSurface(scene)` -> { ground, uniforms, resize(w,h), render(...) }.
 * `render()` mirrors the main camera and fills the uniforms that `sun.js` shares.
 */
import { THREE } from '../core/three.js';
import { runtime } from '../core/runtime.js';

const T=THREE;
function noiseTexture(){
 const w=512,b=new Uint8Array(w*w*4); let seed=1738;
 function rnd(){seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/4294967296}
 const random=Float32Array.from({length:w*w},rnd);
 const get=(u,v)=>random[(u&511)+((v&511)<<9)];
 function noise(x,y,n){
   x*=n;y*=n;let h=Math.floor(x),k=Math.floor(y),a=x-h,d=y-k;
   a*=a*(3-2*a);d*=d*(3-2*d);
   const i=(h+1)%n,j=(k+1)%n;
   return (get(h,k)*(1-a)+get(i,k)*a)*(1-d)+(get(h,j)*(1-a)+get(i,j)*a)*d
 }
 for(let y=0;y<w;y++)for(let x=0;x<w;x++){
  const i=(x+y*w)*4;
  let u=x/w,v=y/w;
  b[i]=255*get(x,y);
  b[i+1]=255*(noise(u,v,6)*.42+noise(u,v,14)*.235+noise(u,v,33)*.18+noise(u,v,70)*.09+noise(u,v,185)*.075);
  b[i+2]=255*(noise(u,v,211)*.54+noise(u,v,80)*.3+get(x,y)*.16);
  b[i+3]=255
 }
 const t=new T.DataTexture(b,w,w,T.RGBAFormat);t.wrapS=t.wrapT=T.RepeatWrapping;t.generateMipmaps=true;t.minFilter=T.LinearMipmapLinearFilter;t.magFilter=T.LinearFilter;t.needsUpdate=true;return t
}
function sky(scene,shared){
 const dome=new T.Mesh(new T.SphereGeometry(2,40,20),new T.ShaderMaterial({
 depthWrite:false,side:T.BackSide,uniforms:shared,
 vertexShader:`
 varying vec3 vDir;
 void main(){vDir=position;gl_Position=(projectionMatrix*vec4(mat3(viewMatrix)*position,1.)).xyww;}`,
 fragmentShader:`
 varying vec3 vDir;
 uniform sampler2D noiseMap;
 uniform float rain,t,dusk;
 float cloud(vec3 p){
  vec2 u=p.xz*.0022+vec2(.00061*t, .00018*t);
  float f=texture2D(noiseMap,u).g*.74+texture2D(noiseMap,u*2.36-p.y*.0017).g*.26;
  return smoothstep(.32,.63,f+rain*.11-abs(p.y-66.)*.008);
 }
 void main(){
  vec3 d=normalize(vDir);
  float y=max(.018,d.y);
  vec3 glow=normalize(vec3(.14,.28,-.96));
  float g=pow(clamp(dot(d,glow),0.,1.),7.);
  vec3 high=mix(vec3(.02,.105,.173),vec3(.011,.022,.05),rain);
  vec3 haze=mix(vec3(.45,.64,.78),vec3(.17,.23,.33),rain);
  vec3 c=mix(high,haze,exp(-y*5.))+vec3(1.,.52,.27)*g*1.28*(1.-rain);
  float disk=length(d-glow);
  c+=vec3(1.,.57,.24)*(1.-rain)*(8.*(1.-smoothstep(.045,.047,disk))+1.45*exp(-disk*11.));
  vec3 mist=vec3(0.);float trans=1.;
  for(int i=0;i<15;i++){
    float h=40.+float(i)*3.7;
    vec3 p=d*(h/y)+vec3(cameraPosition.x*.052,0.,cameraPosition.z*.052);
    float a=cloud(p);
    float lit=max(0.,a-cloud(p+vec3(2.,7.,-7.)));
    vec3 l=mix(vec3(.038,.056,.095),vec3(.28,.36,.52),clamp((h-42.)*.023+lit,0.,1.))*(1.-.48*rain);
    l+=g*(.26+lit*2.3)*vec3(1.,.46,.26)*(1.-rain);
    mist+=l*trans*a*.38;trans*=1.-a*.38;
  }
  c=mix(c*trans+mist,haze,exp(-y*15.));
  float night=max(0.,dusk);
  vec3 nocturne=c*vec3(.019,.068,.149)+vec3(.038,.023,.046)*exp(-y*6.);
  nocturne+=vec3(.52,.83,1.12)*(1.-smoothstep(.043,.044,disk))*trans;
  nocturne+=vec3(.031,.073,.12)*trans*exp(-disk*7.);
  float stars=textureLod(noiseMap,normalize(d).xy*.93,0.).r;
  nocturne+=smoothstep(.94,1.,stars)*trans*step(.15,y)*.21;
  c=mix(c,nocturne,night)+max(0.,-dusk)*g*vec3(1.72,.812,.321)*(.41+.59*trans);
  gl_FragColor=vec4(c,1.);
 }`
 }));
 dome.frustumCulled=false;dome.renderOrder=990;scene.add(dome);return dome
}
export function createSurface(scene){
 const traffic=Array.from({length:12},()=>new T.Vector4(0,0,0,-4000));
 const u={dusk:{value:0},noiseMap:{value:noiseTexture()},rain:{value:.7},wet:{value:1},t:{value:0},
  fogC:{value:scene.fog.color},fogD:{value:scene.fog.density},
  mirror:{value:null},projector:{value:new T.Matrix4()},player:{value:new T.Vector4()},
  sunDepth:{value:null},sunMatrix:{value:new T.Matrix4()},casting:{value:0},wyrm:{value:new T.Vector4()},wing:{value:.5},lamps:{value:traffic},lightCount:{value:0}};
 sky(scene,u);
 const ground=new T.Mesh(new T.PlaneGeometry(1800,1800).rotateX(-Math.PI/2),new T.ShaderMaterial({
 uniforms:u,vertexShader:`
 varying vec3 vP; varying vec4 vM;
 uniform mat4 projector;
 void main(){
 vP=(modelMatrix*vec4(position,1.)).xyz; vM=projector*vec4(vP,1.);
 gl_Position=projectionMatrix*viewMatrix*vec4(vP,1.);
 }`,fragmentShader:`
 #include <packing>
 uniform highp sampler2D noiseMap,mirror;
 uniform highp sampler2D sunDepth;
 uniform mat4 sunMatrix;
 uniform float casting;
 float aperture(vec3 pos){
   vec3 p=(sunMatrix*vec4(pos,1.)).xyz;
   float amount=1.-smoothstep(.375,.49,max(abs(p.x-.5),abs(p.y-.5)));
   if(amount<.001||casting<.01)return 1.;
   float shade=0.;
   vec2 texel=1./vec2(textureSize(sunDepth,0));
   for(int i=0;i<7;i++){
     float a=float(i)*2.4;
     vec2 d=vec2(cos(a),sin(a))*texel*sqrt(float(i))*.94;
     shade+=step(unpackRGBAToDepth(texture2D(sunDepth,p.xy+d)),p.z-.00045);
   }
   return 1.-shade*amount*casting*.074;
 }
 uniform float t,wet,rain,fogD;
 uniform vec3 fogC;
 uniform vec4 player,lamps[12],wyrm; uniform float wing;
 uniform int lightCount;
 varying vec3 vP; varying vec4 vM;
 float band(float x,float w,float a){return 1.-smoothstep(w-a,w+a,abs(x));}
 float sq(float x){return x*x;}
 float sat(float x){return clamp(x,0.,1.);}
 vec2 localPos(vec2 delta,float yaw){
  vec2 r=vec2(cos(yaw),sin(yaw));
  return vec2(dot(delta,r),dot(delta,vec2(-r.y,r.x)));
 }
 vec3 carLight(vec2 q,float brake,float size){
   float x=abs(q.x),z=q.y;
   float ahead=-z-1.5;
   float beam=smoothstep(-.15,1.,ahead)*exp(-max(0.,ahead)*.077);
   float bulb=exp(-sq((x-.73)/(size+max(0.,ahead)*.29)));
   float tail=exp(-sq((x-.69)/(.44+.12*abs(z-2.)))-.66*abs(z-2.35))*smoothstep(1.7,2.4,z);
   return vec3(1.,.013,.004)*tail*(.17+.48*brake)+vec3(.47,.61,.80)*beam*bulb;
 }
 void main(){
   vec2 p=vP.xz;vec3 V=cameraPosition-vP;
   float d=length(V);V/=d;
   vec2 r=mod(p+60.,120.)-60.;
   bool axis=abs(r.x)<abs(r.y);
   vec2 local=axis?r:r.yx;
   float x=abs(local.x),z=abs(local.y);
   if(x>14.65 && (max(abs(p.x),abs(p.y))<106. || (p.x> -346. && p.x< -254. && abs(p.y)<586.)))discard;
   vec2 roadUV=axis?p:p.yx;
   float fw=clamp(fwidth(x)*.65,.005,.21);
   float fz=clamp(fwidth(z)*.55,.008,.34);
   vec3 n=texture2D(noiseMap,p*.17).rgb;
   vec3 ng=texture2D(noiseMap,p*.048).rgb;
   float grain=texture2D(noiseMap,p*.61).r;
   float streak=texture2D(noiseMap,roadUV*vec2(.64,.041)).b;
   float salt=texture2D(noiseMap,p*.014).g;
   float tracks=band(abs(mod(x,5.)-2.5)-.83,.34,.22);
   float puddle=wet*smoothstep(.435,.61,ng.g*.58+n.g*.24+salt*.18+.048*tracks);
   float abrasion=clamp(.97+.78*(grain-.5)+.7*(n.b-.5)+.65*(ng.b-.5)+.63*(streak-.5),.24,1.65);
   float mottled=(.48+.97*ng.g)*(.68+.66*n.g);
   float base=.94-.19*tracks+.23*(streak-.5);
   vec3 asphalt=mix(vec3(.062,.077,.103),vec3(.021,.028,.041),wet)*base*abrasion*mottled;
   float mainseg=smoothstep(15.-fz,15.+fz,z);
   float divider=band(x-.117,.059,fw)*mainseg;
   float edge=band(x-9.43,.081,fw)*mainseg;
   float lane=band(x-5.,.081,fw)*mainseg*band(mod(z+3.,9.)-4.5,2.28,fz);
   float zebra=band(z-12.12,1.76,fz)*band(mod(x+.44,.88)-.44,.224,fw)*band(x,8.95,fw);
   float incoming=(axis?1.:-1.)*sign(local.x)*sign(local.y);
   float stop=band(z-15.,.23,fz)*band(x-4.76,4.59,fw)*step(incoming,-.5);
   float lX=mod(x,5.)-2.5;
   float lY=(z-25.);
   float arrow=max(band(lX,.106,fw)*band(lY-.3,1.95,fz),band(abs(lX)-.44*(lY+2.15),.157,fw)*band(lY+1.43,.83,fz));
   arrow*=band(x,9.5,fw)*step(incoming,-.5);
   float paint=sat(max(max(zebra,stop),max(arrow,max(lane,edge))));
   float wear=smoothstep(.12,.34,n.b*.6+grain*.26+ng.g*.14);
   vec3 stripe=mix(vec3(.47,.52,.57),vec3(.31,.345,.4),wet);
   asphalt=mix(asphalt,stripe*abrasion*(.65+.64*n.g),paint*wear);
   asphalt=mix(asphalt,vec3(.88,.35,.032)*abrasion,divider*wear*.89);
   float seam=band(mod((roadUV.x+.032*n.g)+.21,4.8)-2.4,.014,fw*.47);
   float rough=band(mod((roadUV.y+.008*n.g)+.1,31.3)-15.65,.031,fz*.44);
   asphalt*=1.-.46*max(seam,rough)*exp(-d*.032);
   float cover=length(vec2(local.x-1.1,mod(local.y+15.,30.)-15.));
   if(cover<.49){
    float grate=step(.51,fract(roadUV.y*16.))*step(.36,fract(roadUV.x*19.));
    float val=.046+.037*grate-.035*band(cover-.36,.026,fw);
    asphalt=mix(asphalt,vec3(val)*vec3(.8,.9,1.),band(cover,.4,fw));
   }
   float gutter=band(x-9.81,.17,fw)*step(10.,z);
   asphalt=mix(asphalt,vec3(.06,.072,.083)*abrasion*(1.-.84*band(mod(z,6.)-3.,.46,fz)*step(.42,fract(z*19.))),gutter);
   vec2 lp=vec2(x-8.58,min(abs(z-24.),abs(z-60.)));
   float street=exp(-dot(lp,lp)*.018);
   vec3 light=vec3(.68,.78,1.)*(.81+.26*salt)+vec3(1.48,1.37,1.18)*street;
   vec2 cq=localPos(p-player.xy,player.z);
   light+=carLight(cq,player.w,.55)*3.9;
   for(int i=0;i<12;i++){
    if(i>=lightCount)break;
    vec4 car=lamps[i]; vec2 delta=p-car.xy;
    if(dot(delta,delta)<660.)light+=carLight(localPos(delta,car.z),car.w,.46)*1.97;
   }
   vec2 uv=vM.xy/vM.w*.5+.5;
   float smoothness=puddle*.84+wet*.16;
   float roughness=1.-smoothness;
   float noh=clamp(V.y,.01,1.);
   vec2 normal=vec2(n.b-.5,ng.b-.5)*.48+vec2(n.g-.5,ng.g-.5)*.42+(grain-.5)*.18;
   vec2 ripple=texture2D(noiseMap,p*.452+vec2(.035*t,-.022*t)).rb-.5;
   normal+=ripple*rain*.145;
   vec2 waviness=normal*(.24+.76*roughness)*vec2(.105,.452)*(.34+noh);
   float lod=clamp(.02+roughness*3.6+d*.005,0.,4.6);
   vec2 mr=clamp(uv+waviness,.002,.998);
   vec3 reflection=textureLod(mirror,mr,lod).rgb;
   reflection+=.34*textureLod(mirror,clamp(uv+waviness*.5,.002,.998),min(5.5,lod+1.7)).rgb;
   reflection*=.746;
   float fresnel=.035+.965*pow(1.-noh,5.);
   float reflectance=(.036+wet*.77)*(.27+.73*smoothness)*(.28+.72*fresnel);
   reflectance+=.029*street;
   if(vM.w<0.)reflectance=0.;
   reflectance*=1.-.47*max(paint,divider);
   reflectance*=1.-.96*smoothstep(.45,.5,max(abs(uv.x-.5),abs(uv.y-.5)));
   float vis=aperture(vP);
   vec3 c=asphalt*light*mix(vis,1.,street*.4)*(1.-.5*reflectance)+reflection*reflectance*(.8+.2*abrasion)*(.74+.26*vis);
   c+=.035*wet*street*vec3(.68,.63,.55);
   c+=vec3(.096,.001,.0)*smoothstep(1.9,2.6,cq.y)*exp(-abs(cq.y-2.6)*.55)*exp(-sq((abs(cq.x)-.7)/.62))*(1.+player.w*3.);
   float shadow=exp(-pow(abs(cq.x)/1.09,4.)-pow(abs(cq.y)/2.22,6.));
   c*=1.-.97*shadow;
   if(wyrm.w>.001){
    vec2 dr=localPos(p-wyrm.xy,wyrm.z);
    float a=abs(dr.x);
    float neck=exp(-sq((dr.x+sin(.135*dr.y)*1.28)/3.2)-sq(dr.y/20.));
    float fin=exp(-sq((a-8.)/(10.+wing*5.))-sq((dr.y-(a-7.)*.27)/5.1));
    c*=1.-.18*wyrm.w*max(neck,fin);
   }
   float power=exp(-abs(x-9.88)*1.22)*smoothstep(17.,23.,z);
   float chase=smoothstep(.61,.95,sin(z*.84-t*3.+salt));
   c+=vec3(.011,.35,.293)*power*(.28+.72*wet)*(.48+chase)*abrasion;
   c*=1.-.5*smoothstep(9.25,10.,x);
   c=mix(c,fogC,1.-exp(-sq(fogD*d)));
   gl_FragColor=vec4(c,1.);
 }`}));
 ground.frustumCulled=false;scene.add(ground);
 const mirrorCam=new T.PerspectiveCamera(),target=new T.Vector3();
 const rt=new T.WebGLRenderTarget(640,360,{type:T.HalfFloatType,generateMipmaps:true,minFilter:T.LinearMipmapLinearFilter});
 mirrorCam.layers.enable(1);u.mirror.value=rt.texture;
 return {ground,uniforms:u,resize(w,h){rt.setSize(Math.ceil(w),Math.ceil(h))},
 render(renderer,camera,state,t,wet,rain,vehicles){
   u.player.value.set(state.x,state.z,state.yaw,state.brake);u.t.value=t;u.rain.value=rain;u.wet.value=wet;u.fogD.value=scene.fog.density;
   let count=0;
   for(const car of vehicles){
    if(count>=12)break;
    if((car.x-state.x)**2+(car.z-state.z)**2<90*90){
     traffic[count++].set(car.x,car.z,car.yaw,car.brake||0);
    }
   }u.lightCount.value=count;
   mirrorCam.layers.mask=runtime.sim?.params.quality===3?1:3;
   mirrorCam.position.copy(camera.position);mirrorCam.position.y*=-1;
   camera.getWorldDirection(target);target.y*=-1;target.add(mirrorCam.position);
   mirrorCam.lookAt(target);mirrorCam.projectionMatrix.copy(camera.projectionMatrix);
   mirrorCam.projectionMatrixInverse.copy(camera.projectionMatrixInverse);mirrorCam.updateMatrixWorld();
   u.projector.value.multiplyMatrices(mirrorCam.projectionMatrix,mirrorCam.matrixWorldInverse);
   ground.visible=false;renderer.setRenderTarget(rt);renderer.render(scene,mirrorCam);ground.visible=true;
 }};
}
