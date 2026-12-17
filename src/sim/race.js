/**
 * Sprint race director: route datasets, checkpoint gate order, rival AI
 * (lane choice, cornering and junction yielding), rank/progress projection,
 * best-lap persistence and the in-world checkpoint markers.
 *
 * Invariants: world axes are shared with the rest of the game (forward -Z,
 * right +X); gate crossing is resolved exactly in the segment/plane sense and
 * never from the current frame rate; `update` only advances when a race is
 * running; `createRace(null)` builds a scene-free instance for CPU tests.
 *
 * Contract: `createRace(scene)` returns the mutable `race` record with
 * `start(i)`, `stop()`, `respawn()`, `finish(t)` and `update(dt, state,
 * traffic, wet)`.
 */
import { THREE } from '../core/three.js';
import { Eden } from '../core/geometry.js';
import { hasPack } from '../core/packs.js';

/* SHUTO • Ordered street sprints. World axes: forward is -Z, right is +X.
  Keep road junctions, the map line and the smoothed AI racing line in one
  dataset. Running with scene=null is supported for deterministic CPU tests. */
const {abs, min, max, sin, cos, atan2, sqrt, hypot, PI, sign, round, exp} = Math;
const clamp = (x, a, b) => max(a, min(b, x));
const wrap = x => atan2(sin(x), cos(x));
const halfPi = PI * .5, R = 16.25;
const storageKey = i => 'shuto.sprint.v1.' + i;
function record(i) {
  try {
    const t = Number(localStorage.getItem(storageKey(i)));
    return t > 0 && Number.isFinite(t) ? t : 0;
  } catch (_) { return 0; }
}

function route(index, name, level, coords) {
  const points = coords.map(([x,z]) => ({x,z}));
  const pieces = [], gates = [], arcs = [];
  let length = 0, distance = 0;
  const last = points.length - 1;
  for (let i=0; i<last; ++i) {
    const a = points[i], b = points[i+1], c = points[i+2];
    const d = hypot(b.x-a.x,b.z-a.z);
    const fx = (b.x-a.x)/d, fz = (b.z-a.z)/d;
    const yaw = atan2(fx, -fz);
    const dir = c ? sign(fx*(c.z-b.z) - fz*(c.x-b.x)) : 0;
    const from = i && gates[i].dir ? R : 0, to = dir ? R : 0;
    const line = {x:a.x+fx*from, z:a.z+fz*from, yaw, fx, fz, dir:0,
      start:length, end:length+d-from-to};
    pieces.push(line);
    length = line.end;
    distance += d;
    // Place structures just before cross traffic, outside the turning line.
    const inset = c ? 13.4 : 0;
    const gate = {x:b.x-fx*inset, z:b.z-fz*inset, fx, fz, yaw, dir,
      s:length-inset+to, line:pieces.length-1, finish:!c};
    gates[i+1] = gate;
    if (dir) {
      const arc = {x:b.x-fx*R,z:b.z-fz*R,yaw,fx,fz,dir,start:length,end:length+R*halfPi};
      pieces.push(arc);
      arcs.push(arc);
      length = arc.end;
    }
  }
  return {index,name,level,points,distance,arcs,pieces,gates,length,best:record(index)};
}

function makeRoutes() {
  return [
    route(0, 'Neon Sprint', 'Rookie', [
      [0,68],[0,0],[0,-120],[240,-120],[240,120],[0,120],[-180,120]
    ]),
    route(1, 'Tower Run', 'Club', [
      [-428,-360],[-240,-360],[0,-360],[0,-240],[240,-240],[240,-480],
      [480,-480],[480,-240],[480,-120],[240,-120],[120,-120],[120,0],[120,180]
    ]),
    route(2, 'Outer Loop', 'Pro', [
      [360,-428],[360,-240],[360,0],[360,240],[360,480],[120,480],[-120,480],
      [-120,240],[-480,240],[-480,0],[-480,-240],[-480,-360],[-240,-360],
      [-240,-480],[0,-480],[240,-480],[360,-480],[360,-428]
    ]),
    route(3, 'Shio Circuit', 'Endurance', [
      [0,68],[0,0],[0,-120],[-120,-120],[-240,-120],[-360,-120],[-360,-360],
      [-480,-360],[-480,-120],[-480,120],[-480,360],[-360,360],[-360,120],
      [-240,120],[-240,240],[-240,480],[0,480],[0,240],[0,68]
    ])
  ];
}

