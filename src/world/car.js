/**
 * Player and rival car assembly from the packed "garage" mesh set.
 *
 * Responsibility: decode garage meshes once, then build the car hierarchy
 * (pivots, axles, plate, dials, lens bloom, optional driver rig) and drive it.
 * Invariants: packed buffers stay shared by every car; garage decoding and the
 * procedural textures are verbatim from the original build; materials are
 * created lazily per key and cached with the decoded pack.
 * Exports: createCar(index = 0, paintHex) -> { root, update, paint, dispose }.
 */

import { THREE } from '../core/three.js';
import { getPack, hasPack } from '../core/packs.js';
import { Eden } from '../core/geometry.js';

/* Shuto. Packed mesh data from tools/garage.py, authored in metres. */
  let cache;
  // Periodic tangent-space water film. Each droplet's surface normal comes from
  // its spherical cap. A small fraction trail down the slope of the backlight.
  function waterNormals(){
    const T=THREE, size=512, data=new Uint8Array(size*size*4);
    let seed=20517;
    function rnd(){seed=(Math.imul(1664525,seed)+1013904223)>>>0;return seed/4294967296;}
    for(let i=0;i<data.length;i+=4){data[i]=data[i+1]=128;data[i+2]=data[i+3]=255;}
    for(let n=0;n<1050;n++){
      const cx=rnd()*size,cy=rnd()*size,r=.72+3.3*rnd()**3,flow=rnd()<.095;
      const ry=r*(flow?1.23+1.1*rnd():1.02+.27*rnd());
      for(let v=Math.floor(cy-ry);v<=cy+ry;v++)for(let u=Math.floor(cx-r);u<=cx+r;u++){
        const y=(v-cy)/ry,x=(u-cx)/r*(flow?1.09-.39*y:1),d=x*x+y*y;
        if(d>=1)continue;
        const o=(((v+size)%size)*size+(u+size)%size)*4;
        data[o]=Math.round(127.5+127*x);data[o+1]=Math.round(127.5+127*y);
        data[o+2]=Math.round(127.5+127*Math.sqrt(1-d));
      }
    }
    const texture=new T.DataTexture(data,size,size,T.RGBAFormat);
    texture.wrapS=texture.wrapT=T.RepeatWrapping;
    texture.generateMipmaps=true;texture.minFilter=T.LinearMipmapLinearFilter;
    texture.magFilter=T.LinearFilter;texture.anisotropy=4;texture.needsUpdate=true;
    return texture;
  }
  function unpack() {
    const T = THREE, b = getPack('garage');
    const len = new DataView(b.buffer,b.byteOffset,4).getUint32(0,true);
    const header = JSON.parse(new TextDecoder().decode(b.subarray(4,4+len)));
    let offset=4+len;
    const meshes={A:{},B:{},W:{}};
    for (const [kind,key,n,ni] of header.parts) {
      const g=new T.BufferGeometry(), input=new Int16Array(b.buffer,b.byteOffset+offset,6*n);
      const p=new Float32Array(n*3), normal=new Int16Array(n*3), shade=new Uint8Array(n*3);
      for(let i=0;i<n;i++) {
        const y=input[6*i+1]*.0001, x=Math.abs(input[6*i])*.0001, z=input[6*i+2]*.0001;
        // Soft ambient occlusion in wheel wells, sill returns and undertray.
        const ao=kind==='W'? .61+.39*Math.min(1,Math.max(0,(input[6*i]*.0001+.03)*6.1)):
          Math.min(1,.37+Math.max(0,y)*1.01) *
          (Math.abs(z)<1.93 && y<.68 && x<.775 ? .53:1);
        for(let c=0;c<3;c++){
          p[3*i+c]=input[6*i+c]*.0001;
          normal[3*i+c]=input[6*i+3+c];
          shade[3*i+c]=Math.round(255*ao);
        }
      }
      offset+=n*12;
      g.setAttribute('position',new T.BufferAttribute(p,3));
      g.setAttribute('normal',new T.BufferAttribute(normal,3,true));
      g.setAttribute('color',new T.BufferAttribute(shade,3,true));
      if(key==='paint'||key==='pearl'||key==='glass'){
        const uv=new Float32Array(2*n);
        for(let i=0;i<n;i++){
          const x=p[3*i],y=p[3*i+1],z=p[3*i+2];
          uv[i*2]=(key==='glass'?x*(1.84-.84*y):x+.73*y)*.91;
          uv[i*2+1]=((key==='glass'?.07:.49)*y-z)*.91;
        }
        g.setAttribute('uv',new T.BufferAttribute(uv,2));
      }
      if(key==='WingView'||key==='RearView'){
        const uv=new Float32Array(2*n),clamp=v=>Math.min(1,Math.max(0,v));
        for(let i=0;i<n;i++){
          const x=p[3*i],y=p[3*i+1],z=p[3*i+2];
          if(key==='WingView'){
            const sign=Math.sign(x),dx=x-sign*.981,dz=z+(kind==='A'?.452:.190);
            uv[i*2]=clamp(.5+(dx*Math.cos(.39)+sign*dz*Math.sin(.39))/.224);
            uv[i*2+1]=clamp(.5+(y-.93)/.092);
          }else{
            uv[i*2]=clamp(.5+(x-.057)/.208);
            uv[i*2+1]=clamp(.5+(y-(kind==='A'?1.064:1.195))/.058);
          }
        }
        g.setAttribute('uv',new T.BufferAttribute(uv,2));
      }
      g.setIndex(new T.BufferAttribute(new Uint16Array(b.buffer,b.byteOffset+offset,ni),1));
      offset+=ni*2;
      g.computeBoundingSphere();
      meshes[kind][key]=g;
    }
    return {meshes, wheels:header.wheels, styles:header.styles, water:waterNormals()};
  }
  function plate(index){
    const T=THREE,c=document.createElement('canvas'); c.width=512;c.height=256;
    const x=c.getContext('2d');x.fillStyle='#f1eee6';x.fillRect(0,0,512,256);
    x.strokeStyle='#97a4a4';x.lineWidth=8;x.strokeRect(2,2,508,252);
    x.fillStyle='#11362f';x.textAlign='center';x.textBaseline='middle';
    x.font='700 59px "Yu Gothic","Meiryo",sans-serif';
    x.fillText(index?'横浜  330':'品川  301',256,52);
    x.font='bold 68px "Yu Gothic","Meiryo",sans-serif';x.fillText(index?'み':'さ',57,166);
    x.font='700 153px "Arial",sans-serif';x.fillText(index?'66-03':'13-88',288,175,373);
    x.fillStyle='#6a7274';
    for(const a of [81,431]){x.beginPath();x.arc(a,55,9,0,2*Math.PI);x.fill();}
    const tex=new T.CanvasTexture(c);tex.colorSpace=T.SRGBColorSpace;tex.anisotropy=4;
    const mesh=new T.Mesh(new T.PlaneGeometry(.337,.167),new T.MeshStandardMaterial({
      map:tex,metalness:.16,roughness:.45,emissiveMap:tex,emissive:0xffffff,emissiveIntensity:.68
    }));
    mesh.position.set(0,.482,(index?2.24:2.28)+.055);
    mesh.name='Registration';return mesh;
  }
  function dialMarks(index){
    const T=THREE,c=document.createElement('canvas');
    c.width=1024;c.height=384;
    const ctx=c.getContext('2d'),scale=3200;
    ctx.textBaseline='middle';ctx.textAlign='center';
    for(const [cx,r,count,step,units] of [[-.095,.038,5,20,'LOAD'],[0,.055,9,1,'×1000'],[.095,.038,4,80,'km/h']]){
      const x=512+scale*cx,rr=r*scale;
      ctx.font='bold '+(cx?21:29)+'px Arial';
      for(let i=0;i<=count;i++){
        const a=Math.PI+.64-4.43*i/count;
        ctx.fillStyle=cx===0&&i>=8?'#fc7e57':'#d3ecfc';
        ctx.fillText(String(i*step),x+Math.cos(a)*.535*rr,192-Math.sin(a)*.535*rr);
      }
      ctx.fillStyle='#92bfd7';ctx.font='bold '+(cx?18:22)+'px Arial';
      ctx.fillText(units,x,192+rr*.55);
    }
    const texture=new T.CanvasTexture(c);texture.colorSpace=T.SRGBColorSpace;
    const mesh=new T.Mesh(new T.PlaneGeometry(.32,.12),new T.MeshBasicMaterial({
      map:texture,transparent:true,opacity:.89,depthWrite:false,alphaTest:.12
    }));
    mesh.name='Dial markings';mesh.position.set(.367,.731+.038*index,-.3645+.149*index);
    return mesh;
  }
  // Low-albedo rear lens scatter. A viewing cone and separate raised lenslets
  // keep the halo attached to the lamp plane, including in a planar reflection.
  function lensBloom(index){
    const T=THREE;
    const material=new T.ShaderMaterial({
      transparent:true,depthWrite:false,blending:T.AdditiveBlending,
      uniforms:{power:{value:.74},kai:{value:index}},
      vertexShader:`
       varying vec2 q; varying float gate;
       void main(){
         q=position.xy;
         vec3 V=normalize(cameraPosition-modelMatrix[3].xyz);
         gate=smoothstep(.10,.72,dot(V,modelMatrix[2].xyz));
         gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);
       }`,
      fragmentShader:`
       uniform float power,kai;
       varying vec2 q; varying float gate;
       void main(){
         float x=abs(q.x), y=q.y;
         float first=exp(-8.4*length(vec2(x-.60,y*1.6)));
         float second=exp(-9.4*length(vec2(x-.787,y*1.4)));
         float flare=exp(-4.9*abs(x-.604)-96.*abs(y-.008));
         float line=exp(-9.*max(0.,x-.72)-24.*abs(y-.035));
         float attenuation=exp(-2.7*abs(y))*(1.-smoothstep(1.03,1.49,x));
         float halo=(.45*first+.26*second+.34*flare+.135*line*(1.-kai))*attenuation;
         gl_FragColor=vec4(1.,.009,.014,gate*power*halo);
       }`
    });
    const m=new T.Mesh(new T.PlaneGeometry(3,1.09),material);
    m.position.set(0,index?.759:.737,index?2.340:2.389);m.name='Rear lens scatter';
    m.renderOrder=25;
    return m;
  }
  function pilotRig(body,steering,column,dy,dz){
    // Lightweight physics tests and older garage-only builds omit Eden.
    if(!hasPack('driver'))return null;
    const T=THREE,kit=new T.Group(),hands=new T.Group();
    kit.name='Yurei / racing suit';kit.position.set(0,dy,dz);body.add(kit);
    hands.name='Grips';hands.position.set(.369,.706,-.191);kit.add(hands);
    const piece=(name,label,parent=kit)=>{
      const mesh=Eden.mesh('driver',name);
      mesh.name=label;mesh.castShadow=true;parent.add(mesh);
      return mesh;
    };
    piece('Suit','Seat harness');
    const helmet=piece('Helmet','Helmet');
    helmet.position.set(.377,.977,.222);
    const baseAxis=new T.Vector3(0,0,-1);
    const rest=new T.Quaternion().setFromAxisAngle(new T.Vector3(1,0,0),-Math.atan(.27));
    const arms=[-1,1].map(side=>{
      const hand=side===1?'R':'L';
      const glove=piece('Glove'+hand,'Gauntlet '+hand,hands);
      glove.position.set(side*.1538,.057,-.27*.057);
      glove.quaternion.setFromAxisAngle(new T.Vector3(0,0,1),side*.356).premultiply(rest);
      const local=new T.Vector3(.016*side,-.021,.074).applyQuaternion(glove.quaternion).add(glove.position);
      return {local,shoulder:new T.Vector3(.378+side*.165,.773,.218),
        pole:new T.Vector3(.294*side,-1,.24),upper:piece('Upper','Shoulder '+hand),lower:piece('Lower','Sleeve '+hand)};
    });
    const wrist=new T.Vector3(),elbow=new T.Vector3(),axis=new T.Vector3(),dir=new T.Vector3();
    function sleeve(m,p,q){
      m.position.copy(p);dir.subVectors(q,p);
      m.scale.z=dir.length()/.238;
      m.quaternion.setFromUnitVectors(baseAxis,dir.normalize());
    }
    function update(s){
      const steeringAngle=-10.3*(s.steer||0);
      // At large lock the rim slides through the palms. Preserve a reachable
      // grip and the original wheel spin, including beyond one revolution.
      const over=Math.abs(steeringAngle)-.59;
      if(over<=0)hands.quaternion.copy(steering.quaternion);
      else hands.quaternion.setFromAxisAngle(column,Math.sign(steeringAngle)*(.59+.42*Math.tanh(over/.42)));
      for(const arm of arms){
        wrist.copy(arm.local).applyQuaternion(hands.quaternion).add(hands.position);
        axis.subVectors(wrist,arm.shoulder);
        const reach=axis.length();axis.normalize();
        const depth=Math.sqrt(Math.max(.00042,.24*.24-.25*reach*reach));
        elbow.copy(arm.pole).addScaledVector(axis,-axis.dot(arm.pole)).normalize()
          .multiplyScalar(depth).add(arm.shoulder).addScaledVector(axis,.5*reach);
        sleeve(arm.upper,arm.shoulder,elbow);sleeve(arm.lower,elbow,wrist);
      }
      helmet.rotation.set(.04+(s.brake||0)*.04,-.27*(s.steer||0)-.145*(s.angle||0),-.38*(s.roll||0));
    }
    return {helmet,update};
  }
  export function createCar(index = 0, paintHex){
    const T=THREE; if(!cache)cache=unpack();
    index=index?1:0;
    const root=new T.Group(),body=new T.Group(),chassis=new T.Group(),materials={};
    root.name=index?'Kai GT':'Akari R'; root.add(chassis); chassis.add(body);body.position.y=-.385;
    const {meshes,styles,wheels,water}=cache;
    function fill(where,geos,caliper){
      for(const key in geos){
        if(!materials[key]){
          const [hex,metalness,roughness,power]=styles[key],base=parseInt(hex,16);
          const options={color:base, roughness,metalness,vertexColors:true,side:T.DoubleSide,
            emissive:power?base:0,emissiveIntensity:power,envMapIntensity:1.03};
          if(key==='paint'||key==='pearl'){
            options.clearcoat=.91;options.clearcoatRoughness=.077;options.envMapIntensity=1.32;
            options.color=paintHex==null?base:paintHex;options.clearcoatNormalMap=water;
            materials[key]=new T.MeshPhysicalMaterial(options);
          }else{
            if(key==='glass'){
              options.envMapIntensity=2.04;options.normalMap=water;
              options.transparent=true;options.opacity=.828;options.depthWrite=true;
            }
            if(key==='Cabin satin'||key==='Nappa'||key==='Ultrasuede')options.envMapIntensity=.26;
            materials[key]=new T.MeshStandardMaterial(options);
          }
          materials[key].name=key;
        }
        const m=new T.Mesh(geos[key],materials[key]);m.name=key;m.castShadow=true;
        (key==='caliper'?caliper:where).add(m);
      }
    }
    const halo=lensBloom(index);
    fill(body,index?meshes.B:meshes.A);body.add(plate(index),dialMarks(index),halo);
    // Rigid pivots keep the packed buffers shared by the player and rivals.
    const dy=index*.038,dz=index*.149;
    function pivot(name,x,y,z,labels){
      const p=new T.Group();p.name=name;p.position.set(x,y+dy,z+dz);
      for(const label of labels){
        const m=body.getObjectByName(label);
        if(m){m.position.sub(p.position);p.add(m);}
      }
      body.add(p);return p;
    }
    const steering=pivot('Steering hub',.369,.706,-.191,['Wheel leather','Wheel insert','Wheel marker']);
    const column=new T.Vector3(0,.27,1).normalize();
    const occupant=pilotRig(body,steering,column,dy,dz);
    const tach=pivot('Engine rpm',.367,.731,-.361,['Tachometer']);
    const speedo=pivot('Road speed',.462,.731,-.361,['Speedometer']);
    const boost=pivot('Load',.272,.731,-.361,['Boost']);
    const axles=wheels[index].map(([x,y,z],i)=>{
      const steer=new T.Group(),spin=new T.Group();
      steer.position.set(x,y,z);steer.scale.x=i%2===0?-1:1;steer.add(spin);root.add(steer);
      fill(spin,meshes.W,steer);
      return {steer,spin,y};
    });
    const paint=materials[index?'pearl':'paint'];
    function update(dt,s,wet=.8){
      steering.quaternion.setFromAxisAngle(column,-10.3*(s.steer||0));
      occupant?.update(s);
      tach.rotation.z=-4.43*Math.min(1,Math.max(0,s.rpm||0)/9000);
      speedo.rotation.z=-4.43*Math.min(1,Math.abs(s.speed||0)*3.6/320);
      boost.rotation.z=-4.43*Math.min(1,Math.max(0,s.load||0));
      materials.glass.normalScale.setScalar(.84*wet);
      paint.clearcoatNormalScale.setScalar(.59*wet);
      chassis.position.y=.385+(s.heave||0);chassis.rotation.x=s.pitch||0;chassis.rotation.z=s.roll||0;
      for(let i=0;i<4;i++){
        const {steer,spin,y}=axles[i];
        steer.position.y=y+(s.wheels && s.wheels[i]||0);
        if(i<2)steer.rotation.y=-(s.steer||0);
        const v=(s.speed||0)+(i>1?(s.wheelspin||0)*9:0);
        spin.rotation.x=(spin.rotation.x-dt*v/.348)%(2*Math.PI);
      }
      const b=s.brake||0;
      const rev=Math.min(1,(s.rpm||((s.speed||0)*95+975))/8300);
      halo.material.uniforms.power.value=(.61+.38*wet)*(1.+b*1.4);
      if(materials.Ignition){
        materials.Ignition.emissiveIntensity=.69+rev*(1.33+(s.load||0)*4.7)+((s.shift||0)>.02?2.1:0);
        materials.Flux.emissiveIntensity=1.96+rev*1.28;
      }
      materials.chmsl.emissiveIntensity=.44+b*8;
      materials.red.emissiveIntensity=4.7+b*5.3;
      materials.lens.emissiveIntensity=.19+b*1.08;
    }
    update(0,{});
    function dispose(){
      halo.geometry.dispose();halo.material.dispose();
      Object.values(materials).forEach(m=>m.dispose());
      for(const label of ['Registration','Dial markings']){
        const p=body.getObjectByName(label);p.material.map.dispose();p.material.dispose();p.geometry.dispose();
      }
    }
    return {root,update,paint,dispose,helmet:occupant?.helmet};
  };
