/**
 * Shuto / street life: instanced fleet presentation, race rivals and opt-in
 * ambient fallback.
 *
 * Responsibility: own the shared 15 x 112 fleet InstancedMesh pool, fleet
 * material/atlas, contact shadows and lens flares; render either authoritative
 * live fleet actors through `actor-traffic` (PBI 312, the live source) or an
 * explicit standalone ambient lane fallback; host the race-owned rival meshes.
 * Invariants: 15 draw batches of 112 cars; no ambient lane simulation runs
 * while authoritative actors are attached; LOD/culling stay on the instanced
 * pool; rivals are separate and excluded from fleet counts.
 * Exports: createLife(scene, options?) -> { traffic, rivals, update, root,
 * clearGrid, setFleetActors, syncActorView, stats, adapter }.
 */

import { THREE } from '../core/three.js';
import { loadFleet } from './fleet.js';
import { createActorTrafficAdapter } from './actor-traffic.js';

/* Shuto / traffic. GPU-instanced Blender fleet, lane fallback and optics. */
const T=THREE, PI=Math.PI, TAU=2*PI, sin=Math.sin, cos=Math.cos, abs=Math.abs, min=Math.min, max=Math.max;
const clamp=(v,lo=0,hi=1)=>min(hi,max(lo,v));
function rng(seed) { return ()=>{seed=(Math.imul(1664525,seed)+1013904223)>>>0; return seed/4294967296;}; }
function makeAtlas(){
  const cn=document.createElement('canvas');cn.width=512;cn.height=2048;
  const ctx=cn.getContext('2d');
  ctx.textAlign='center';ctx.textBaseline='middle';
  // Canvas rows are flipped when uploaded
  for(let j=0;j<16;j++){
    let style=j<12?0:j<15?1:2;
    ctx.save();ctx.translate(0,(15-j)*128);
    ctx.fillStyle=['#e9f2e9','#095336','#fffad2'][style];ctx.fillRect(0,0,512,128);
    ctx.fillStyle=['#175139','#edffef','#123756'][style];
    if(style===2){
      ctx.font='900 95px "Yu Gothic", "MS Gothic", sans-serif';ctx.fillText('みやこ TAXI',256,65,495);
    }else{
      ctx.font='700 40px "Yu Gothic", "MS Gothic", sans-serif';ctx.fillText(['品川  500','練馬  318','足立  330','横浜  303'][j%4],256,26);
      ctx.font='900 93px Arial';ctx.fillText((86+13*j)%90+10+' - '+((23+23*j)%87+10),278,90,370);
      ctx.font='900 55px "Yu Gothic", "MS Gothic", sans-serif';ctx.fillText(style?'あ':'なはるひ'[j%4],47,81);
    }
    ctx.restore();
  }
  const ct=new T.CanvasTexture(cn);ct.colorSpace=T.SRGBColorSpace;
  return ct;
}
function autoMaterial(atlas,probe){
  const mat=new T.MeshStandardMaterial({vertexColors:true,envMapIntensity:.98});
  mat.onBeforeCompile=shader=>{
    shader.uniforms.identifiers={value:atlas};
    shader.uniforms.districtProbe=probe;
    shader.vertexShader=`
      attribute vec4 finish;
      attribute vec3 joint;
      attribute vec2 motion;
      varying vec4 coat;
      varying vec2 idUV;
      varying vec3 shellPos;\n`+shader.vertexShader
      .replace('#include <color_vertex>',`
        coat=finish; idUV=uv;shellPos=position;
        float number=fract(instanceColor.r*17.+instanceColor.b*7.);
        if(finish.w==2.)idUV.y=(floor(number*12.)+.036+uv.y*.928)*.0625;
        if(finish.w==3.)idUV.y=(12.+floor(number*3.)+.036+uv.y*.928)*.0625;
        if(finish.w==4.)idUV.y=(15.+.036+uv.y*.928)*.0625;
        vColor=color;
        if(finish.w==1.0) vColor*=instanceColor;
        if(finish.z>2.0 && color.r>color.b*3.)coat.z*=1.0+motion.y*2.85;`)
      .replace('#include <beginnormal_vertex>',`
        vec3 objectNormal=normal;
        float cw=cos(motion.x),sw=sin(motion.x);
        mat2 spinWheel=mat2(cw,-sw,sw,cw);
        if(joint.z>0.0)objectNormal.yz=spinWheel*objectNormal.yz;`)
      .replace('#include <begin_vertex>',`
        vec3 transformed=position;
        if(joint.z>0.0)transformed.yz=spinWheel*(position.yz-joint.yx)+joint.yx;`);
    shader.fragmentShader=`
      uniform sampler2D identifiers;
      varying vec4 coat;
      varying vec2 idUV;
      varying vec3 shellPos;
      uniform samplerCube districtProbe;\n`+shader.fragmentShader
      .replace('#include <color_fragment>',`
        diffuseColor.rgb*=vColor;
        if(coat.w>1.5) diffuseColor.rgb*=texture2D(identifiers,idUV).rgb;
        totalEmissiveRadiance=diffuseColor.rgb*coat.z;`)
      .replace('#include <opaque_fragment>',`
        float ao=.24+.76*smoothstep(.073,.91,shellPos.y);
        if(coat.z<.01) outgoingLight*=ao;
        #ifdef USE_ENVMAP
        if(coat.x<.225 && coat.z<.01) {
          vec3 eye=normalize(vViewPosition);
          vec3 direction=inverseTransformDirection(reflect(-eye,normal),viewMatrix);
          direction.y+=.045;
          vec3 urban=textureCubeLodEXT(districtProbe,direction,clamp(5.5*coat.x-.39,.22,1.4)).rgb;
          float horizon=smoothstep(-.48,-.01,direction.y);
          float grazing=pow(max(1.-max(dot(normal,eye),0.),0.),4.0);
          float film=coat.x<.099?.27:.142;
          outgoingLight+=ao*mix(vec3(.011,.019,.035),urban,horizon)*(film+.65*grazing);
        }
        #endif
        #include <opaque_fragment>`)
      .replace('#include <roughnessmap_fragment>','float roughnessFactor=coat.x;')
      .replace('#include <metalnessmap_fragment>','float metalnessFactor=coat.y;');
  };
  return mat;
}
const mtx=new T.Matrix4(), paintColor=new T.Color();
function batch(parent,geometry,material,count){
  const mesh=new T.InstancedMesh(geometry,material,count);
  mesh.frustumCulled=false;mesh.count=0;mesh.instanceMatrix.setUsage(T.DynamicDrawUsage);
  mesh.setColorAt(0,paintColor);mesh.instanceColor.setUsage(T.DynamicDrawUsage);
  const motion=new T.InstancedBufferAttribute(new Float32Array(count*2),2).setUsage(T.DynamicDrawUsage);
  geometry.setAttribute('motion',motion);
  parent.add(mesh);
  return {
    mesh,
    reset(){mesh.count=0;},
    add(x,y,z,yaw,size,color,phase,amp){
      let j=mesh.count;
      if(j>=count)return;
      mtx.makeRotationY(-yaw);
      if(size!==1){const a=mtx.elements;a[0]*=size;a[2]*=size;a[5]*=size;a[8]*=size;a[10]*=size;}
      mtx.setPosition(x,y,z);
      mesh.setMatrixAt(j,mtx);
      mesh.setColorAt(j,paintColor.set(color));
      motion.setXY(j,phase,amp);
      mesh.count++;
    },
    flush(){
      mesh.visible=mesh.count>0;
      if(mesh.count){
        mesh.instanceMatrix.needsUpdate=true;mesh.instanceColor.needsUpdate=true;motion.needsUpdate=true;
      }
    }
  };
}
// Tightly localized contact darkening and lens scatter. Facing and distance are
// computed per camera, including the reflected camera below the street.
function optics(scene,designs){
  const shadow=new T.InstancedMesh(new T.PlaneGeometry().rotateX(-PI/2),new T.ShaderMaterial({
    transparent:true,depthWrite:false,
    vertexShader:`
      varying vec2 xy;varying float fade;
      void main(){
        xy=uv*2.-1.;
        vec4 p=modelViewMatrix*instanceMatrix*vec4(position,1.);
        fade=exp(-dot(p.xyz,p.xyz)*.000048);
        gl_Position=projectionMatrix*p;
      }`,
    fragmentShader:`
      varying vec2 xy; varying float fade;
      void main(){
        vec2 q=xy*xy;
        float s=1.-smoothstep(.006,.61,dot(q,q));
        gl_FragColor=vec4(.002,.002,.005,fade*s*.87);
      }`
  }),768);
  const flare=new T.InstancedMesh(new T.PlaneGeometry(),new T.ShaderMaterial({
    transparent:true,depthWrite:false,blending:T.AdditiveBlending,
    vertexShader:`
      varying vec2 xy; varying vec3 tint;
      void main(){
        xy=uv*2.-1.;
        vec4 p=modelViewMatrix*instanceMatrix[3];
        float f=dot(normalize(cameraPosition-instanceMatrix[3].xyz),instanceMatrix[2].xyz);
        tint=instanceColor*exp(-dot(p.xyz,p.xyz)*.000064)*smoothstep(.16,.97,f);
        float size=(instanceColor.b>instanceColor.r?1.62:1.09)+min(1.6,.007*length(p.xyz));
        p.xy+=position.xy*size;
        gl_Position=projectionMatrix*p;
      }`,
    fragmentShader:`
      varying vec2 xy; varying vec3 tint;
      void main(){
        float r=length(xy);
        float flare=pow(max(0.,1.-r),4.)*.45+.09*exp(-abs(xy.y)*61.-abs(xy.x)*4.);
        gl_FragColor=vec4(tint*flare,1.);
      }`
  }),512);
  for(let m of [shadow,flare]){
    m.count=0;m.frustumCulled=false;m.instanceMatrix.setUsage(T.DynamicDrawUsage);scene.add(m);
  }
  flare.setColorAt(0,paintColor);
  const blue=new T.Color(1.3,1.65,2.5),crimson=new T.Color(1.23,.05,.018),redBrake=new T.Color(2.06,.071,.028);
  function contact(x,y,z,yaw,w,l){
    if(shadow.count>=768)return;
    mtx.makeRotationY(-yaw);
    const m=mtx.elements;m[0]*=w;m[2]*=w;m[8]*=l;m[10]*=l;
    mtx.setPosition(x,y,z);
    shadow.setMatrixAt(shadow.count++,mtx);
  }
  function auto(x,z,yaw,i,braking,withFlare=true){
    const [W,L,B]=designs[i],dx=sin(yaw),dz=cos(yaw);
    contact(x,.012,z,yaw,W*1.85,L*1.59);
    if(!withFlare||flare.count>=512)return;
    for(const s of [-1,1]){
      const f=s*(L*.5+.13);
      for(const j of [-1,1]){
        const lateral=j*W*.311;
        mtx.makeRotationY(-yaw+(s===1?PI:0));
        mtx.setPosition(x+dx*f+dz*lateral,s===1?B-(i>=4?.366:i===1?.217:.276):i===1?.635:B-.135,z-dz*f+dx*lateral);
        flare.setMatrixAt(flare.count,mtx);
        flare.setColorAt(flare.count++,s===1?blue:braking>.4?redBrake:crimson);
      }
    }
  }
  return {reset(){shadow.count=flare.count=0;},auto,contact,flush(){
    shadow.instanceMatrix.needsUpdate=true;flare.instanceMatrix.needsUpdate=true;flare.instanceColor.needsUpdate=true;
  }};
}
const paints=[
 [0x121520,0x101318,0x122822,0x212738,0xf3efe5,0x125d4d],
 [0xf2ebd9,0xd4d8dd,0x252934,0x69958e,0xa8a2a7,0x262833,0xae4638],
 [0xe1e2e3,0x13161f,0xc3b8ab,0x40424b,0x26344d,0x8a8e9a,0xefefef,0x1a1d22],
 [0xe6e3db,0x6a8685,0x78798a,0xd63835,0x2677bf,0xe4b143,0x4a4b4d],
 [0xbb2638,0xbabaaf,0x2b5f94,0xd48124]
];
const radius=7.5, overrun=24, length=1200+2*overrun, half=length+PI*radius, circuit=2*half;
function position(c,lane){
  const back=c.s>=half, dir=back?-1:1, d=back?c.s-half:c.s, t=max(0,(d-length)/radius);
  let x=lane.axis-radius*dir*cos(t), z=dir*(length*.5-min(length,d)-radius*sin(t));
  c.x=lane.east?-z:x;c.z=lane.east?x:z;
  c.yaw=t+(back?PI:0)+(lane.east?PI*.5:0);
}
function laneAt(j,east,rand,designs){
  const axis=j*120,n=44-abs(j)*3;
  const lane={axis,east,cars:[]};
  // Phase chosen for an open fast lane and moving cabs at the central boulevard.
  const first=!east&&j===0?11:rand()*circuit/n;
  for(let k=0;k<n;k++){
    const kind=Math.floor(rand()*4.16);
    const model=!east&&!j&&k===10?0:kind,paint=paints[model];
    let s=(circuit+first+(k+rand()*.38-.19)*circuit/n)%circuit;
    if(!east&&!j){
      if(k===10)s=length*.5-48;
      if(k===33)s=half+length*.5+33;
    }
    const [width,len]=designs[model];
    const c={model,paint:paint[Math.floor(rand()*paint.length)],s,speed:8+rand()*3,goal:9.6+rand()*4,
      width,length:len,collisionRadius:width*.49,contact:0,yield:0,brake:0,phase:rand()*TAU,hold:false};
    // E/W starts on red. Place every vehicle on a valid approach, never
    // intersecting a live crossing, and fit initial speed to braking room.
    if(east&&s%half<length){
      const p=(s%half+120-overrun)%120;
      c.s+=clamp(p,12,101.79)-p;
      c.speed=min(c.speed,Math.sqrt(6.5*max(0,101.8-p)));
      if(c.speed<.15)c.brake=1;
    }
    position(c,lane);lane.cars.push(c);
  }
  return lane;
}
function advance(lane,dt,time,wet,player,designs){
  const phase=(time+(lane.east?12:0))%24;
  const cars=lane.cars,n=cars.length;
  for(let i=0;i<n;i++){
    const c=cars[i], lead=cars[(i+1)%n];
    const spacing=(lead.s-c.s+circuit)%circuit-(lead.length+c.length)*.5-1.96;
    const s=c.s%half, current=c.speed;
    let target=c.goal*(1-.091*wet);
    if(s>length-12)target=min(target,5.8);
    target=min(target,Math.sqrt(max(0,lead.speed*lead.speed+6.7*spacing)),max(0,spacing*1.24));
    // Treat a nearby driven car as a temporary leader in this lane. Project
    // its oriented body onto our axes so a sideways drift gets more room.
    if(player&&abs(player.x-c.x)<42&&abs(player.z-c.z)<42){
      const dx=player.x-c.x,dz=player.z-c.z,fx=sin(c.yaw),fz=-cos(c.yaw);
      const ahead=dx*fx+dz*fz,across=dz*fx-dx*fz;
      const yaw=(player.yaw||0)-c.yaw;
      const lat=abs(sin(yaw)),lon=abs(cos(yaw));
      if(ahead>0&&abs(across)<c.width*.5+.99*lon+2.2*lat+.13){
        const gap=max(0,ahead-c.length*.5-2.27*lon-lat-2.1);
        const pace=max(0,(player.vx||0)*fx+(player.vz||0)*fz);
        target=min(target,Math.sqrt(pace*pace+7.8*gap),pace+1.3*gap);
      }
    }
    // Stop before crosswalk, accounting for reaction distance at onset of amber.
    const stopLine=120-18.2-(s+120-overrun)%120;
    const red=phase>=10||phase>8.32&&stopLine/max(current,.5)>(10-phase);
    const stop=red&&s<length&&stopLine>=-.001&&
      (current<.9||stopLine+.51>current*current/13.8);
    if(stop)target=min(target,Math.sqrt(7*max(0,stopLine)),max(0,stopLine*2.5));
    if(c.contact>0){c.contact=max(0,c.contact-dt);target=0;}
    if(c.yield>0){c.yield=max(0,c.yield-dt);target=0;}
    c.speed=max(0,current+clamp(target-current,-dt*(c.contact>0?17:6.45),dt*3.06));
    const dist=max(0,min(spacing+.08,stop?stopLine:100,dt*c.speed));
    if(dist<dt*c.speed-.00005&&dt>0)c.speed=dist/dt;
    c.s=(c.s+dist)%circuit;
    c.phase=(c.phase+dist/designs[c.model][5])%TAU;
    const lit=c.speed<.42||target<current-.42;
    c.brake=clamp(c.brake+(lit?9:-6)*dt);
    position(c,lane);
  }
}
export function createLife(scene, options = {}){
  const traffic=[],rivals=[],rivalParts=[],world=new T.Group();
  world.name='Shuto / street life';scene.add(world);
  const probe={value:null};
  const {designs,geometry}=loadFleet();
  const cars=autoMaterial(makeAtlas(),probe),fx=optics(world,designs);
  const pool=Array.from({length:15},(_,i)=>batch(world,geometry(i%5,Math.floor(i/5)),cars,112));
  const liveries=[0x16bee7,0xff3155,0xe7eb4b];
  for(let i=0;i<3;i++){
    const r=new T.Group();r.name=['Sora RS','Tsubame GT','Seki-9'][i];
    const b=batch(r,geometry(4,1),cars,1);
    b.add(0,0,0,0,1,liveries[i],0,0);b.flush();
    rivalParts.push({b,x:0,z:0,phase:0});
    r.visible=false;world.add(r);rivals.push(r);
  }
  const requested = options?.mode;
  const explicitFleet = options?.fleetActors && typeof options.fleetActors.list === 'function'
    ? options.fleetActors
    : null;
  let fleetSource = explicitFleet;
  let sourceMode;
  if (requested === 'ambient-fallback' || (requested === undefined && options?.fallback === true)) {
    sourceMode = 'ambient-fallback';
  } else if (requested === 'actors' || requested === 'none') {
    sourceMode = requested;
  } else {
    sourceMode = explicitFleet ? 'actors' : 'ambient-fallback';
  }
  const adapter = createActorTrafficAdapter({ pool, fx, designs, traffic });
  if (explicitFleet && sourceMode === 'actors') adapter.setFleetActors(explicitFleet);

  let ambientLanes = null;
  let ambientSteps = 0;
  let ambientWasRacing = false;
  let rivalVisible = 0;
  const forward = new T.Vector3();

  function ensureAmbient() {
    if (ambientLanes !== null) return ambientLanes;
    const rand = rng(783916);
    ambientLanes = [];
    for (let j = -5; j <= 5; j += 1) for (const east of [false, true]) ambientLanes.push(laneAt(j, east, rand, designs));
    return ambientLanes;
  }

  function ambientUpdate(dt, time, camera, wet, racing, player) {
    const cx = camera.position.x, cz = camera.position.z;
    forward.set(0, 0, -1);
    if (camera.quaternion) forward.applyQuaternion(camera.quaternion);
    const diagonal = camera.quaternion ? Math.atan(Math.tan(camera.fov * PI / 360) * Math.hypot(1, camera.aspect)) : PI;
    const limit = cos(min(PI, diagonal + Math.asin(min(1, abs(forward.y))) + .14));
    forward.y = 0; forward.normalize();
    const begin = racing && !ambientWasRacing;
    const h = clamp(dt, 0, .12);
    for (const p of pool) p.reset();
    traffic.length = 0;
    for (const lane of ensureAmbient()) {
      advance(lane, h, time, wet, player, designs);
      if (abs((lane.east ? cz : cx) - lane.axis) > 241 && !begin) continue;
      for (const c of lane.cars) {
        const d2 = (c.x - cx) ** 2 + (c.z - cz) ** 2;
        if (begin && ((abs(c.x) < 12 && abs(c.z - 72) < 98) ||
            (abs(c.z + 360) < 12 && abs(c.x + 424) < 98) ||
            (abs(c.x - 360) < 12 && abs(c.z + 424) < 98))) c.hold = true;
        if (c.hold && d2 > 189 * 189) c.hold = false;
        if (d2 > 221 * 221 || c.hold) continue;
        c.d2 = d2; traffic.push(c);
        if (d2 > 46 * 46 && (c.x - cx) * forward.x + (c.z - cz) * forward.z < limit * Math.sqrt(d2) - 5) continue;
        const b = pool[c.model + (d2 < 31 * 31 ? 10 : d2 < 83 * 83 ? 5 : 0)];
        b.add(c.x, 0, c.z, c.yaw, 1, c.paint, c.phase, c.brake);
        if (d2 < 163 * 163) fx.auto(c.x, c.z, c.yaw, c.model, c.brake);
      }
    }
    ambientWasRacing = racing;
    traffic.sort((a, b) => a.d2 - b.d2);
    for (const p of pool) p.flush();
    ambientSteps += 1;
  }

  function updateRivals(camera) {
    const cx = camera.position.x, cz = camera.position.z;
    rivalVisible = 0;
    for (let i = 0; i < 3; i++) {
      const r = rivals[i], u = rivalParts[i];
      if (!r.visible) continue;
      rivalVisible += 1;
      const x = r.position.x, z = r.position.z, yaw = -r.rotation.y, model = 4;
      const d = Math.hypot(x - u.x, z - u.z);
      u.phase = (u.phase + d / designs[model][5]) % TAU;
      u.x = x; u.z = z;
      const brake = r.userData.brake || 0;
      u.b.reset(); u.b.add(0, 0, 0, 0, 1, liveries[i], u.phase, brake); u.b.flush();
      if ((x - cx) ** 2 + (z - cz) ** 2 < 174 * 174) fx.auto(x, z, yaw, model, brake);
    }
  }

  function stats() {
    const adapterStats = adapter.stats();
    let fallbackCars = 0;
    if (ambientLanes) for (const lane of ambientLanes) fallbackCars += lane.cars.length;
    return {
      version: '312-traffic-adapter-v1',
      source: sourceMode,
      adapter: adapterStats,
      rivals: { total: rivals.length, visible: rivalVisible },
      fallback: {
        active: sourceMode === 'ambient-fallback',
        steps: ambientSteps,
        lanes: ambientLanes ? ambientLanes.length : 0,
        cars: fallbackCars,
      },
    };
  }

  function update(dt, time, camera, wet = 0, racing = false, player = null, presentation = null) {
    const env = scene.userData.fleetEnv;
    probe.value = env?.isCubeTexture ? env : scene.environment?.isCubeTexture ? scene.environment : null;
    fx.reset();
    if (sourceMode === 'actors') {
      adapter.update(dt, camera, presentation, racing);
    } else if (sourceMode === 'ambient-fallback') {
      ambientUpdate(dt, time, camera, wet, racing, player);
    } else {
      for (const p of pool) p.reset();
      traffic.length = 0;
      for (const p of pool) p.flush();
    }
    updateRivals(camera);
    fx.flush();
    return stats();
  }

  function syncActorView(camera) {
    if (sourceMode !== 'actors') return;
    adapter.syncView(camera);
  }

  function setFleetActors(source) {
    if (!adapter.setFleetActors(source) || !source) return false;
    fleetSource = source;
    sourceMode = 'actors';
    ambientLanes = null;
    ambientWasRacing = false;
    return true;
  }

  function clearGrid() {
    ambientWasRacing = false;
    adapter.clearGrid();
  }

  return {
    traffic,
    rivals,
    update,
    root: world,
    clearGrid,
    setFleetActors,
    syncActorView,
    stats,
    get adapter() { return adapter; },
    get source() { return sourceMode; },
  };
}