// Evaluate a straight or an exact quarter-circle with an offset normal.
// The same parameter s is used for car spacing, braking and player rank.
function at(q,s,lane,out) {
  const ds = s - q.start;
  if (!q.dir) {
    out.x = q.x + q.fx*ds - q.fz*lane;
    out.z = q.z + q.fz*ds + q.fx*lane;
    out.yaw = q.yaw;
  } else {
    const yaw = q.yaw + q.dir*ds/R;
    const radius = q.dir*R;
    out.x = q.x - radius*q.fz + (lane-radius)*cos(yaw);
    out.z = q.z + radius*q.fx + (lane-radius)*sin(yaw);
    out.yaw = yaw;
  }
  return out;
}
function locate(track,s,lane,out) {
  let p=0, pieces=track.pieces;
  while(p+1<pieces.length && s>pieces[p].end) p++;
  return at(pieces[p],s,lane,out);
}
function nearest(track,next,state,out) {
  // Only project onto the accepted leg. A shortcut cannot credit a later leg
  // when a circuit passes near itself or the start doubles as the finish.
  const start = next===1 ? 0 : track.gates[next-1].line;
  const end = track.gates[next].line;
  const lo = next===1 ? 0 : track.gates[next-1].s;
  const hi = track.gates[next].s;
  let best = Infinity;
  for(let i=start; i<=end; i++) {
    const q = track.pieces[i];
    const dx=state.x-q.x, dz=state.z-q.z;
    const along=dx*q.fx+dz*q.fz, across=dz*q.fx-dx*q.fz;
    let t = q.dir ? R*atan2(max(0,along), R-q.dir*across) : along;
    const s = clamp(q.start+t,max(lo,q.start),min(hi,q.end));
    at(q,s,0,out);
    const ds = (state.x-out.x)**2+(state.z-out.z)**2;
    if(ds<best) {best=ds; out.s=s; out.direction=out.yaw;}
  }
  out.error=sqrt(best);
  return out;
}

function rival(k,track) {
  const stage=track.index===3?1.74:track.index, talent=[.92,1.02,.86][k];
  const s=[4.25,.75,-2.75][k], lane=[.05,3.1,-5.42][k];
  return locate(track,s,lane,{
    s,k,lane,target:lane,base:[0,2.85,-2.85][k],slide:0,think:k*.022,
    speed:0,brake:0,vx:0,vz:0,width:1.92,length:4.52,active:true,
    piece:0,arc:0,finished:false,finishTime:0,contact:0,
    accel:(5.95+stage*1.39)*talent,stop:(7.9+stage*1.0)*sqrt(talent),
    corner:(7+stage*1.65)*talent,top:(36+stage*8.4)*talent,
    delay:[.27,.43,.16][k],limit:100,avoidUntil:0
  });
}

