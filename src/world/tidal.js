/**
 * Skywell gravity stations, the canal and the alpine watershed.
 *
 * Owns the tidal mirror channel, the falling-water instanced streams, the
 * impact mist billboards and the distant alpine panorama. Blender meshes in
 * the `tidal` pack stay shared across repeated structures.
 *
 * Invariants:
 *   - every structure batch is one InstancedMesh refilled in update(dt, …)
 *   - plant() publishes plantable sites into runtime.city.bioSpots
 *   - impact positions are published to runtime.skywellSources for audio
 *
 * createTidal(scene, surface) -> { update, world, channel, stations, planted }
 */

import { THREE } from '../core/three.js';
import { Eden } from '../core/geometry.js';
import { runtime } from '../core/runtime.js';

const T=THREE, {sin,cos,PI,min,max,abs}=Math,TAU=2*PI;
const vertex=`
 varying vec3 pos,wn,unit;
 varying vec4 tint;
 varying vec3 offset;
 uniform float secs;
 void main(){
  mat4 placement=modelMatrix*instanceMatrix;
  unit=position;offset=placement[3].xyz;
  mat3 a=mat3(placement);
  vec3 cr=vec3(dot(a[0],a[0]),dot(a[1],a[1]),dot(a[2],a[2]));
  wn=normalize(a*(normal/cr));
  pos=(placement*vec4(position,1.)).xyz;
  tint=vec4(1.);
  #ifdef USE_INSTANCING_COLOR
   tint.rgb=instanceColor;
  #endif
  #ifdef ROCK
   tint.a=clamp(sqrt(cr.y)/8.,0.,1.);
  #endif
  #ifdef FALL
    float t=sqrt(max(0.,-unit.y));
    float ebb=sin(64.*unit.x+secs*5.7-9.*t)*.63+sin(27.*unit.x+secs*4.9-12.*t)*.42;
    pos+=normalize(a[2])*(.07+.2*t)*t*ebb+normalize(a[0])*.17*t*sin(44.*unit.x-3.*secs);
    tint.a=sqrt(cr.y);
  #endif
  #ifdef WATER
    pos.y+=.024*sin(1.32*pos.x+pos.z*.62+secs*1.98)+.023*sin(.84*pos.z-pos.x*.57-secs*1.16);
  #endif
  gl_Position=projectionMatrix*viewMatrix*vec4(pos,1.);
  #ifdef DISTANT
    // Preserve front-to-back relief in the beyond-far-plane panorama.
    gl_Position.z=(.999915+min(.000082,gl_Position.w*.000000031))*gl_Position.w;
  #endif
 }`;
const pre=`
 uniform float secs,fogD;
 uniform vec3 fogC;
 uniform sampler2D fine;
 varying vec3 pos,wn,unit,offset;
 varying vec4 tint;
 float sq(float f){return f*f;}
 vec3 atmo(vec3 c){
   float d=length(cameraPosition-pos);
   return mix(fogC,c,exp(-sq(d*fogD)));
 }
 float satur(float t){return clamp(t,0.,1.);}
 vec3 noise3(vec2 uv){return texture2D(fine,uv).rgb;}`;
