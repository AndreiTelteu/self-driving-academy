
/**
 * Photo studio: free-flying still camera with depth-of-field controls.
 *
 * Responsibility: own camera pose, fov and aperture while studio mode is active,
 *   then capture the framebuffer into a PNG download.
 * Invariants: the renderer and the simulation use distinct clocks; tick(dt) only
 *   moves the camera (never the world); the entry pose and fov are restored when
 *   the studio is disabled.
 * Contract: createPhotoStudio(camera,optics,keys,exit) -> {enable, action, down,
 *   move, tick, after, release, active, exposure}.
 */
import { THREE } from '../core/three.js';

export function createPhotoStudio(camera,optics,keys,exit){
 const T=THREE,el=document.getElementById('studio'),readout=document.getElementById('readout');
 const reticle=document.getElementById('reticle');
 function focalPoint(x,y){
  x=limit(x,0,1);y=limit(y,0,1);
  optics.focusUV.value.set(x,1-y);
  reticle.style.left=x*100+'%';reticle.style.top=y*100+'%';
 }
 const direction=new T.Vector3(),right=new T.Vector3(),velocity=new T.Vector3(),desired=new T.Vector3();
 const home=new T.Vector3(),orientation=new T.Euler(0,0,0,'YXZ');
 const limit=(x,a,b)=>Math.max(a,Math.min(b,x));
 const apertures=[0,2.2,5,10],modes=['OFF','ƒ / 8','ƒ / 4','ƒ / 2'];
 let active=false,shot=false,ev=0,hidden=false,f=0,pt=null;
 let pitch=0,yaw=0,fov=50,entryFov=50;
 function updatePanel(){
  el.hidden=!active||hidden;
  readout.textContent=Math.round(12/Math.tan(fov*Math.PI/360))+' MM　/　'+modes[f]+'　/　EV '+(ev>0?'+':'')+ev.toFixed(2);
  optics.focus.value=active?apertures[f]:0;
 }
 function restore(){
   const e=orientation;
   pitch=e.x;yaw=e.y;fov=entryFov;camera.position.copy(home);velocity.set(0,0,0);ev=0;f=0;focalPoint(.5,.5);updatePanel()
 }
 function enable(on){
  keys.clear();active=on;pt=null;shot=false;hidden=false;
  if(on){
   home.copy(camera.position);entryFov=camera.fov;orientation.setFromQuaternion(camera.quaternion,'YXZ');restore();
  }else{restore();camera.rotation.copy(orientation);camera.fov=entryFov;camera.updateProjectionMatrix()}
  updatePanel()
 }
 function action(k){
  if(k==='KeyI'||k==='Escape'){exit();return}
  if(k==='KeyH')hidden=!hidden;
  if(k==='KeyB')f=(f+1)%apertures.length;
  if(k==='KeyU')shot=true;
  if(k==='KeyR')restore();
  if(k==='Equal'||k==='NumpadAdd')ev=limit(ev+.25,-2,2);
  if(k==='Minus'||k==='NumpadSubtract')ev=limit(ev-.25,-2,2);
  updatePanel();
 }
 function down(e){
  if(e.target.dataset.studio){action(e.target.dataset.studio);return}
  if(e.target.tagName==='CANVAS'){
   pt={x:e.clientX,y:e.clientY,moved:false,id:e.pointerId};e.target.setPointerCapture(e.pointerId)
  }
 }
 function move(e){
  if(!pt||e.pointerId!==pt.id)return;
  if(!pt.moved&&Math.hypot(e.clientX-pt.x,e.clientY-pt.y)<3)return;
  pt.moved=true;
  const sens=fov*.000059;
  yaw+=(pt.x-e.clientX)*sens;pitch=limit(pitch+(pt.y-e.clientY)*sens,-1.55,1.55);
  pt.x=e.clientX;pt.y=e.clientY
 }
 function release(e){
  if(!pt||e.pointerId!==pt.id)return;
  if(!pt.moved&&e.type==='pointerup'){
    focalPoint(e.clientX/innerWidth,e.clientY/innerHeight);
    if(!f)f=2;
    updatePanel()
  }
  pt=null
 }
 function zoom(k){fov=limit(fov*Math.exp(k),14,92);updatePanel()}
 addEventListener('wheel',e=>{if(!active)return;e.preventDefault();zoom(limit(e.deltaY,-150,150)*.0012)},{passive:false});
 function tick(dt){
  const pair=(a,b)=>+keys.has(a)-keys.has(b);
  yaw+=pair('ArrowLeft','ArrowRight')*dt*fov*.024;
  pitch=limit(pitch+pair('ArrowUp','ArrowDown')*dt*fov*.021,-1.55,1.55);
  if(keys.has('KeyZ')||keys.has('KeyX'))zoom(dt*pair('KeyX','KeyZ'));
  camera.rotation.set(pitch,yaw,0,'YXZ');
  camera.getWorldDirection(direction);
  right.set(Math.cos(yaw),0,-Math.sin(yaw));
  desired.copy(direction).multiplyScalar(pair('KeyW','KeyS')).addScaledVector(right,pair('KeyD','KeyA'));
  desired.y+=pair('KeyE','KeyQ');
  desired.normalize().multiplyScalar((keys.has('ShiftLeft')||keys.has('ShiftRight')?34:6.6)*Math.min(1,fov/47));
  velocity.lerp(desired,1-Math.exp(-dt*12));camera.position.addScaledVector(velocity,dt);
  const p=camera.position;
  p.y=limit(p.y,.14,209);p.x=limit(p.x,-630,630);p.z=limit(p.z,-630,630);
  camera.near=.064;camera.fov=fov;camera.updateProjectionMatrix();camera.updateMatrixWorld()
 }
 function after(){
  if(!shot)return;
  shot=false;
  const surface=document.getElementById(optics.mode==='WebGPU'?'gpu':'gl');
  surface.toBlob(blob=>{
   if(!blob){readout.textContent='CAPTURE UNAVAILABLE';return}
   const a=document.createElement('a');a.href=URL.createObjectURL(blob);
   a.download='Shuto-Edenfall-'+Date.now()+'.png';a.click();
   setTimeout(()=>URL.revokeObjectURL(a.href),15000)
  },'image/png');
 }
 return {enable,action,down,move,tick,after,release,get active(){return active},get exposure(){return active?2**ev:1}}
}