const lanes = [-2.85,0,2.85,-5.25,5.25];
const costs = new Float32Array(lanes.length);
// Predict relative paths in the local road frame. Pass slow vehicles on the
// straights, leave room for neighboring competitors and yield at crossings.
function scan(a,others,traffic,player,q,bend,time) {
  const fx=q.fx, fz=q.fz;
  const free = !q.dir && bend > max(29,1.85*a.speed);
  const count = free ? 5 : 3;
  a.limit=100;
  for(let j=0;j<count;j++) {
    costs[j] = .46*abs(lanes[j]-a.base) + .43*abs(lanes[j]-a.lane)
      + .24*abs(lanes[j]-a.target);
    if(time<a.avoidUntil && lanes[j]===a.target) costs[j]-=3.7;
  }
  for(let i=-4;i<traffic.length;i++) {
    const b = i===-4 ? player : i<0 ? others[i+3] : traffic[i];
    if (!b || b===a || b.active===false) continue;
    const dx=b.x-a.x, dz=b.z-a.z;
    if(abs(dx)>77 || abs(dz)>77) continue;
    let d = dx*fx+dz*fz, lat = a.lane + dz*fx-dx*fz;
    const peer=i<0 && i!==-4;
    if (peer) {d=b.s-a.s; lat=b.lane;}
    if (d < -11 || d > min(75,17+2.35*a.speed)) continue;
    if (!peer && (q.dir || d>bend+5)) continue;
    const vx=b.vx ?? sin(b.yaw)*(b.speed||0), vz=b.vz ?? -cos(b.yaw)*(b.speed||0);
    const along=peer?b.speed:vx*fx+vz*fz;
    const lateral=peer?b.slide:vz*fx-vx*fz;
    const closing = a.speed-along;
    const eta = clamp(d/max(3.2,closing),0,2.0);
    const forecast = lat + lateral*eta;
    const crossing = abs(lateral)>4.2;
    const envelope = crossing ? 3.92 : 2.24;
    if(d>6 && closing < -.25 && !crossing) continue;
    if(!crossing && abs(lat)>8.5) continue;
    if(!crossing && d<0 && abs(lat-a.lane)<2.24) continue;
    const conflict=abs(forecast-a.lane) < envelope;
    if(conflict && d>0) {
      const safety = crossing ? 6.2 : 5.5;
      const cap = sqrt(max(0, max(0,along)**2+1.56*a.stop*max(0,d-safety)));
      a.limit=min(a.limit, d<safety+.4 ? max(0,along-.8) : cap);
    }
    for (let j=0;j<count;j++) {
      const lane=lanes[j];
      const following=peer && d>4.4 && abs(lat-a.lane)<2.12;
      if(abs(forecast-lane)<envelope) costs[j]+=d<8 && !following ? 86 : peer ? 10 : 21;
      if(!crossing && !conflict && d>0 && eta<=2 &&
         (lat-a.lane)*(lat-lane)<=0 && abs(lat-lane)>=envelope) {
        // A gap beyond the obstacle is not a passing lane if the car would
        // still straddle its current lane on arrival.
        const clearance=abs(lat-a.lane)+envelope;
        if(eta < .32+clearance/3.45) costs[j]+=97;
      }
      if(!following && d<8 && abs(d)<10 && lat>=min(lane,a.lane)-2.12 && lat<=max(lane,a.lane)+2.12
        && abs(lat-lane)<abs(lat-a.lane)+.1) costs[j]+=165;
    }
  }
  let choice=0;
  for(let j=1;j<count;j++) if(costs[j]<costs[choice]) choice=j;
  if(abs(a.target-lanes[choice])>.5) a.avoidUntil=time+1.32;
  a.target=lanes[choice];
}