// Sedimentary ledges, moss masking and iron stains are resolved in world space
// to keep the original material scale across differently sized outcrops.
const stone=pre+`
 void main(){
  vec3 V=normalize(cameraPosition-pos);
  vec3 N=normalize(wn);
  if(dot(V,N)<0.)N=-N;
  vec2 uv=vec2(pos.x+.483*pos.z,pos.y*.95+.47*pos.z);
  vec3 low=noise3(uv*.046);
  vec3 edge=noise3(uv*.18);
  vec3 fineG=noise3(uv*.389+edge.bg*.025);
  float shale=sin(8.75*(pos.y+.056*pos.x+.16*sin(pos.z*1.4))+3.56*edge.g+7.7*low.g);
  float cut=smoothstep(.57,.93,shale)*smoothstep(.32,.64,low.b);
  float open=smoothstep(.02,.77,unit.y);
  vec3 dark=vec3(.027,.036,.049),gray=vec3(.17,.19,.21);
  vec3 stone=mix(dark,gray,smoothstep(.23,.71,low.g*.59+edge.g*.41));
  stone*=.61+.61*fineG.b+.32*(edge.b-.5)-.21*cut;
  float moss=smoothstep(.56,.735,.58*low.g+.36*edge.g+.13*fineG.b+.31*N.y+.047*shale+.058*open);
  vec3 leaf=mix(vec3(.015,.045,.024),vec3(.072,.15,.022),smoothstep(.21,.74,edge.g+.21*(fineG.b-.5)));
  stone=mix(stone,leaf,moss);
  N=normalize(N+vec3(low.b-.5,.31*(low.g-.5)+.086*shale,edge.b-.5)*.41);
  vec3 L=normalize(vec3(-.46,.76,.33));
  vec3 H=normalize(V+L);
  float nl=satur(dot(L,N));float sky=N.y*.42+.55;
  float fresnel=.038+.34*pow(1.-satur(dot(N,V)),5.);
  float spec=pow(satur(dot(N,H)),58.)*(.18+.46*edge.g);
  float ambient=.43+.37*open+.12*low.g;
  vec3 lit=stone*tint.rgb*ambient*(vec3(.58,.74,.94)*(.38+sky*.51)+vec3(.83,.72,.52)*nl);
  lit+=vec3(.47,.69,.83)*(.071*sky*sky*fresnel+.57*spec)*(1.-.88*moss);
  float swash=1.-smoothstep(-.35,.62,pos.y);
  lit*=1.-.45*swash;
  lit+=swash*vec3(.004,.067,.074)*(.71+.55*edge.b);
  gl_FragColor=vec4(atmo(lit),1.);
 }`;
const mountain=pre+`
 void main(){
   vec3 N=normalize(wn);
   vec2 uv=vec2(pos.x+.45*pos.z,pos.y-pos.z*.26);
   vec3 contours=noise3(uv*.0015);
   float cuts=abs(sin(.14*pos.y+.28*pos.x+.21*pos.z+17.2*contours.g));
   vec3 erosion=noise3(uv*vec2(.007,.003));
   vec3 broken=noise3(uv*vec2(.017,.009)+erosion.bg*.072);
   vec3 fragments=noise3(uv*vec2(.024,.014)+vec2(-.041,.013)*sin(15.*erosion.g));
   vec3 relief=normalize(N+vec3((erosion.g-.5)+.51*(fragments.g-.5),.51*(broken.g-.5),broken.b-.5)*1.13);
   float ridge=dot(relief,normalize(vec3(-.61,.32,.59)));
   float snow=smoothstep(.642,.826,unit.y+.252*(relief.y-.46)+.22*(contours.g-.54)
      +.16*(erosion.b-.5)+.32*(broken.g-.5)+.18*(fragments.g-.5)+.041*cuts);
   vec3 rock=mix(vec3(.012,.027,.041),vec3(.062,.079,.098),erosion.b+contours.g*.34);
   vec3 c=mix(rock,vec3(.49,.56,.69),snow);
   c=c*vec3(.47,.63,.89)*(.23+.6*max(0.,relief.y))+c*vec3(.97,.62,.40)*max(ridge,0.);
   c*=.68+.24*broken.b+.22*contours.g+.21*fragments.g;
   c+=vec3(.012,.024,.021)*smoothstep(.8,.97,cuts)*erosion.b;
   float dist=length(cameraPosition-pos);
   vec3 haze=fogC*vec3(1.05,1.115,1.23);
   float cloud=pow(1.-smoothstep(.14,.8,abs(2.1*(unit.y-.26)+.22*sin(.021*pos.x))),3.)*contours.g;
   float cirrus=noise3(vec2(.00044*(pos.x+pos.z),.003*pos.y)+vec2(.002*secs,0.)).g;
   cloud+=smoothstep(.47,.74,cirrus+.11*erosion.g)*(1.-smoothstep(.25,.8,unit.y));
   float opacity=clamp(.36+.32*(1.-unit.y)+.18*dist/1450.+.08*(fogD-.005)*180.,.28,.945);
   c=mix(c,haze,opacity);
   c=mix(c,haze*1.38,min(.85,cloud*.55));
   gl_FragColor=vec4(c,1.);
 }`;
