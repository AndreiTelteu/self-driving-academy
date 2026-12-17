/**
 * Demo autopilot: converts a race/car pair into player-style inputs.
 *
 * Invariants: pure function of its arguments — no Three.js, no globals, no
 * allocation beyond the returned object; reads the route chosen by
 * `race.index` and the car's current speed only.
 *
 * Contract: `pursue(model, race, car, wet)` returns `{ gas, turn, brake }`
 * with each value clipped to 0..1. `model` selects car index 1 when truthy.
 */

/* Closed-loop demo driving. Pure pursuit with a curvature-based braking target. */
export function pursue(model, race, car, wet) {
  const {atan2,sin,cos,min,max,sqrt} = Math;
  const clip=(x,lo,hi)=>max(lo,min(hi,x));
  const track=race.routes[race.index];
  const s=race.progress*track.length;
  const v=max(0,car.speed);
  const arc=track.arcs.find(p=>p.end>=s);
  const radius=16.25;
  const grip=(model ? 1.322 : 1.39)*9.81*(1-.222*wet);
  const targetV = !arc ? Infinity : sqrt(grip*(
    radius*.79+2*.95*max(0,arc.start-s-2.8)+max(0,s-arc.end+5)*.7
  ));
  // Pure pursuit on the route's tangent lines and quarter-circle arcs.
  const look=6+v*.30;
  const lane=-3*clip((75-s)/20,0,1);
  const q=track.pieces.find(p=>p.end>s+look) || track.pieces.at(-1);
  const d=s+look-q.start;
  let x=q.x+q.fx*d-q.fz*lane, z=q.z+q.fz*d+q.fx*lane;
  if(q.dir){
    const yaw=q.yaw+q.dir*d/radius;
    const r=q.dir*radius;
    x=q.x-r*q.fz+(lane-r)*cos(yaw);
    z=q.z+r*q.fx+(lane-r)*sin(yaw);
  }
  const error=atan2(x-car.x,car.z-z)-car.yaw;
  const steerLock=(model ? .625 : .586)/(1+.0053*v*v)+.013;
  const length=model ? 2.64 : 2.72;
  const turn=clip(2*length*sin(error)/(look*steerLock)*1.19,-1,1);
  const gas=clip((targetV-v)*1.6,0,1);
  const brake=clip((v-targetV)*2.9,0,1);
  return {gas,turn,brake};
}