// Crossing traffic must react to a car already committed to an apex.
// Predict positions along the bend instead of extending the entrant's
// velocity in a straight line. Reuse the preview for every nearby car.
const samples=20, preview=new Float32Array(samples*5), point={};
function junctions(a,track,traffic,wet) {
  if(!traffic.length || a.speed<1.5) return;
  const h=.125, grip=1-.195*wet;
  let p=a.piece, k=a.arc, s=a.s, speed=a.speed;
  let x0=a.x, x1=a.x, z0=a.z, z1=a.z;
  for(let i=0;i<samples;i++) {
    let q=track.pieces[p];
    const arc=track.arcs[k];
    let target=a.top;
    if(arc) target=min(target,sqrt(a.corner*grip*(R-arc.dir*a.lane)
      + max(0,arc.start-s-.7)*2*a.stop*grip));
    const v=speed+clamp(target-speed,-h*a.stop*grip,h*a.accel*grip*.72);
    s+=h*.5*(speed+v)*R/(R-q.dir*a.lane);
    speed=v;
    if(arc && s>arc.end) k++;
    if(s>q.end && p+1<track.pieces.length) q=track.pieces[++p];
    at(q,s,a.lane,point);
    const j=5*i;
    preview[j]=point.x; preview[j+1]=point.z;
    preview[j+2]=sin(point.yaw); preview[j+3]=-cos(point.yaw); preview[j+4]=s-a.s;
    x0=min(x0,point.x); x1=max(x1,point.x);
    z0=min(z0,point.z); z1=max(z1,point.z);
  }
  for(const c of traffic) {
    if(c.x<x0-41 || c.x>x1+41 || c.z<z0-41 || c.z>z1+41 || c.active===false) continue;
    const fx=sin(c.yaw), fz=-cos(c.yaw);
    for(let i=0;i<samples;i++) {
      const j=5*i, time=h*(i+1);
      const dx=preview[j]-c.x,dz=preview[j+1]-c.z;
      const cross=abs(fx*dz-fz*dx);
      if(cross>3.95) continue;
      const along=dx*fx+dz*fz;
      if(abs(along-c.speed*time)>5.5) continue;
      const heading=fx*preview[j+2]+fz*preview[j+3];
      const extent=3.45+1.32*abs(heading);
      if(cross>2.22+1.34*sqrt(max(0,1-heading*heading))) continue;
      if(abs(along-c.speed*time)>extent+.22) continue;
      // Traffic ahead in our lane is handled by the passing controller.
      if(heading>.8 && along<0) break;
      const room=along-extent;
      if(room>c.speed*c.speed/12.9+.5) {
        c.yield=max(c.yield||0,min(.86,time*.52));
      } else if(room>c.speed*c.speed/32+.2) {
        c.contact=max(c.contact||0,.23);
      } else if(c.speed>.8 && heading<.8) {
        // A car already in the junction has priority over a late arrival.
        a.limit=min(a.limit,sqrt(1.6*a.stop*grip*max(0,preview[j+4]-3.1)));
      }
      break;
    }
  }
}

function drive(a,race,track,dt,traffic,player,wet,temp) {
  if(!a.active || race.time < a.delay) return;
  let q=track.pieces[a.piece];
  const arc=track.arcs[a.arc];
  const bend=arc ? arc.start-a.s : Infinity;
  const grip=1-.195*wet;
  let demand=a.top*(1-.055*wet);
  if(arc) {
    const r=R-arc.dir*a.lane;
    demand=min(demand,sqrt(a.corner*grip*r+max(0,bend-.7)*2*a.stop*grip));
  }
  a.think-=dt;
  if(a.think<=0) {
    scan(a,race.ai,traffic,player,q,bend,race.time);
    junctions(a,track,traffic,wet);
    a.think=.082;
  }
  demand=min(demand,a.limit);
  // Contact supplied by the player hull gives AI a brief loss of momentum.
  if(a.contact>0) {
    a.contact=max(0,a.contact-dt);
    if(a.contact>1.53) demand=min(demand,.6*a.speed);
  }
  const oldSpeed=a.speed;
  const power=a.accel*grip*clamp(1-.00028*a.speed*a.speed,.38,1);
  const braking=a.stop*grip*1.17;
  a.speed=max(0,oldSpeed+clamp(demand-oldSpeed,-braking*dt,power*dt));
  a.brake=clamp((oldSpeed-a.speed)/(dt*braking),0,1);
  const room=q.dir || bend<15 ? 2.95 : 5.45;
  const goal=clamp(a.target,-room,room);
  const shift=clamp((goal-a.lane)*2.2,-3.45,3.45)*min(1,a.speed*.27);
  a.slide+=(shift-a.slide)*(1-exp(-8*dt));
  a.lane=clamp(a.lane+dt*a.slide,-5.45,5.45);
  const ds=dt*(oldSpeed+a.speed)*.5 * R/(R-q.dir*a.lane);
  a.s+=ds;
  if(arc && a.s>=arc.end) ++a.arc;
  if(a.s>=q.end && a.piece+1<track.pieces.length) q=track.pieces[++a.piece];
  at(q,a.s,a.lane,temp);
  a.yaw+=wrap(temp.yaw+atan2(a.slide,max(5,a.speed))-a.yaw)*(1-exp(-19*dt));
  a.vx=(temp.x-a.x)/dt; a.vz=(temp.z-a.z)/dt;
  a.x=temp.x; a.z=temp.z;
  if(!a.finished && a.s>=track.length) {
    a.finished=true;
    a.finishTime=race.time-dt*(a.s-track.length)/max(.0001,ds);
  }
  if(a.s>track.length+215) a.active=false;
}