const falling=pre+`
 void main(){
   // Integrate gravity along the stream: travel time is proportional to sqrt(drop).
   float v=sqrt(max(.0001,-unit.y));
   float fallTime=sqrt(2.*tint.a/9.81);
   float phase=v*fallTime-secs;
   float x=unit.x/(1.+.127*v*v);
   float jitter=noise3(vec2(x*.23+offset.x,phase*.124)).g;
   x+=(jitter-.5)*.037;
   vec3 strands=noise3(vec2(x*.84+offset.x*.03,phase*.085));
   vec3 sheet=noise3(vec2(x*.283,phase*.17+offset.z*.03));
   vec3 spray=noise3(vec2(x*1.41,phase*.29));
   float holes=.73*strands.g+.17*sheet.g+.11*spray.b;
   float eddy=noise3(vec2(x*.341+offset.x*.016,phase*.618)).g;
   float beam=smoothstep(.31,.68,.55*holes+.3*eddy+.15*jitter);
   float edge=1.-smoothstep(.388,.514,abs(x)+(.5-sheet.g)*.078+(.5-eddy)*.111);
   float alpha=smoothstep(.177,.506,holes+.041*(1.-v)*strands.b+.016*eddy);
   if(alpha*edge<.08)discard;
   float fibres=smoothstep(.22,.87,strands.b*.46+spray.b*.17+strands.g*.37);
   float foam=smoothstep(.62,1.,v+spray.g*.13+.15*(eddy-.5));
   float crest=1.-smoothstep(.02,.25,v);
   vec3 water=mix(vec3(.009,.082,.125),vec3(.18,.51,.62),smoothstep(.358,.71,sheet.g));
   vec3 c=mix(water,vec3(.79,.96,1.),satur(.43*fibres+.54*foam+crest*.22+.18*beam));
   c*=.26+.44*beam+.24*strands.b+.37*(spray.b-.37)+.24*foam;
   c+=vec3(.016,.54,.46)*exp(-9.*v);
   c*=.86+.23*edge;
   gl_FragColor=vec4(atmo(c*tint.rgb),alpha*edge*.96);
 }`;
