/**
 * Aoba Line | Series 06 rapid service.
 *
 * Paints the local print sheet for backlit glazing and passenger silhouettes,
 * then instances cab, coach, bogie, axle, collector and track meshes from the
 * `train` pack. The viaduct and contact wires belong to `world/streets.js`.
 *
 * Invariants:
 *   - formations repeat every 600 m along lineZ; cars ride railTop
 *   - axles spin, the carbody only heaves and rolls (pickup stays on the wire)
 *   - nearest(x, z, time) reports the closest formation for camera/audio
 *
 * createTrain(scene) -> { group, nearest, update(dt, time, camera, wet) }
 */

import { THREE } from '../core/three.js';
import { Eden } from '../core/geometry.js';

const T=THREE;
 const railTop=13.911, lineZ=-180, carPitch=19.66, speed=20;
 // A small local print sheet for backlit glazing, passenger silhouettes and service plates.
 function servicePrint(){
   const cv=document.createElement('canvas');
   cv.width=1536;cv.height=1024;
   const g=cv.getContext('2d',{alpha:false});
   function box(x,y,w,h,c){g.fillStyle=c;g.fillRect(x,y,w,h)}
   function oval(x,y,w,h,c){
     g.fillStyle=c;g.beginPath();g.ellipse(x,y,w,h,0,0,Math.PI*2);g.fill()
   }
   function text(str,x,y,sz,color,limit){
     g.font='900 '+sz+'px Arial, "Liberation Sans", "Noto Sans CJK JP", "Yu Gothic", sans-serif';
     g.fillStyle=color;g.textAlign='center';g.textBaseline='middle';g.fillText(str,x,y,limit)
   }
   let seed=1968;
   function rnd(){seed=Math.imul(seed,1664525)+1013904223|0;return (seed>>>0)/4294967296}
   for(let i=0;i<12;i++){
     g.save();g.translate(i%4*384,Math.floor(i/4)*256);
     g.beginPath();g.rect(0,0,384,256);g.clip();
     const grad=g.createLinearGradient(0,0,0,256);
     grad.addColorStop(0,'#233747');grad.addColorStop(.15,'#a6b7bd');
     grad.addColorStop(.43,i%4===2?'#b4d3d0':'#ffe6b6');
     grad.addColorStop(1,'#7a6961');
     box(0,0,384,256,grad);
     for(let j=0;j<3;j++){
       const x=5+j*128;
       box(x,84,117,105,'#938778');box(x+6,92,105,91,'#534d4e');
       box(x+8,98,101,21,'#ab9377');box(x+8,123,101,47,'#918376')
     }
     box(0,31,384,9,'#fffcd8');box(0,43,384,3,'#fffef5');
     box(0,48,384,6,'#334047');box(0,55,384,3,'#7e9795');
     const tint=['#c97551','#277485','#56689b','#688759'][i%4];
     box(258,80,95,62,tint);
     text(['光星中央','東京','青葉線','桜木'][i%4],305,109,24,'#f2e5ce',87);
     for(let k=0;k<4;k++){
       const x=44+k*97;
       box(x,56,5,41,'#3a4348');
       g.beginPath();g.arc(x+2.5,106,12,0,Math.PI*2);g.strokeStyle='#363f46';g.lineWidth=4;g.stroke()
     }
     if(i%2===1){
       const x=46+Math.floor(rnd()*267);
       box(x,40,7,217,'#566063');box(x+1,40,2,217,'#bcc5c0')
     }
     for(let j=0;j<4;j++){
       const x=32+j*96+rnd()*38;
       box(x-34,197,80,72,'#314454');
       if(rnd()>.7)continue;
       const y=188-rnd()*24;
       oval(x,y,21,23,'#9f705b');
       oval(x-5,y-8,21,22,'#262938');
       oval(x-7,y+46,37,43,['#373744','#294259','#545058'][i%3])
     }
     if(i%3!==1){
       const x=rnd()*255+60,y=86+rnd()*25;
       oval(x,y,24,25,'#875c49');
       oval(x+8,y-5,24,28,'#202734');
       box(x-11,y+15,20,19,'#3c3440');
       oval(x+3,y+77,47,54,'#243344');
       box(x-42,y+79,90,117,'#243344')
     }
     const shade=g.createLinearGradient(0,0,0,256);
     shade.addColorStop(0,'#081a38b9');shade.addColorStop(.2,'#10233d00');shade.addColorStop(.84,'#14293e33');shade.addColorStop(1,'#07101d85');
     box(0,0,384,256,shade);
     g.restore()
   }
   const labels=['AOBA   /   06','光星中央   快速','青葉線   06','臨海   快速'];
   for(let i=0;i<4;i++){
     const x=i*384;
     box(x,768,384,124,'#0e2330');box(x+6,773,372,114,'#193847');
     box(x+6,773,372,5,'#6ffbdf');box(x+6,884,372,3,'#e99a47');
     oval(x+50,832,28,31,i%2?'#fbaa4f':'#47ded8');
     text('A',x+50,834,42,'#11243b',39);
     text(labels[i],x+225,834,56,i%2?'#ffd7a1':'#dcfff6',266)
   }
   const texture=new T.CanvasTexture(cv);texture.anisotropy=4;texture.flipY=false;
   texture.name='Aoba | lit saloons';return texture
 }
 function trainMaterial(uniforms){
   const mat=Eden.mat({side:T.FrontSide,envMapIntensity:.93});
   const surface=mat.onBeforeCompile;
   mat.name='Aoba | brushed ceramic and bronze';
   mat.customProgramCacheKey=()=> 'aoba-06';
   mat.onBeforeCompile=(shader,renderer)=>{
     surface(shader,renderer);
     Object.assign(shader.uniforms,uniforms);
     const common='varying vec2 vAobaTile;\nvarying float vAobaRear;\nvarying float vAobaAlong;\n';
     shader.vertexShader=common+shader.vertexShader.replace('#include <begin_vertex>',`
       #include <begin_vertex>
       vAobaTile=uv;
       vAobaRear=step(0.,instanceMatrix[0].x*(instanceMatrix[3].z+180.));
       vAobaAlong=position.x;
     `);
     shader.fragmentShader=common+'uniform sampler2D aobaPrint;\nuniform float aobaT,aobaRain;\n'+shader.fragmentShader
       .replace('#include <normal_fragment_maps>',`#include <normal_fragment_maps>
         roughnessFactor*=1.-.18*aobaRain;
       `)
       .replace('#include <lights_physical_fragment>',`
         if(abs(vEdenSurf.z-.923)<.001||abs(vEdenSurf.z-1.667)<.001){
           float k=floor(vAobaTile.x);
           if(k>=12.)k+=2.*vAobaRear;
           vec2 tile=vec2(mod(k,4.)*384.,floor(k/4.)*256.);
           vec2 scale=vec2(380.,k>=12.?120.:252.);
           vec2 uvA=vec2((fract(vAobaTile.x)-.0625)/.875,(vAobaTile.y-.015625)/.96875);
           vec3 px=texture2D(aobaPrint,(tile+2.+uvA*scale)/vec2(1536.,1024.)).rgb;
           diffuseColor.rgb=px*px*.14;
           totalEmissiveRadiance=px*px*(k>=12.?2.02:1.29);
         }
         if(abs(vEdenSurf.z-4.307)<.001&&vAobaRear>.5){
           diffuseColor.rgb=vec3(.71,.013,.001);
           totalEmissiveRadiance=vec3(4.04,.043,.008);
         }
         if(abs(vEdenSurf.z-2.72)<.001){
           float ripple=pow(max(0.,cos(vAobaAlong*.71+aobaT*5.)),12.);
           totalEmissiveRadiance*=.83+.42*ripple;
         }
         #include <lights_physical_fragment>
       `);
   };
   return mat
 }
 export function createTrain(scene){
   const group=new T.Group();group.name='Aoba 06 | rapid service';scene.add(group);
   const uniforms={aobaPrint:{value:servicePrint()},aobaT:{value:0},aobaRain:{value:0}};
   const material=trainMaterial(uniforms),layers={};
   for(const [name,capacity] of Object.entries({Cab:12,Coach:24,CabFar:12,CoachFar:24,Bogie:72,Axle:144,Collector:12,Track:80})){
     const batch=new T.InstancedMesh(Eden.geo('train',name),material,capacity);
     batch.instanceMatrix.setUsage(T.DynamicDrawUsage);
     batch.name='Aoba / '+name;batch.count=0;batch.matrixAutoUpdate=false;
     layers[name]=batch;group.add(batch)
   }
   const draws=Object.values(layers),cars=[];
   for(const d of [-1,1])for(let i=-1;i<=1;i++)for(let j=0;j<6;j++){
     cars.push({x0:600*i+d*((2.5-j)*carPitch-(d===-1?206:48)),z:lineZ-1.84*d,
       d,orientation:j===5?-d:d,cab:j===0||j===5,collector:j===1||j===4})
   }
   const m=new T.Matrix4(),spin=new T.Matrix4();
   function place(name,x,y,z,o,roll=0,axle=0){
     const mesh=layers[name];
     m.makeRotationY(o<0?Math.PI:0);
     if(roll)m.multiply(spin.makeRotationX(roll));
     if(axle)m.multiply(spin.makeRotationZ(axle));
     mesh.setMatrixAt(mesh.count++,m.setPosition(x,railTop+y,z))
   }
   // Adjacent six-car formations are separated by exactly 600 metres.
   function nearest(x,z,time){
     let best=Infinity,tx=0,tz=0,dir=1;
     for(const d of [-1,1]){
       const center=d*(speed*time-(d===-1?206:48));
       const sx=center+600*Math.round((x-center)/600),sz=lineZ-d*1.84;
       const d2=(sx-x)**2+(sz-z)**2;
       if(d2<best){best=d2;tx=sx;tz=sz;dir=d}
     }
     return {x:tx,z:tz,dir}
   }
   return {group,nearest,update(dt,time,camera,wet){
     uniforms.aobaT.value=time;uniforms.aobaRain.value=wet;
     const eye=camera.position;
     for(const m of draws)m.count=0;
     if(eye.y>7.2&&Math.abs(eye.z-lineZ)<77){
       const i=Math.round(eye.x/3.75);
       for(let k=i-19;k<=i+19;k++)for(const d of [-1,1])
          place('Track',3.75*k,0,lineZ-1.84*d,-d)
     }
     for(const a of cars){
       const {d,z,orientation:o,cab}=a;
       const x=((a.x0+d*time*speed+900)%1800+1800)%1800-900;
       const dist=(x-eye.x)**2+(z-eye.z)**2;
       if(Math.abs(x)>768||dist>335*335)continue;
       const near=dist<123*123;
       // The axles ride the rail. A very small secondary roll and heave move only
       // the suspended passenger compartment, keeping the pickup on its wire.
       const joint=Math.sin(x*Math.PI/15);
       const heave=.0052*joint+.003*Math.sin(.22*x+time*2);
       const roll=near?.0026*Math.sin(.28*x+time*.92):0;
       place((cab?'Cab':'Coach')+(near?'':'Far'),x,heave,z,o,roll);
       if(a.collector&&dist<216*216)place('Collector',x+3.11*o,0,z,o);
       if(!near)continue;
       const rotation=-speed*time/.35*d*o;
       for(let j=0;j<2;j++){
         const center=x+o*(j===0?-6.81:cab?4.05:6.81);
         place('Bogie',center,0,z,o);
         place('Axle',center+1.01,.35,z,o,0,rotation);
         place('Axle',center-1.01,.35,z,o,0,rotation)
       }
     }
     for(const m of draws){
       m.visible=m.count>0;
       if(m.visible){m.computeBoundingSphere();m.instanceMatrix.needsUpdate=true}
     }
   }}
 }