export function createRace(scene) {
  const routes=makeRoutes(), projected={}, temp={};
  const driverPrediction={accel:9.1,stop:11.8,corner:11.7,top:72};
  const markers=scene ? makeMarkers(scene) : null;
  const race={routes,mode:'free',demo:false,index:0,time:0,rank:1,next:1,ai:[],progress:0,
    best:routes[0].best,isPB:false,remaining:0,toGate:0,turn:0,offRoute:false,
    wrongWay:false,start,stop,respawn,update};
  let track=routes[0], lastX, lastZ, station=0, checkTraffic=0;
  function stop() {
    race.mode='free';
    race.demo=false;
    race.ai.length=0;
    race.time=race.progress=race.toGate=race.turn=race.remaining=0;
    race.isPB=race.offRoute=race.wrongWay=false;
    race.next=race.rank=1;
    if(markers) markers.clear();
  }
  function start(i=0) {
    stop();
    track=routes[i] || routes[0];
    const spawn=locate(track,0,-3,{});
    lastX=spawn.x; lastZ=spawn.z;
    station=checkTraffic=0;
    race.index=track.index;
    race.best=track.best;
    race.mode='countdown';
    race.time=-3;
    for(let k=0;k<3;k++) race.ai.push(rival(k,track));
    if(markers) markers.move(track,1);
    info(spawn);
    return spawn;
  }
  function respawn() {
    const low=race.next===1?0:track.gates[race.next-1].s;
    const result={};
    const s=max(low,min(station-5,track.gates[race.next].s-16));
    for(const offset of [-3,0,3]) {
      locate(track,s,offset,result);
      if(!race.ai.some(a=>abs(a.s-s)<6 && abs(a.lane-offset)<2.45)) break;
    }
    lastX=result.x; lastZ=result.z;
    return result;
  }
  function info(state) {
    const g=track.gates[race.next];
    nearest(track,race.next,state,projected);
    station=projected.s;
    race.progress=clamp(station/track.length,0,.999999);
    race.remaining=track.distance*(1-race.progress);
    race.rank=1;
    for(const a of race.ai) if(a.s>station) race.rank++;
    race.turn=g.dir*90;
    race.toGate=hypot(state.x-g.x,state.z-g.z);
    race.offRoute=projected.error>17;
    race.wrongWay=(state.speed||0)>3 && cos(state.yaw-projected.direction)<-.47;
  }
  function finish(time) {
    race.mode='finish';
    race.time=max(0,time);
    race.progress=1;
    race.remaining=race.toGate=race.turn=0;
    race.offRoute=race.wrongWay=false;
    race.rank=1;
    for(const a of race.ai) if(a.finished && a.finishTime<race.time) race.rank++;
    race.isPB=!race.demo && (race.best===0 || race.time<race.best);
    if(race.isPB) {
      race.best=track.best=race.time;
      try { localStorage.setItem(storageKey(track.index),String(race.time)); }
      catch(_) { /* Private or sandboxed session: keep the in-memory best. */ }
    }
    if(markers) markers.clear();
  }
  // Give the player's approach the same right of way as the other three.
  // This is a forecast for cross traffic only. Never steer or brake the player.
  function warnTraffic(dt,state,traffic,wet) {
    checkTraffic-=dt;
    if(checkTraffic>0 || !traffic.length || !(state.speed>3) ||
        race.offRoute || race.wrongWay) return;
    checkTraffic=.068;
    const a=driverPrediction;
    a.s=station; a.x=state.x; a.z=state.z; a.speed=state.speed;
    a.piece=a.arc=0; a.limit=100;
    while(a.piece+1<track.pieces.length && station>track.pieces[a.piece].end) a.piece++;
    while(a.arc<track.arcs.length && station>track.arcs[a.arc].end) a.arc++;
    at(track.pieces[a.piece],station,0,temp);
    a.lane=clamp((a.x-temp.x)*cos(temp.yaw)+(a.z-temp.z)*sin(temp.yaw),-5.6,5.6);
    junctions(a,track,traffic,wet);
  }
  function update(dt,state,traffic=[],wet=.5) {
    if(race.mode==='free' || race.mode==='finish' || !(dt>0)) return;
    if(race.mode==='countdown') {
      race.time+=dt;
      if(race.time < -1e-8) return;
      dt=max(0,race.time);
      race.mode='racing'; race.time=0;
    }
    let left=dt;
    while(left>1e-8) {
      const h=min(1/60,left);
      race.time+=h;
      for(const a of race.ai) drive(a,race,track,h,traffic,state,wet,temp);
      left-=h;
    }
    const g=track.gates[race.next];
    const dx=state.x-lastX, dz=state.z-lastZ;
    const before=(g.x-lastX)*g.fx+(g.z-lastZ)*g.fz;
    const delta=dx*g.fx+dz*g.fz;
    // Exact segment/plane crossing, independent of frame rate or speed.
    if(before>=0 && delta>0 && delta>=before) {
      const t=before/delta;
      const lateral=(lastZ+t*dz-g.z)*g.fx-(lastX+t*dx-g.x)*g.fz;
      if(abs(lateral)<=10.65) {
        if(g.finish) { finish(race.time-dt*(1-t)); return; }
        race.next++;
        if(markers) markers.move(track,race.next);
      }
    }
    info(state);
    warnTraffic(dt,state,traffic,wet);
    lastX=state.x; lastZ=state.z;
    if(markers) markers.tick(dt,state);
  }
  return race;
}