const river=pre+`
 uniform mat4 projector;
 uniform sampler2D mirror;
 uniform vec4 plunge[6];
 uniform float shower;
 void main(){
   vec3 V=normalize(cameraPosition-pos);
   vec2 p=pos.xz;
   vec2 advect=p-vec2(secs*.13,secs*.74);
   vec3 a=noise3(advect*vec2(.028,.056));
   vec3 b=noise3(p*vec2(.052,.142)+vec2(.041*secs,.005*secs));
   vec3 c=noise3(advect*vec2(.214,.313)+vec2(-.01*secs,.085*secs));
   vec3 swell=noise3(advect*vec2(.095,.25)+a.bg*.04);
   vec3 cap=noise3(advect*vec2(.394,.791)+b.bg*.046);
   vec2 ripple=vec2(.35*a.g+.24*c.b+.32*swell.g+.09*cap.b-.50,.44*b.g+.32*c.g+.24*cap.g-.50);
   float caustic=pow(smoothstep(.22,.75,.58*b.b+.42*a.g),3.);
   float spray=0.;vec2 push=vec2(0.);
   for(int i=0;i<6;i++){
     vec4 q=plunge[i];vec2 h=p-q.xy;float r=length(h);
     float k=1.-smoothstep(q.z*.33,q.z,r);
     float wave=sin(5.*r-3.74*secs+5.4*c.g+3.48*cap.g);
     push+=k*wave*h/(r+.1);
     spray+=k*(.58+.18*wave+.52*(b.b-.5))*q.w;
   }
   vec3 N=normalize(vec3(.58*ripple.x+.061*push.x,1.,.64*ripple.y+.085*push.y));
   float nv=satur(dot(N,V));
   float fresnel=.035+.965*pow(1.-nv,5.);
   vec4 clip=projector*vec4(pos.x,0.,pos.z,1.);
   vec2 uv=clip.xy/max(.001,clip.w)*.5+.5;
   vec2 st=uv+(ripple+.04*push)*vec2(.16,.36)*(.29+.71*nv);
   vec3 reflected=textureLod(mirror,clamp(st,.002,.998),.68+1.8*a.g+.68*shower).rgb;
   float edge=smoothstep(.416,.511,max(abs(uv.x-.5),abs(uv.y-.5)));
   reflected=mix(reflected,vec3(.072,.135,.237),max(edge,step(clip.w,0.)));
   float wall=max(abs(unit.x),abs(unit.z));
   float shadow=smoothstep(.418,.49,wall);
   float light=smoothstep(.31,.58,a.g);
   vec3 base=mix(vec3(.004,.045,.058),vec3(.009,.19,.197),light*.76+.18*b.b);
   base+=vec3(.004,.054,.054)*caustic;
   vec3 col=mix(base,reflected,.19+.65*fresnel);
   float sparkle=pow(satur(dot(N,normalize(V+vec3(-.36,.316,-.86)))),132.);
   col+=vec3(.63,.91,1.)*sparkle*1.43;
   float rill=smoothstep(.579,.777,.5*swell.g+.3*c.b+.2*cap.g);
   col+=vec3(.038,.15,.17)*rill*(.42+.67*a.g);
   col*=1.-.28*shadow;
   col+=vec3(.009,.16,.12)*smoothstep(.487,.501,wall)*a.g;
   float froth=clamp(spray+smoothstep(.466,.505,wall)*.32+shower*.11*c.g,0.,1.);
   col=mix(col,vec3(.54,.83,.84),smoothstep(.12,.73,froth*.8+.52*(c.b-.44))*min(1.,froth*1.8));
   float spit=smoothstep(.4,.71,cap.g+.15*(cap.b-.5))*.53*smoothstep(.21,.6,spray);
   col=mix(col,vec3(.84,1.,1.),spit);
   gl_FragColor=vec4(atmo(col),1.);
 }`;
// Dynamic spray is another instanced mesh. Every quad travels on a ballistic
// trajectory, fades, then respawns inside a narrow band at the impact point.
const mistVertex=`
 uniform float secs;
 varying vec2 coord;varying float f;varying float luminous;varying float salt;
 void main(){
   vec3 center=instanceMatrix[3].xyz;
   float h=float(gl_InstanceID);
   vec3 rnd=fract(vec3(.7549,.5698,.3982)*(h+1.234));
   float freq=.53+.36*rnd.z;
   float age=fract(rnd.y+secs*freq),tau=6.283185*rnd.x;
   float r=length(instanceMatrix[0].xyz)*.5;
   vec3 tangent=normalize(instanceMatrix[0].xyz);
   vec3 forward=normalize(instanceMatrix[2].xyz);
   float size=length(instanceMatrix[1].xyz);
   center+=tangent*((fract(.219783*h+.17)-.5)*r*1.76+cos(tau)*age*1.57*size);
   center+=forward*((.45+rnd.z)*age*2.8*size+.56*sin(tau));
   float v=1.-abs(2.*age-1.);
   center.y+=size*(1.83+1.02*rnd.x)*age*(1.-age)*3.;
   float fine=step(.35,rnd.y);
   float w=size*mix(1.71+rnd.z*1.5,.027+.077*rnd.z,fine);
   vec4 view=viewMatrix*vec4(center,1.);
   vec2 extent=vec2(w,w*mix(.94,1.69,fine));
   view.xy+=position.xy*extent*(.51+.68*age);
   gl_Position=projectionMatrix*view;
   coord=position.xy;
   f=smoothstep(0.,.33,v)*mix(.19,.63,fine)*(1.-smoothstep(.55,1.,age));
   luminous=fine;salt=rnd.z+.071*secs;
 }`;
