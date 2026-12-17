/**
 * Kōsen elevated district: Senbon, Suiren, the three arcades and the Blender
 * tower plots, drawn from the shared `Eden` instanced kit plus one patched
 * MeshStandardMaterial.
 *
 * Invariants: reads `runtime.city.atlas`, appends roof gardens to
 * `runtime.city.gardens`, reads `runtime.city.sites` and publishes plantable
 * `runtime.city.bioSpots` for the biome pass. Build after world/city.js.
 *
 * Exports `createArcology(scene)` -> `{ group, update(dt, time, camera, wet) }`.
 */
import { THREE } from '../core/three.js';
import { Eden } from '../core/geometry.js';
import { runtime } from '../core/runtime.js';

/* SHUTO | Senbon, Suiren and the Kōsen gallery network.
   The same instanced kit is used in the chase, planar, rear and probe passes. */
'use strict';
const T=THREE, quarter=Math.PI*.5;
const vary=`
  varying vec3 vBuilding;
  varying vec3 vCoat;
  varying vec2 vBoard;
  varying float vDistrict;
`;
// Material codes are part of the Blender library. Display UVs carry an integer
// tile selector with 1/16 margins, which survive quantization to half precision.
const functions=`
  uniform sampler2D cityAtlas;
  uniform float buildingTime;
  uniform float rainGloss;
  float cityHash(vec2 p){
    vec3 a=fract(vec3(p.xyx)*vec3(.1031,.1030,.0973));
    a+=dot(a,a.yzx+33.33);
    return fract((a.x+a.y)*a.z);
  }
  vec3 printInk(vec4 tile,vec2 u){
    vec2 size=(tile.zw-4.)*(1./4096.);
    vec2 pos=(tile.xy+2.)*(1./4096.)+fract(u)*size;
    vec3 ink=textureGrad(cityAtlas,pos,dFdx(u)*size,dFdy(u)*size).rgb;
    return ink*ink;
  }
  vec3 displayTile(float id,vec2 p,float seed){
    vec4 tile;
    float power=2.04;
    float key=floor(seed*32.);
    if(id>=112.){
      // Match the signs on the fronts, ends and sides of each storefront.
      float bay=mod(id-112.,3.);
      float i=bay<1.?(seed<.5?9.:4.):bay<2.?(seed<.5?25.:16.):(seed<.5?3.:27.);
      tile=id<115.?vec4(i*128.,2048.,128.,768.):
        vec4(mod(i,8.)*512.,2816.+floor(i/8.)*128.,512.,128.);
    }else if(id<32.){
      tile=vec4(mod(id+key,32.)*128.,2048.,128.,768.);
    }else if(id<72.){
      float i=mod(id-40.+key,32.);
      tile=vec4(mod(i,8.)*512.,2816.+floor(i/8.)*128.,512.,128.);
    }else if(id<90.){
      float i=id>87.?4.:mod(id-80.+key,8.);
      if(id==83.&&i==0.)i=4.;
      tile=vec4(i*512.,3584.,512.,512.);
      power=1.68;
    }else if(id<96.){
      float i=id<91.?(seed<.5?1.:3.):id<92.?(seed<.5?0.:4.):7.;
      tile=vec4(mod(i,4.)*1024.,1024.+floor(i/4.)*512.,1024.,512.);
      power=.86;
      p=(p-.5)*.86+.5;
    }else{
      tile=id<100.?vec4(3328.,3328.,256.,256.):vec4((id-100.)*512.,3328.,512.,256.);
      power=.32;
    }
    vec3 a=printInk(tile,p);
    vec2 dist=min(p,1.-p);
    power*=.72+.28*smoothstep(.0,.09,min(dist.x,dist.y));
    // Fade the scanning phosphors before they approach Nyquist.
    if(id<90.){
      power*=1.+.083*sin(p.y*842.+buildingTime*2.)*(1.-smoothstep(.001,.004,fwidth(p.y)));
      if(id>=80.)a+=vec3(.022,.049,.074)*pow(max(0.,sin(p.y*3.14+seed*49.-buildingTime)),18.);
    }
    return a*power;
  }
`;
const surface=`
  float emit=vCoat.z;
  vec3 base=diffuseColor.rgb;
  vec3 nW=inverseTransformDirection(normal,viewMatrix);
  vec2 u=vec2(abs(nW.x)>abs(nW.z)?-vBuilding.z:vBuilding.x,-vBuilding.y);
  // Weather marks follow runoff direction. Roof surfaces wear more evenly.
  vec2 seam=fract(u*vec2(.39,.73));
  float nearMask=(1.-smoothstep(32.,84.,vViewPosition.z))*(1.-abs(nW.y));
  float seep=cityHash(floor(u*vec2(15.,.066)));
  float corrosion=nearMask*(.44*seep+.56*cityHash(floor(u*11.)));
  float ao=mix(.63,1.,smoothstep(.05,10.,vBuilding.y));
  base*=ao*(1.-corrosion*.21);
  float signal=1.;
  if(emit>6.){
    float phase=fract(vDistrict+buildingTime*.46);
    signal=.12+.9*(1.-smoothstep(.01,.16,abs(phase-.5)));
  }
  vec3 light=base*emit*signal;
  if(abs(emit-.657)<.001){
    vec2 p=vec2((fract(vBoard.x)-.0625)/.875,vBoard.y);
    light=displayTile(floor(vBoard.x),clamp(p,.001,.999),vDistrict);
    base=light*.13;
  }else if(abs(emit-.078)<.001 && abs(nW.y)<.65){
    // Repeat the hand-drawn 4 x 4 room atlas at a constant floor height,
    // independent of tower dimensions. Lit and vacant rooms vary per building.
    float style=floor(vDistrict*10.);
    vec4 tile=vec4(mod(style,8.)*512.,floor(style/8.)*512.,512.,512.);
    vec2 room=u/vec2(11.84,13.36)+vec2(vDistrict,.25);
    float on=cityHash(floor(room*4.)+style*138.);
    vec3 al=printInk(tile,room);
    float occupied=smoothstep(.13,.53,max(al.r,al.g));
    float hot=cityHash(floor(room*vec2(1.,4.))+style*57.);
    vec3 tint=mix(vec3(.53,.94,1.),vec3(1.,.68,.39),smoothstep(.29,.77,hot));
    light+=al*tint*occupied*(.14+.86*pow(on,2.4));
    base*=.46+al*1.47;
    base+=al*.068;
  }else if(emit<.01){
    // Recessed joints on painted and poured wall sections.
    vec2 edge=abs(seam-.5);
    float panel=smoothstep(.481,.497,max(edge.x,edge.y));
    base*=1.-panel*.38*nearMask;
    base*=mix(vec3(.78,.94,1.04),vec3(1.06,.93,.83),vDistrict);
    light+=base*vec3(.14,.31,.48)*exp(-.14*abs(vBuilding.y-5.));
  }else if(emit>1.4&&emit<3.4&&base.b>base.r){
    // Different fibre bundles mark adjacent high-rise districts.
    float band=step(.68,vDistrict);
    light=mix(light,light.brg*vec3(.83,.58,1.),band*.63);
  }
  diffuseColor.rgb=base;
  totalEmissiveRadiance+=light;
`;
function buildingMaterial(uniforms){
  const mat=new T.MeshStandardMaterial({name:'Condensation • steel and capacitive glass',
    vertexColors:true,side:T.FrontSide,envMapIntensity:.83});
  mat.onBeforeCompile=shader=>{
    Object.assign(shader.uniforms,uniforms);
    shader.vertexShader='attribute vec4 finish;\n'+vary+shader.vertexShader.replace(
      '#include <color_vertex>',`#include <color_vertex>
      vCoat=finish.xyz;
      vBoard=uv;
      vBuilding=(instanceMatrix*vec4(position,1.)).xyz;
      vDistrict=fract(dot(instanceMatrix[3].xz,vec2(.09183,.17273)));
    `);
    shader.fragmentShader=vary+functions+shader.fragmentShader
      .replace('#include <roughnessmap_fragment>',`float roughnessFactor=clamp(vCoat.y*(1.-.25*rainGloss),.074,.96);`)
      .replace('#include <metalnessmap_fragment>',`float metalnessFactor=vCoat.x;`)
      .replace('#include <emissivemap_fragment>',surface)
      .replace('#include <fog_fragment>',`
        #if defined(USE_FOG) && defined(FOG_EXP2)
          float f=vFogDepth*fogDensity*(1.-.242*smoothstep(13.,70.,vBuilding.y));
          gl_FragColor.rgb=mix(fogColor,gl_FragColor.rgb,exp(-f*f));
        #else
          #include <fog_fragment>
        #endif
      `);
  };
  mat.customProgramCacheKey=()=> 'shuto/skyline/5';
  return mat;
}
export function createArcology(scene){
  const uniforms={
    cityAtlas:{value:runtime.city.atlas},
    buildingTime:{value:0},
    rainGloss:{value:0},
  };
  const mat=buildingMaterial(uniforms);
  const gardens=runtime.city.gardens, spots=(runtime.city.bioSpots||=[]);
  const group=new T.Group();
  group.name='Kōsen elevated district';scene.add(group);
  const batches=new Map();
  const modelMatrix=new T.Matrix4(),scale=new T.Vector3();
  function place(name,x,y,z,yaw,w,h,d,max,min=0){
    if(!batches.has(name))batches.set(name,[]);
    const list=batches.get(name);
    modelMatrix.makeRotationY(yaw).scale(scale.set(w,h,d)).setPosition(x,y,z);
    list.push({x,z,matrix:modelMatrix.clone(),min:min*min,max:max*max});
  }
  function landmark(name,x,z,yaw){
    place(name,x,0,z,yaw,1,1,1,174);
    place(name+'Far',x,0,z,yaw,1,1,1,448,174);
  }
  // Leave the low aerial route open above the canal walk.
  landmark('Senbon',-81,-64,quarter);
  landmark('Suiren',80,50,-quarter);
  // Condensate feeds four gardens on each circular catwalk.
  for(let level=0;level<3;level++){
    const y=[37.09,69.09,97.09][level];
    const r=[19.05,17.66,16.03][level];
    for(let k=0;k<4;k++){
      const yaw=(k+.5)*quarter;
      const x=80+r*Math.sin(yaw),z=50+r*Math.cos(yaw);
      gardens.push({x,y,z,yaw,w:7,depth:1.37});
      if(level<2)spots.push({kind:(k+level)%3?'pine':'maple',x,y,z,yaw,s:.79-.12*level});
    }
  }
  for(let k=0;k<4;k++){
    const yaw=k*quarter,ax=Math.sin(yaw),az=Math.cos(yaw);
    for(const side of [-1,1]){
      const t=side*10.13;
      gardens.push({x:-81+19.11*ax+t*az,z:-64+19.11*az-t*ax,y:3.74,yaw,w:6.2,depth:1.53});
    }
  }
  for(const [x,z] of [[-18,66],[-18,-28],[18,28]]){
    const yaw=-Math.sign(x)*quarter;
    place('Arcade',x,.005,z,yaw,1,1,1,252);
    for(const s of [-1,1]){
      spots.push({kind:'vine',x:x+2.53*Math.sign(x),y:5.39,z:z+s*7.66,yaw:-yaw,s:.57});
    }
  }
  const sites=runtime.city.sites;
  for(const a of sites){
    let {x,z,h,w,d,key}=a;
    if(a.substation){
      place('Substation',x,0,z,a.s<0?0:Math.PI,w/16,1,1,147);
      continue;
    }
    if(a.spire){
      const i=Math.floor(key*4);
      // The rail corridor limits the depth of the northern high-rises.
      const yaw=(key*8%1<.5?0:2)*quarter;
      if(x===-60&&z===-197.4)h=111.4;
      const near=168;
      place('Arc'+i,x,0,z,yaw,w/30,h/100,d/30,near);
      place('Arc'+i+'Far',x,0,z,yaw,w/30,h/100,d/30,473,near);
      if(i===3){
        const sign=Math.cos(yaw);
        for(let j=0;j<5;j++){
          let gx=x+sign*(j%2-.5)*6.3*w/30;
          for(const side of [-1,1]){
            gardens.push({x:gx,y:(20.42+19.6*j)*h/100,z:z+side*12.42*d/30,
              yaw:side<0?Math.PI:0,w:15.4*w/30,depth:1.37*d/30});
          }
        }
      }
      continue;
    }
    const reachZ=Math.min(d/16,(Math.abs(z+180)-6.08)/8.82);
    place('Housing',x,0,z,0,w/16,h/30,reachZ,149);
    const terminal=Math.abs(z+145)<6&&Math.abs(x)<31;
    if(x<0&&terminal){
      place('Hub',x,h,z,0,w/16,1,d/16,336);
    }else if(key>=.44 || key<.165){
      // Keep the projecting herb beds clear of the rooftop plant.
      const shift=key<.165?.74:0;
      place('Services',x-shift*Math.sin(a.k*quarter),h-30,z-shift*Math.cos(a.k*quarter),
        key<.5?0:Math.PI,Math.min(1.,w/16),1,Math.min(1.,d/16),97);
    }
    if(h>24.1&&a.arch<.49&&key>.16){
      const k=a.k,yaw=k*quarter,width=k%2?d:w,reach=(k%2?w:d)*.5;
      if(width>10){
        const t=width*.205;
        const fx=x+Math.sin(yaw)*reach+t*Math.cos(yaw);
        const fz=z+Math.cos(yaw)*reach-t*Math.sin(yaw);
        place('Relay',fx,h-12.29,fz,yaw,.93,.96,.91,166);
      }
    }
  }
  place('Span',0,41,-145,0,1,1,1,380);
  // Pick paired, occupied corners to support each end of the secondary galleries.
  const piers=new Map();
  for(const a of sites){
    if(a.spire||a.substation||a.edges.length!==2||a.h<22)continue;
    const cx=120*Math.round(a.x/120),cz=120*Math.round(a.z/120);
    const dx=Math.sign(a.x-cx),dz=Math.sign(a.z-cz);
    for(const axis of [0,1]){
      const side=axis?dx:dz;
      const k=[cx,cz,axis,side].join('/');
      if(!piers.has(k))piers.set(k,[]);
      piers.get(k).push(a);
    }
  }
  for(const [key,pair] of piers){
    if(pair.length!==2)continue;
    const [x,z,axis,side]=key.split('/').map(Number);
    if(Math.hypot(x,z)<134||Math.abs(x)>560||Math.abs(z)>560)continue;
    const roll=Math.abs(Math.sin(x*2.135+z*8.71+side+axis*2.93)*38137)%1;
    if(roll>.19)continue;
    const h=Math.min(pair[0].h,pair[1].h);
    const level=Math.min(h-4.9,18+roll*91);
    place('Span',x+(axis?side*23:0),level,z+(axis?0:side*23),axis*quarter,.96,.86,.86,293);
  }
  const draws=[];
  for(const [name,list] of batches){
    const inst=new T.InstancedMesh(Eden.geo('arcology',name),mat,list.length);
    inst.name='Kōsen / '+name;
    inst.count=0;
    inst.matrixAutoUpdate=false;
    inst.instanceMatrix.setUsage(T.DynamicDrawUsage);
    draws.push({list,inst});
    group.add(inst);
  }
  let lastX=1e6,lastZ=1e6;
  return {group,update(dt,time,camera,wet){
    uniforms.buildingTime.value=time;
    uniforms.rainGloss.value=wet;
    const {x,z}=camera.position;
    if((x-lastX)**2+(z-lastZ)**2<9)return;
    lastX=x;lastZ=z;
    for(const {list,inst} of draws){
      let n=0;
      for(const b of list){
        const r2=(x-b.x)*(x-b.x)+(z-b.z)*(z-b.z);
        if(r2>=b.min&&r2<b.max)inst.setMatrixAt(n++,b.matrix);
      }
      inst.count=n;
      inst.visible=n>0;
      if(n>0){
        inst.computeBoundingSphere();
        inst.instanceMatrix.needsUpdate=true;
      }
    }
  }};
};