// Marker geometry is shared by every stage and allocated only once.
function makeMarkers(scene) {
  const group = new THREE.Group();
  group.name='Sprint checkpoints';
  group.visible=false;
  scene.add(group);
  const cyan=[.022,2.3,2.45], ice=[1.91,3.6,4.25], dusk=[.009,.035,.056];
  const amber=[3.4,.91,.054], gold=[3.75,2.3,.56];
  function batch(build,name) {
    const pos=[],rgb=[];
    function quad(a,b,c,d,color,alpha=1) {
      for(const v of [a,b,d,b,c,d]) {
        pos.push(v[0],v[1],v[2]||0);
        rgb.push(...color,v[3]??alpha);
      }
    }
    function rect(l,r,b,t,z,color,alpha=1) {
      quad([l,b,z],[r,b,z],[r,t,z],[l,t,z],color,alpha);
    }
    function chev(x,y,z,h,s,c) {
      for(const k of [-1,1]) {
        quad([x,y,z],[x-s*h*.72,y+k*h,z],
          [x-s*h*.19,y+k*h,z],[x+s*h*.53,y,z],c);
      }
    }
    build(quad,rect,chev);
    const geom=new THREE.BufferGeometry();
    geom.setAttribute('position',new THREE.Float32BufferAttribute(pos,3));
    geom.setAttribute('color',new THREE.Float32BufferAttribute(rgb,4));
    const mat=new THREE.MeshBasicMaterial({vertexColors:true,side:THREE.DoubleSide,
      transparent:true,depthWrite:false,forceSinglePass:true});
    const mesh=new THREE.Mesh(geom,mat);
    mesh.name=name;
    group.add(mesh);
    return mesh;
  }
  function gate(final) {
    return batch((quad,rect,chev)=>{
      const tint=final?gold:cyan;
      for(const s of [-1,1]) {
        const x=9.58*s, y=5.05;
        for(const k of [-1,1]) {
          quad([x,0,0,.47],[x+k*.79,0,0,0],[x+k*.79,y,0,0],[x,y,0,.34],tint);
        }
        rect(x-s*.37,x+s*.12,.08,y,.01,dusk,.91);
        rect(x-s*.36,x-s*.26,.08,y,.025,tint);
        rect(x-s*.26,x-s*.213,.1,y,.032,ice);
        rect(x-s*.2,x+s*.08,.12,1.02,.025,tint,.92);
        for(let j=0;j<4;j++) chev(x-s*.014,1.33+j*.365,.03,.147,-s,tint);
        for(let j=0;j<6;j++) {
          rect(x-s*.22,x+s*.10,2.97+j*.22,3.07+j*.22,.03,tint,1-j*.135);
        }
        rect(x-s*2.25,x+s*.12,y-.09,y+.055,.024,tint);
        rect(x-s*1.57,x+s*.12,y-.035,y+.015,.028,ice);
        quad([x-s*1.03,0,1,0],[x-s*.05,0,1,.58],[x-s*.05,0,-1,.58],[x-s*1.03,0,-1,0],tint);
        for(const k of [-1,1]) {
          quad([x,.025,0,.47],[x+k*1.5,.025,0,0],[x+k*1.5,.025,2.6,0],
            [x,.025,2.6,0],tint);
        }
      }
      if(final) {
        rect(-9.32,9.32,4.59,5.36,0,dusk,.95);
        for(let i=-24;i<24;i++) {
          const bottom=4.604+.37*(i&1);
          rect(.387*i,.387*(i+1),bottom,bottom+.37,.012,gold,.92);
        }
      }
      for (let i=-20;i<20;i++) {
        const x=i*.46, z=final ? (i&1)*.46-.46 : -.095;
        const dz=final?.46:.19;
        quad([x,.027,z],[x+.46,.027,z],[x+.46,.027,z+dz],[x,.027,z+dz],
          tint,final?.8:(i&1)?.14:.36);
      }
    },final?'Finish':'Checkpoint');
  }
  function arrowBar() {
    return batch((quad,rect,chev)=>{
      for(let i=-4;i<=4;i++) {
        const x=i*1.83;
        rect(x-.786,x+.786,.59,2.13,0,dusk,.86);
        rect(x-.78,x+.78,2.096,2.13,.01,gold,.9);
        chev(x-.007,1.355,.028,.592,1,amber);
        chev(x+.24,1.355,.032,.47,1,gold);
      }
    },'Corner arrows');
  }
  const beacon=gate(false), end=gate(true), arrows=[arrowBar(),arrowBar()];
  if(hasPack('props')){
    beacon.add(Eden.mesh('props','Sector'));
    end.add(Eden.mesh('props','Goal'));
  }
  let previous=null,delay=0;
  function place(obj,gate,x,z) {
    obj.rotation.y=-gate.yaw;
    obj.position.set(x,0,z);
    obj.visible=true;
  }
  function clear() {
    group.visible=false;
    previous=null;
    for(const a of arrows) a.visible=false;
  }
  function move(track,n) {
    group.visible=true;
    const g=track.gates[n],p=track.points[n];
    beacon.visible=end.visible=false;
    place(g.finish?end:beacon,g,g.x,g.z);
    const old=arrows[0]; arrows[0]=arrows[1]; arrows[1]=old;
    previous=n>1 && old.visible ? track.points[n-1] : null;
    delay=4;
    arrows[0].visible=false;
    if(g.dir) {
      place(arrows[0],g,p.x+g.fx*10.32,p.z+g.fz*10.32);
      arrows[0].scale.x=g.dir;
    }
  }
  function tick(dt,state) {
    if(!previous) return;
    delay-=dt;
    if(delay<=0 || hypot(state.x-previous.x,state.z-previous.z)>21) {
      arrows[1].visible=false;
      previous=null;
    }
  }
  clear();
  return {clear,move,tick};
}