const mistFragment=`
 uniform sampler2D fine;
 varying vec2 coord;varying float f;varying float luminous;varying float salt;
 void main(){
   float r=dot(coord,coord);
   float feather=max(0.,1.-r);
   float noise=texture2D(fine,.11*coord+vec2(salt,.581)).g;
   gl_FragColor=vec4(vec3(.54,.81,.89)*(1.+.32*luminous),f*feather*feather*(.16+1.42*noise));
 }`;
export function createTidal(scene,surface){
 const world=new T.Group();world.name='Skywell | canal & watershed';scene.add(world);
 const channel=new T.Group();channel.name='Tidal mirror';
 surface.ground.add(channel);
 const shared=surface.uniforms;
 const impacts=Array.from({length:6},()=>new T.Vector4(0,0,1,0));
 const u={secs:{value:0},fine:shared.noiseMap,fogC:shared.fogC,fogD:shared.fogD,
  projector:shared.projector,mirror:shared.mirror,shower:shared.rain,plunge:{value:impacts}};
 const shader=(feature,fragmentShader,attributes={})=>new T.ShaderMaterial({
  uniforms:u,defines:{[feature]:1},vertexShader:vertex,fragmentShader,side:T.DoubleSide,forceSinglePass:true,...attributes
 });
 const basalt=shader('ROCK',stone),alp=shader('DISTANT',mountain);
 const stream=shader('FALL',falling,{transparent:true,depthWrite:true});
 const water=shader('WATER',river);
 const vapor=new T.ShaderMaterial({
  uniforms:u,vertexShader:mistVertex,fragmentShader:mistFragment,transparent:true,
  depthWrite:false,side:T.DoubleSide,forceSinglePass:true
 });
 const stations=[],sprays=[],parts={},meshes=[];
 let serial=423110;
 const random=()=>((serial=Math.imul(1664525,serial)+1013904223)>>>0)/4294967296;
 const roll=(a,b)=>a+(b-a)*random();
 const spots=runtime.city.bioSpots;
 const scaleV=new T.Vector3();
 function add(name,x,y,z,w=1,h=1,d=1,angle=0,material=null,range=200,variation=1){
   const list=(parts[name]||=([]));
   const m=new T.Matrix4().makeRotationY(angle).scale(scaleV.set(w,h,d)).setPosition(x,y,z);
   const item={m,x,y,z,w,h,d,angle,material,range,variation};
   list.push(item);return item;
 }
 const planted=[];
 function plant(kind,x,y,z,s=1,yaw=roll(0,TAU)){
   if(min(abs(x-120*Math.round(x/120)),abs(z-120*Math.round(z/120)))<15.5)return;
   if(abs(x)<30&&abs(z)<48&&kind!=='vine')s=min(s,(9.48-y)/8.2);
   if(s<.18)return;
   const site={kind,x,y,z,s,yaw};spots.push(site);planted.push(site);
 }
 function assembly(x,z,a){
  const cs=cos(a),sn=sin(a);
  function point(u,v){return [x+cs*u+sn*v,z-sn*u+cs*v]}
  function at(name,u,y,v,w,h,d,material,range,variation,angle=0){
   const [px,pz]=point(u,v);
   return add(name,px,y,pz,w,h,d,a+angle,material,range,variation)
  }
  function growth(kind,u,y,v,s,angle=roll(0,TAU)){
   const [px,pz]=point(u,v);plant(kind,px,y,pz,s,a+angle)
  }
  return {point,at,growth};
 }
 function pour(x,z,a,width,height,level,broad,white=1){
   const {point,at}=assembly(x,z,a);
   at('Cascade',0,level+height,0,width,height+.3,height,stream,315,white);
   const [cx,cz]=point(0,.273*height);
   const impact={x:cx,y:level,z:cz,r:width*.72,a,scale:broad};
   if(level<1)stations.push(impact);
   sprays.push(impact);
   // The detached ribbons separate slightly from the main jet in free fall.
   for(let i=0;i<5;i++){
     const j=(i-2)*.206;
     at('Rivulet',j*width,level+height-.083,roll(.044,.188),
       width*roll(.019,.062),height+.16,height*roll(1.01,1.25),stream,141,roll(.71,1.15),roll(-.064,.064));
   }
 }
 function basin(x,z,a,s,tier=true){
   const {point,at,growth}=assembly(x,z,a);
   const A=(name,u,y,v,w,h,d,material,range,variation,theta)=>at(name,u*s,y*s-.4,v*s,w*s,h*s,d*s,material,range,variation,theta);
   const grow=(kind,u,y,v,size,theta)=>growth(kind,u*s,y*s-.4,v*s,size*s,theta);
   const crest=tier?17.04:9.72,P=tier?8.25:0;
   A('CliffA',0,-.69,-4.04,6.9,crest+.08,4.13,basalt,295,.88);
   if(tier)A('CliffB',0,-.89,1.96,7.78,8.46,4.41,basalt,212,.93);
   A('Header',0,crest,0,1,1,1,null,211,1);
   let [ax,az]=point(0,.186*s);
   pour(ax,az,a,7.74*s,(crest-P)*s,P*s-.4,s);
   if(tier){
    A('Channel',0,P,2.91,10.14,.94,5.57,water,212);
    const [bx,bz]=point(0,5.69*s);
    pour(bx,bz,a,10.1*s,P*s,-.4,.93*s);
   }
   for(const sign of [-1,1]){
    if(tier){
     const args=[sign*6.41,7.72,4.78,1.1,1.1,1.1];
     A('Shoal',...args,null,82,1);
     A('Remote turbine',...args,null,221,1).nearest=82;
     A('Runner',...args,null,157,1).spin=2.17*sign;
    }
    for(let i=0;i<6;i++){
      const ux=(6.78+i*1.21+roll(-.31,.32))*sign;
      const vz=i*2.15-4.08;
      const upper=crest*(1.19-.168*i)+roll(-1.2,1.67);
      const [tx,tz]=point(ux*s,vz*s);
      const clearance=min(abs(tx-120*Math.round(tx/120)),abs(tz-120*Math.round(tz/120)))-14.81;
      const radius=min(3.61,.68*clearance/s);
      const h=min(radius*5.6,max(1.8,(abs(tx)<33&&abs(tz)<48)?min(upper,8.34/s):upper));
      if(radius<.51)continue;
      A(i%2?'CliffA':'CliffB',ux,-.7,vz,radius,h+.7,radius*.986,basalt,244,roll(.71,1.06),roll(-.41,.27));
      if(i%2===0)grow(i===4?'maple':'pine',ux,h-.45,vz,roll(.84,1.18));
      grow('shrub',ux,h-.38,vz+.11,roll(.87,1.48));
      for(let k=0;k<3;k++){
       const theta=roll(-.94,.94);
       grow('vine',ux+radius*.767*sin(theta),h-.21,vz+radius*.767*cos(theta),roll(.73,1.6),theta)
      }
    }
    for(let i=0;i<21;i++){
      const ux=(roll(6.17,13.39))*sign,vz=roll(4.89,13.86);
      const [tx,tz]=point(ux*s,vz*s);
      const gap=min(abs(tx-120*Math.round(tx/120)),abs(tz-120*Math.round(tz/120)))-15.1;
      const R=min(roll(.51,2.41),.57*gap/s);if(R<.34)continue;
      const h=R*roll(.69,1.76);
      A(i%2?'SkerryA':'SkerryB',ux,-.62,vz,R,h,R*.94,basalt,102,roll(.58,1.17),roll(-1,1));
      if(i%3===0)grow('shrub',ux,h-.89,vz,.51*R);
    }
   }
   for(let n=0;n<14;n++){
     const theta=n*(TAU/14),side=sin(theta)*7.64,z=8.91+cos(theta)*1.97;
     const r=roll(.51,1.08);
     A('Slate',side,-.41,z,r,.76*r,r*1.31,basalt,95,.7,roll(-1.4,1.4));
   }
 }
 function isle(x,z,R,h,flowers=true,number=5){
   add('Slope',x,-.88,z,R,h+.86,R*.793,roll(-.6,.6),basalt,213,roll(.75,.98));
   const hillScale=min(R/5.8,1.21);
   plant(flowers?'sakura':'pine',x,h-.48,z,hillScale*1.24);
   plant('shrub',x,h-.26,z,hillScale*1.62);
   for(let j=0;j<number;j++){
    const a=TAU*(j+roll(-.22,.26))/number;
    const r=roll(.21,.45)*R;
    const xx=x+sin(a)*R*.636,zz=z+cos(a)*R*.534;
    const rise=roll(.43,.89)*h;
    add(random()<.5?'SkerryA':'SkerryB',xx,-.66,zz,r,rise+.62,r,roll(0,6),basalt,157,roll(.53,1.05));
    if(j%2===0)plant(j%3===0?'maple':'pine',xx,rise-.64,zz,min(1.14,r/3.1));
    plant('shrub',xx,rise-.45,zz,min(1.42,r/2.4));
    for(let k=0;k<3;k++){
     const f=a+roll(-.38,.38);
     const q=roll(.58,1.8),u=x+sin(f)*R,v=z+cos(f)*R*.756;
     add('Slate',u,-.53,v,q,roll(.28,1.08),q*.8,f,basalt,90,roll(.58,.89));
    }
   }
 }
 // Bank cap and service band. The gapped azimuth keeps the rail at road level.
 function cell(x,z){
   add('Channel',x,-.40,z,91.52,1,91.52,0,water,278);
   for(let j=0;j<4;j++){
    const angle=j*PI/2;
    const place=assembly(x-45.1*sin(angle),z-45.1*cos(angle),angle);
    for(let i=0;i<10;i++){
     place.at('SeaWall',(i-4.5)*9.012,.041,0,1,1,1,null,103,1);
    }
   }
 }
 for(const x of [-60,60])for(const z of [-60,60])cell(x,z);
 basin(-37.1,22.7,.536,.997);
 basin(45.7,-51.3,-.82,1.35);
 // Central flood gardens. Keep the east bank above the eastern canal clear
 // for the large residential terrace, and the northwest for the pagoda.
 const parks=[
   [-78,58,15,9,1],[-60,78,12,4,0],[-33,91,9,3,1],[-25,82,4,1.3,0],[-89,29,9,6,0],
   [35,69,10,3.1,1],[28,85,7,1.6,0],[36,48,6.5,1.03,0],[32,23,5,1.35,1],
   [-38,-79,10,4.2,0],[-31,-54,8,2.3,1],[-38,-25,7,2,0],[-25,-95,5,2,0],
   [80,-43,14,10,1],[63,-82,18,6,0],[28,-87,10,3.61,1],[58,-25,7,1.42,0]
 ];
 for(const [x,z,r,h,p] of parks)isle(x,z,r,h,!!p,5);
 for(let i=-5;i<=4;i++){
  const z=i*120+60;
  cell(-300,z);
  const side=i%2===0?1:-1;
  // A longitudinal channel with offset, split islands. The elevated line
  // crosses at z=-180, so its entire central reach stays open.
  if(i===-2){
   isle(-324,z+27,9,3.75,true,5);isle(-279,z-22,10,4,false,6);
  }else{
   const s=i===3?1.27:i===-4?1.31:.954;
   if(i===3||i===-4||i===-1||i===1){
      basin(-300+side*22,z-10,-side*1.24,s,i!==1);
   }else{
      isle(-300+side*21,z-7,14,7.2,false,8);
      isle(-300+side*19,z+19,9,3.2,true,5);
   }
   isle(-300-side*27,z+23,10,4.7,i%3!==0,6);
   isle(-300-side*24,z-22,9,2.8,i%2===0,4);
  }
 }
 // Alpine skyline. The summit is centred on the canal's long view.
 add('Crown',-280,-104,-1298,581,566,533,.488,alp,Infinity);
 add('Crown',1212,-84,521,523,530,517,2.42,alp,Infinity);
 add('Crown',-1204,-87,366,479,491,571,1.75,alp,Infinity);
 add('Crown',260,-73,1271,672,489,549,-.48,alp,Infinity);
 for(let i=0;i<15;i++){
   const a=i*TAU/15;
   const h=roll(304,479);
   const r=roll(1336,1532);
   add('Foothill',sin(a)*r,-101,cos(a)*r,518,h,479,roll(.1,6),alp,Infinity,1);
 }
 // Share the real impact positions with the spatial sound mixer.
 runtime.skywellSources=stations;
 // One combined billboard batch for all impact plumes.
 const sprayGeometry=new T.PlaneGeometry(2,2);
 for(const spec of sprays){
   add('Vapour',spec.x,spec.y,spec.z,spec.r*1.72,spec.scale,1,spec.a,vapor,159);
 }
 const basis=new T.Matrix4(),spin=new T.Matrix4();
 const color=new T.Color();
 for(const [key,list] of Object.entries(parts)){
   const geometry=key==='Vapour'?sprayGeometry:Eden.geo('tidal',key);
   const mat=list[0].material||Eden.mat();
   const plume=key==='Vapour';
   const mesh=new T.InstancedMesh(geometry,mat,list.length*(plume?97:1));
   mesh.name='Tidal / '+key;
   mesh.frustumCulled=false;
   mesh.renderOrder=mat===alp?912:key==='Rivulet'?28:mat===stream?27:mat===vapor?29:mat===water?4:0;
   if(mat===water)channel.add(mesh);else world.add(mesh);
   mesh.instanceMatrix.setUsage(T.DynamicDrawUsage);
   meshes.push({key,list,mesh,plume,material:mat,rotate:key==='Runner'});
 }
 let ox=Infinity,oz=Infinity,view=0;
 const forward=new T.Vector3(),lastDir=new T.Vector3();
 const selected=[];
 function update(dt,time,camera,wet,state){
   u.secs.value=time;u.fogC.value=scene.fog.color;u.fogD.value=scene.fog.density;
   const x=camera.position.x,z=camera.position.z;
   camera.getWorldDirection(forward);
   const field=Math.atan(Math.tan(camera.fov*PI/360)*camera.aspect);
   const moved=Math.hypot(x-ox,z-oz)>1.43||lastDir.dot(forward)<.994||abs(view-field)>.04;
   // Use a generous horizontal frustum for both chase and mirrored cameras.
   // Pitched views keep their entire foreground, including directly below.
   const limit=cos(field+.23+abs(forward.y)*1.07);
   if(moved){
    ox=x;oz=z;view=field;lastDir.copy(forward);selected.length=0;
    for(const q of stations){q.d2=(q.x-x)**2+(q.z-z)**2;if(q.d2<143*143)selected.push(q)}
    for(let j=0;j<impacts.length;j++){
     const q=selected[j];
     if(q)impacts[j].set(q.x,q.z,q.r,1.02);else impacts[j].set(0,0,1,0);
    }
   }
   for(const {list,mesh,rotate,plume,material} of meshes){
    if(!moved&&!rotate)continue;
    let n=0;
    for(const m of list){
     const dx=m.x-x,dz=m.z-z,dist=Math.hypot(dx,dz),extent=Math.max(m.w,m.d);
     if(dist>m.range||dist<=(m.nearest||-1))continue;
     if(dx*forward.x+dz*forward.z<limit*dist-extent*1.29-11)continue;
     if(plume){
       for(let j=0;j<(dist<93?97:29);j++)mesh.setMatrixAt(n++,m.m);
     }else{
       if(rotate){
        spin.makeRotationZ(time*m.spin);
        basis.copy(m.m).multiply(spin);
        mesh.setMatrixAt(n,basis);
       }else mesh.setMatrixAt(n,m.m);
       if(material===basalt||material===stream)mesh.setColorAt(n,color.setScalar(m.variation));
       n++;
     }
    }
    mesh.instanceMatrix.needsUpdate=true;if(mesh.instanceColor)mesh.instanceColor.needsUpdate=true;
    mesh.count=n;mesh.visible=n>0;
   }
 }
 return {update,world,channel,stations,planted};
}
