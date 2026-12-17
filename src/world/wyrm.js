/**
 * Kōryū, the rain serpent.
 *
 * Responsibility: drive the moving spine along constant-distance circuits,
 * articulate every armour link in the transported frame, and emit the instanced
 * body parts, wings, feelers, mandible and additive corona.
 * Invariants: one instance stream per part name; director queries replay the
 * pose without touching the scene; the hero and canal circuits are fixed.
 * Exports: createWyrm(scene) -> { group, update, at, cameraClearance, ... }.
 */

import { THREE } from '../core/three.js';
import { Eden } from '../core/geometry.js';

/* Kōryū • rain serpent
 * A constant-distance path feeds the moving spine. Each armour link is
 * articulated in the transported frame, with its own stiffness and delay.
 * Local axes match the Blender component study in tools/wyrm.py. */
const T=THREE,V=T.Vector3,M=T.Matrix4,Q=T.Quaternion;
const {sin,cos,PI,min,max,atan2}=Math,TAU=2*PI;
const X=new V(1,0,0),Y=new V(0,1,0),Z=new V(0,0,1);
const clamp=(x,a,b)=>max(a,min(b,x));
const smooth=(a,b,x)=>{const u=clamp((x-a)/(b-a),0,1);return u*u*(3-2*u)};
const rings=24,barbs=new Set([1,3,5,7,12,14,16,18,20]);
const radius=[],distance=[0];
for(let i=0;i<rings;i++){
 const u=i/(rings-1),r=i<19?.87+.266*sin(PI*u*1.56)-.32*u*u*u:.521-.053*(i-19);
 radius.push(r);distance.push(distance[i]+3.23*r);
}
function circuit(points){
 const spline=new T.CatmullRomCurve3(points.map(p=>new V(...p)),true,'centripetal');
 spline.arcLengthDivisions=2048;
 const len=spline.getLength(),n=1536,path=spline.getSpacedPoints(n);
 const normals=path.map((p,i)=>{
   const v=new V().subVectors(path[(i+1)%n],path[(i+n-1)%n]);
   return v.set(v.z,0,-v.x).normalize();
 });
 // Match heading and transverse displacement at the first/last sample.
 const side=new V();
 return function(out,d,lateral,altitude){
   let f=d/len;f=(f-Math.floor(f))*n;
   const i=Math.floor(f);f-=i;
   out.lerpVectors(path[i],path[i+1],f);out.y+=altitude;
   return out.addScaledVector(side.lerpVectors(normals[i],normals[i+1],f),lateral);
 }
}
function alloys(clock,haze,feelers){
 const m=Eden.mat({envMapIntensity:1.04}),standard=m.onBeforeCompile;
 m.customProgramCacheKey=()=> 'koryu3/'+haze+'/'+feelers;
 m.onBeforeCompile=shader=>{
  standard(shader);
  shader.uniforms.kTime=clock;
  shader.vertexShader='uniform float kTime;\nvarying float kWave;\nvarying vec3 kBake;\n'+shader.vertexShader
   .replace('#include <color_vertex>',`#include <color_vertex>
    kBake=vec3(uv,0.);
    #ifdef USE_INSTANCING_COLOR
     if(instanceColor.b<.99){
       kBake.z=1.;
       // A bronze shell and blue-white plasma mark the western canal patrol.
       vec3 coat=color.rgb;
       if(finish.z>0.) coat=vec3(.014*coat.r,.49*coat.r+.4*coat.g,coat.r);
       else if(coat.b>coat.r*1.45) coat=vec3(coat.b*1.38,coat.g*.722,coat.r*.61);
       else coat*=vec3(.82,.95,1.04);
       vColor.rgb=coat;
     }
    #endif`)
   // Reflected instances share a draw and reverse their face winding.
   .replace('#include <beginnormal_vertex>',`#include <beginnormal_vertex>
    objectNormal*=sign(dot(cross(instanceMatrix[0].xyz,instanceMatrix[1].xyz),instanceMatrix[2].xyz));`)
   .replace('#include <begin_vertex>',`#include <begin_vertex>
    vec3 originK=instanceMatrix[3].xyz;
    kWave=0.5+0.5*cos(dot(originK,vec3(0.173,-0.213,0.274))+kTime*2.93);
    ${feelers?`
    float lag=max(0.,-transformed.z);
    float ripple=kTime*3.31+transformed.z*.61;
    transformed.y+=lag*(.106*sin(ripple)+.063*sin(kTime*1.84-lag*.43));
    transformed.x+=lag*(.095*cos(ripple*.84));`:''}`)
   .replace('#include <fog_vertex>',`#include <fog_vertex>
    #ifdef USE_FOG
     vFogDepth*=${haze.toFixed(3)};
    #endif`);
  shader.fragmentShader='varying float kWave;\nvarying vec3 kBake;\n'+shader.fragmentShader
   .replace('#include <metalnessmap_fragment>',`#include <metalnessmap_fragment>
     roughnessFactor=clamp(roughnessFactor+.096*kBake.x,.067,1.);`)
   .replace('#include <opaque_fragment>',`
     // Amber bounce from the core and cold edge light from the sky.
     float kRim=1.-clamp(dot(normal,normalize(vViewPosition)),0.,1.);
     float corona=kWave*kWave*kWave;
     vec3 thermal=(kBake.z>.5)?vec3(.08,.68,1.):vec3(1.,.179,.049);
     vec3 sourceHeat=kBake.y*thermal*(diffuseColor.rgb+vec3(.155))*(1.71+.692*corona);
     outgoingLight-=(outgoingLight-totalEmissiveRadiance)*min(.67,kBake.x*.82);
     outgoingLight+=diffuseColor.rgb*(vec3(.155,.113,.079)+thermal*.111*corona)+sourceHeat;
     outgoingLight+=totalEmissiveRadiance*(.67*corona-.13);
     outgoingLight+=vec3(.062,.195,.25)*kRim*kRim*(.46+.69*metalnessFactor);
     #include <opaque_fragment>`);
 };
 return m;
}
function plume(scene){
 // Small additive lens diffusion around the eyes and the paired power cores.
 const material=new T.ShaderMaterial({transparent:true,depthWrite:false,blending:T.AdditiveBlending,
   vertexShader:`varying vec2 kUV;varying vec3 energy;
    void main(){
      kUV=uv*2.-1.;
      vec4 P=modelViewMatrix*vec4(instanceMatrix[3].xyz,1.);
      energy=instanceMatrix[1].xyz*exp(-.000027*P.z*P.z);
      P.xy+=position.xy*instanceMatrix[0].x;
      gl_Position=projectionMatrix*P;
    }`,
   fragmentShader:`varying vec2 kUV;varying vec3 energy;
    void main(){
     float r=dot(kUV,kUV),w=max(0.,1.-r);
     gl_FragColor=vec4(energy*(w*w*w*.21+exp(-7.*r)+.67*exp(-31.*r)),1.);
    }`});
 const mesh=new T.InstancedMesh(new T.PlaneGeometry(2,2),material,16);
 mesh.name='Kōryū • corona';mesh.frustumCulled=false;mesh.count=0;
 mesh.instanceMatrix.setUsage(T.DynamicDrawUsage);scene.add(mesh);
 const tmp=new M(),v=new V();
 function add(parent,x,y,z,r,s){
   v.set(x,y,z).applyMatrix4(parent);
   if(mesh.userData.cold)tmp.set(r,s*.011,0,v.x,0,s*.56,0,v.y,0,s*.943,0,v.z,0,0,0,1);
   else tmp.set(r,s,0,v.x,0,s*.115,0,v.y,0,s*.021,0,v.z,0,0,0,1);
   mesh.setMatrixAt(mesh.count++,tmp);
 }
 return {mesh,add};
}
export function createWyrm(scene){
 const group=new T.Group();group.name='KŌRYŪ   /   DR-07';scene.add(group);
 const api={group,update,at,cameraClearance,wing:0,beat:0,head:new V(),shadow:new T.Vector4()};
 const clock={value:0},mat=alloys(clock,.842,false),cable=alloys(clock,.842,true),high=alloys(clock,.58,false);
 const glow=plume(group),parts={},draws=[];
 for(const name of Eden.names('wyrm')){
   const distant=name.startsWith('Far '),flex=name==='Filament'||name==='Tendril';
   const count=distant?(name==='Far vertebra'?100:8):name==='Vertebra'?30:name==='Barbed'?18:8;
   const obj=Eden.instances('wyrm',name,count);
   obj.material=distant?high:flex?cable:mat;
   obj.instanceMatrix.setUsage(T.DynamicDrawUsage);
   obj.instanceColor=new T.InstancedBufferAttribute(new Float32Array(count*3),3).setUsage(T.DynamicDrawUsage);
   parts[name]=obj;draws.push(obj);group.add(obj);
 }
 draws.push(glow.mesh);
 const hotCoat=new T.Color(1,1,1),coldCoat=new T.Color(1,1,0);
 let coat=hotCoat,closest=Infinity;
 // Director queries replay the same pose at arbitrary times. Cache each
 // part's oriented box without changing the scene or the sound source.
 const obstacles=[],driver={x:-3,z:68},queryPoint=new V();
 let inspecting=false,used=0,checkedTime=NaN;
 const progress=t=>8.96*t-9.14*sin(.588*t);
 function at(t,out=new V()){
   return low(out,progress(t),.59*sin(t*1.247),.626*sin(t*1.247-.91));
 }
 function cameraClearance(pos,t){
   if(t!==checkedTime){
     inspecting=true;used=0;
     try{animate(low,t,progress(t),1,true,null,driver);checkedTime=t}
     finally{inspecting=false}
   }
   let best=Infinity;
   for(let i=0;i<used;i++){
     const {box,inverse,radius,pad}=obstacles[i];
     const d=box.distanceToPoint(queryPoint.copy(pos).applyMatrix4(inverse))*radius-pad;
     if(d<=0)return 0;
     best=min(d,best);
   }
   return best;
 }
 function emit(name,matrix){
   const obj=parts[name];
   if(inspecting){
     const ob=obstacles[used]||(obstacles[used]={inverse:new M()});
     ob.box=obj.geometry.boundingBox;ob.inverse.copy(matrix).invert();
     ob.radius=matrix.getMaxScaleOnAxis();ob.pad=obj.material===cable?2.5:.24;
     used++;return;
   }
   obj.setColorAt(obj.count,coat);
   obj.setMatrixAt(obj.count++,matrix);
 }
 // The low circuit stays between the shrine and the tower at the aqueduct.
 const low=circuit([
   [-7.15,14.92,18.66],[-17.44,19.42,21.1],[-23.1,25.9,11.3],[-23.5,33.4,-6.2],[-19.1,37.9,-27.3],
   [-20.5,34.7,-50.6],[-11.3,30.8,-66],[6.3,32,-68],[19.2,41.2,-56.6],
   [21.8,32.2,-34.2],[22.4,24.6,-16.2],[17.1,20.2,1.4],[5.1,15.74,12.81]]);
 const canal=circuit([
  [-285,53,16],[-293,59,-138],[-279,51,-254],[-284,64,-373],[-275,72,-463],
  [-282,80,-506],[-307,78,-526],[-330,70,-491],[-319,63,-374],[-324,49,-264],
  [-311,68,-106],[-319,45,52],[-306,66,175],[-321,53,322],[-328,62,459],
  [-315,84,525],[-287,77,518],[-274,66,479],[-288,59,302],[-278,56,159]]);
 const patrols=[
   {x:198,z:-207,y:217,r:314,h:3.76,s:2.07},
   {x:115,z:259,y:204,r:262,h:5.28,s:1.64}
 ];
 for(const p of patrols){
   const ctrl=[];
   for(let i=0;i<14;i++){
     const a=i*TAU/14+p.h;
     const px=p.x+p.r*cos(a);
     ctrl.push([px,p.y+14*sin(a*2+p.h)+61*smooth(83,170,px),p.z+p.r*.704*sin(a)]);
   }
   p.path=circuit(ctrl);
 }
 const position=Array.from({length:rings+2},()=>new V());
 const bases=position.map(()=>new M());
 const qa=new Q(),qb=new Q(),scale=new V(),v=new V(),h=new V(),up=new V(),side=new V(),fore=new V();
 const jaw=new M(),inner=new M(),outer=new M(),a=new M(),b=new M(),c=new M();
 const twist=(axis,angle)=>qb.setFromAxisAngle(axis,angle);
 function relative(out,parent,x,y,z,rot,k=1,sign=1){
   out.compose(v.set(x,y,z),rot,scale.set(k*sign,k,k)).premultiply(parent);
   return out;
 }
 function animate(path,time,d,s,isHero,camera,state){
   const cold=path===canal;
   if(!inspecting){coat=cold?coldCoat:hotCoat;glow.mesh.userData.cold=cold}
   const P=position;
   const phase=time*1.247,beat=time*1.88-1.85+.136*sin(time*1.19);
   path(P[0],d,s*.59*sin(phase),s*.626*sin(phase-.91));
   const range=inspecting?0:P[0].distanceTo(camera.position);
   if(range>650){
     if(isHero&&!inspecting&&range<closest){closest=range;api.head.copy(P[0])}
     return;
   }
   const near=isHero&&range<(cold?168:196);
   // A travelling lateral wave is constrained by fixed intervertebral length.
   for(let i=1;i<=rings+1;i++){
     const j=min(i,rings),l=distance[j]+(i>rings?.748:0),t=i/rings;
     path(P[i],d-l*s,s*(.59+3.8*t)*sin(phase-.145*l),s*(.626+1.81*t)*sin(phase-.91-.191*l));
     const spacing=s*(i>rings?.748:radius[i-1]*3.23);
     P[i].sub(P[i-1]).setLength(spacing).add(P[i-1]);
   }
   let bank,anchor;
   for(let i=0;i<=rings+1;i++){
     const j=min(rings,i),dorsal=distance[j];
     if(!i)fore.subVectors(P[0],P[1]);
     else if(i===rings+1)fore.subVectors(P[i-1],P[i]);
     else fore.subVectors(P[i-1],P[i+1]);
     fore.normalize();side.crossVectors(Y,fore).normalize();up.crossVectors(fore,side);
     bank=(isHero?.15+.133*sin(phase-.168*dorsal):.21)*(.25+.75*smooth(16,30,P[i].y));
     if(isHero)bank-=.193*(1-smooth(15,21,P[i].y));
     const matrix=bases[i];
     qa.setFromRotationMatrix(matrix.makeBasis(side,up,fore));
     if(!i){
       // Independent gimbal tracks the car on a low pass.
       h.set(state.x-P[0].x,1-P[0].y,state.z-P[0].z).normalize();
       const track=(1-smooth(19,44,P[0].y))*smooth(-.835,-.11,h.dot(fore));
       const yaw=.09*sin(phase*.73)+track*clamp(atan2(h.dot(side),h.dot(fore))*.465,-.681,.681);
       const pitch=.088+.047*cos(phase)+track*clamp(-h.dot(up)*.77,-.328,.403);
       qa.multiply(twist(Y,yaw)).multiply(twist(X,pitch));bank*=.52;
     }
     qa.multiply(twist(Z,bank));
     const r=s*(i===0?1.335:i===rings+1?.36:radius[i-1]);
     matrix.compose(P[i],qa,scale.setScalar(r));
     if(i===5){
       anchor=matrix;
       if(isHero&&!inspecting&&range<closest){
         closest=range;
         const loc=P[5];
         api.shadow.set(loc.x,loc.z,atan2(fore.x,-fore.z),1-smooth(12,cold?82:63,loc.y));
         api.wing=.5+.5*sin(beat);
         api.beat=max(0,-cos(beat))**3;
         api.head.copy(P[0]);
       }
     }
     if(!i)emit(near?'Mask':'Far mask',matrix);
     else if(i<=rings)emit(near?(barbs.has(i-1)?'Barbed':'Vertebra'):'Far vertebra',matrix);
     else if(near)emit('Standard',matrix);
   }
   if(near){
     const gape=.218+.106*sin(phase*1.736+.48)+.184*max(0,cos(phase*.622))**5;
     relative(jaw,bases[0],0,-.831,-.73,twist(X,gape));emit('Mandible',jaw);
     if(!inspecting)glow.add(bases[0],0,-.851,3.17,3.5,1.24*gape);
   }
   const alt=smooth(13,33,P[5].y/s);
   for(const sign of [-1,1]){
     const fold=.172+(.18+.167*alt)*sin(beat);
     relative(inner,anchor,sign*1.82,1.01,-.058,twist(Z,sign*fold),1,sign);
     if(!near){emit('Far fan',inner);continue}
     emit('Humeral fan',inner);
     const extension=(.186+.179*alt)*sin(beat-.94);
     qa.setFromAxisAngle(Z,extension).multiply(twist(Y,.127+.11*cos(beat))).multiply(twist(X,.396+.247*cos(beat-.285)));
     relative(outer,inner,7.4,.119,.5,qa);emit('Carpal fan',outer);
     if(!inspecting)glow.add(outer,0,-.89,0,1.8,.36);
     if(!inspecting)glow.add(bases[0],sign*2.08,.92,2.0,2.5,1.07+.1*sin(time*3));
     for(let i=0;i<2;i++){
       qa.setFromAxisAngle(X,.08*sin(beat*1.27+i)).multiply(twist(Y,.129*sign*cos(time*1.982-.7)));
       if(i)relative(a,jaw,sign*.842,-.731,4.7,qa,1,sign);
       else relative(a,bases[0],sign*1.55,.03,3.84,qa,1,sign);
       emit(i?'Filament':'Tendril',a);
       const t=beat+sign*.57+i*1.83;
       const elbow=P[i?15:4],retract=smooth(2,12,-elbow.x)*(1-smooth(19,24,elbow.y));
       relative(a,bases[i?15:4],sign*1.52,-.71,.33,twist(X,.283+.56*retract+.123*cos(t)),1-i*.12,sign);
       relative(b,a,1.56,-2.06,-1.18,twist(X,-.221-1.03*retract+.371*sin(t)));
       relative(c,b,.057,-1.943,1.99,twist(X,.14+.161*retract+.274*cos(t-.73)));
       emit('Scapula',a);emit('Piston',b);emit('Gauntlet',c);
     }
   }
 }
 function update(dt,time,camera,wet,state,pathTime=time){
   for(const m of draws)m.count=0;
   api.shadow.w=0;api.beat=0;clock.value=time;closest=Infinity;
   if(state.x!==driver.x||state.z!==driver.z){
     driver.x=state.x;driver.z=state.z;checkedTime=NaN;
   }
   // The opening shot can hold station while servos and wings keep moving.
   animate(low,time,progress(pathTime),1,true,camera,state);
   animate(canal,time*.84+1.65,time*17.3+284,1.18,true,camera,state);
   for(const p of patrols)animate(p.path,time*.643+p.h,time*22,p.s,false,camera,state);
   for(const m of draws){
     m.visible=m.count>0;
     if(m.visible){
       m.instanceMatrix.needsUpdate=true;
       if(m.instanceColor)m.instanceColor.needsUpdate=true;
       // Per-batch swept bounds allow the probe and mirror cameras to cull.
       if(m.frustumCulled){m.computeBoundingSphere();if(m.material===cable)m.boundingSphere.radius+=3.1}
     }
   }
 }
 return api;
};
