/**
 * Wet season sun study: one texel-snapped shadow frustum shared by the whole scene.
 *
 * Invariants: shadow map size follows `params.quality` (1024/1536/2048) and the map
 * is rebuilt when it changes; autoUpdate stays off, `aim()` requests the update;
 * crowd/plant depth materials are cached in `leaves`.
 *
 * Contract: `createSunStudy(renderer, scene, sun, surface, optics, params)` ->
 *   { aim(camera, frame, force?), bind(camera, rain), configure }.
 */
import { THREE } from '../core/three.js';

export function createSunStudy(renderer,scene,sun,surface,optics,params){
 const T=THREE,R=59,shadow=sun.shadow;
 Object.assign(shadow.camera,{left:-R,right:R,bottom:-R,top:R,near:.8,far:335});
 shadow.camera.updateProjectionMatrix();shadow.mapSize.set(1536,1536);
 shadow.bias=-.00023;shadow.normalBias=.052;shadow.radius=2.3;
 sun.castShadow=true;scene.add(sun.target);
 renderer.shadowMap.enabled=true;renderer.shadowMap.type=T.PCFSoftShadowMap;
 renderer.shadowMap.autoUpdate=false;renderer.shadowMap.needsUpdate=false;
 const depth=new T.ShaderMaterial({side:T.DoubleSide, vertexShader:`
  attribute vec4 span,edge;
  void main(){
    vec2 norm=normalize(vec2(-edge.y,edge.x));
    vec2 q=span.xz+edge.xy*(position.x-.5)+norm*edge.z*(position.y-.5);
    gl_Position=projectionMatrix*viewMatrix*vec4(q.x,span.y+span.w*position.y,q.y,1.);
  }`,
  fragmentShader:`#include <packing>
  void main(){gl_FragColor=packDepthToRGBA(gl_FragCoord.z);}`});
 const leaves=new Map();
 function configure(o){
  if(!o.isMesh||!o.material)return;
  const g=o.geometry,mat=o.material;
  if(mat.isMeshStandardMaterial){
   o.receiveShadow=true;
   // The crowd has its own joint deformation and foot contact projector.
   o.castShadow=!mat.transparent&&!g.attributes.gait&&!g.attributes.posture&&(!g.attributes.motion||o.count<90);
   if(o.layers.mask===4||g.name==='props/Rim'||g.name==='props/Detail'||/LOD 2$/.test(g.name)||
      /^(caliper|rim|alloy|chrome|rubber|Brake disc|red|lens|chmsl|Ignition|Flux|WingView|RearView)$/.test(o.name))
    o.castShadow=false
  }else if(o.name==='Architecture'){
   o.castShadow=true;o.customDepthMaterial=depth
  }else if(g.attributes.locationScale&&mat.defines?.PLANT!=null){
   if(!leaves.has(mat)){
    const fs=mat.fragmentShader.replace(/vec3 c=lit[\s\S]*$/,'gl_FragColor=packDepthToRGBA(gl_FragCoord.z);\n}');
    leaves.set(mat,new T.ShaderMaterial({uniforms:mat.uniforms,side:T.DoubleSide,defines:{...mat.defines},vertexShader:mat.vertexShader,fragmentShader:'#include <packing>\n'+fs}))
   }
   o.castShadow=true;o.customDepthMaterial=leaves.get(mat)
  }
 }
 scene.traverse(configure);
 const dir=new T.Vector3(.28,.82,-.82).normalize(),up=new T.Vector3(0,1,0);
 const side=new T.Vector3().crossVectors(dir,up).normalize(),rise=new T.Vector3().crossVectors(side,dir).normalize();
 const target=new T.Vector3(),tmp=new T.Vector3(),sunView=new T.Vector3();
 const su=surface.uniforms,u=optics.sun;
 function aim(camera,frame,force=false){
  const perf=params.quality===3;
  const radius=perf?1024:params.quality===2?2048:1536;
  if(radius!==shadow.mapSize.x){
    shadow.map?.dispose();shadow.map=null;shadow.mapSize.set(radius,radius);force=true;
  }
  if(!force&&frame%(perf?3:params.quality===0?2:1)!==0)return;
  const step=2*R/radius;
  camera.getWorldDirection(tmp);target.copy(camera.position).addScaledVector(tmp,24);
  target.y=Math.max(2,target.y*.36);
  for(const axis of [side,rise,dir]){
   const d=target.dot(axis);
   target.addScaledVector(axis,Math.round(d/step)*step-d)
  }
  sun.target.position.copy(target);sun.position.copy(dir).multiplyScalar(171).add(target);
  renderer.shadowMap.needsUpdate=true
 }
 function bind(camera,rain){
  if(!shadow.map)return;
  su.sunDepth.value=shadow.map.texture;su.sunMatrix.value=shadow.matrix;su.casting.value=1.-.65*rain;
  u.depth.value=shadow.map.texture;
  u.transform.value.multiplyMatrices(shadow.matrix,camera.matrixWorld);
  u.params.value.set(sunView.copy(dir).transformDirection(camera.matrixWorldInverse).x,sunView.y,sunView.z,params.quality===3?0:rain+.12);
 }
 return {aim,bind,configure}
}
