/**
 * Player car physics: a fixed-step dynamic bicycle model with a dual-clutch
 * gearbox, saturating tyre forces, three-disc hull collision against streets
 * and traffic, and a damped sprung mass for heave/pitch/roll.
 *
 * Invariants: SI units; `step` is called with a constant dt (120 Hz) by the
 * caller; nothing here touches graphics, audio or the wall clock; `step` reads
 * only its arguments and mutates the single returned state object.
 *
 * Contract: `createDriver(index = 0)` returns `{ state, reset, step }`, where
 * `reset(x, z, yaw)` re-seeds `state` and `step(dt, inputs, wet, traffic)`
 * advances one tick and returns `state`.
 *
 * Base physics boundary: the Akari R / Kai GT physical constants stay owned by
 * this module and are exported read-only as `BASE_VEHICLE_PHYSICS` for
 * reference; they are never driving-style parameters and this module never
 * reads the parameter catalog.
 */

/* SI units throughout. Yaw and steering are positive to the driver's right.
   Use a fixed 120 Hz step. No dependence on graphics, audio or wall clock. */
const { sin, cos, abs, min, max, exp, atan2, sqrt, tanh, sign, hypot, round } = Math;
const clamp = (v, lo, hi) => min(hi, max(lo, v));
const unit = v => clamp(v, 0, 1);
const blend = (a, b, t) => a + (b - a) * t;
const damp = (a, b, hz, dt) => blend(a, b, 1 - exp(-hz * dt));
const specs = [
  { mass:1455, wheelbase:2.72, front:.445, height:.462, inertia:1.58,
    radius:.346, final:3.73, gears:[3.16,3.24,2.22,1.63,1.29,1.04,.87,.74],
    idle:990, shift:8100, red:8400, torque:695, efficiency:.896, cda:.656,
    traction:.735, grip:1.39, damping:1, steer:.586, shiftTime:.096 },
  { mass:1525, wheelbase:2.64, front:.532, height:.51, inertia:1.69,
    radius:.335, final:3.83, gears:[3.3,3.13,2.11,1.55,1.21,.97,.806],
    idle:895, shift:7370, red:7700, torque:544, efficiency:.874, cda:.711,
    traction:.636, grip:1.322, damping:.92, steer:.625, shiftTime:.151 }
];
for (const spec of specs) {
  Object.freeze(spec.gears);
  Object.freeze(spec);
}
Object.freeze(specs);

/* Read-only reference to the real base physics constants (values live in
   `specs` above, never in the style catalog). */
export const BASE_VEHICLE_PHYSICS = Object.freeze([
  Object.freeze({ index: 0, id: 'akari-r', name: 'Akari R', spec: specs[0] }),
  Object.freeze({ index: 1, id: 'kai-gt', name: 'Kai GT', spec: specs[1] })
]);

const supports = [1.275, -1.275, 0];
const carRadius = .957;

export function createDriver(index = 0) {
  const spec = specs[index ? 1 : 0];
  const L = spec.wheelbase, a = L * (1 - spec.front), b = L - a;
  const state = {};
  let steerInput, shiftHold, reverseHold, lock, longAccel, latAccel;
  let pitchVelocity, rollVelocity, heaveVelocity;
  let sx, cz, now, brakeHold;
  let cooldowns;

  function reset(x = -3, z = 68, yaw = 0) {
    Object.assign(state, {
      x, z, yaw, vx:0, vz:0, yawRate:0, speed:0, angle:0, steer:0, brake:0,
      gear:1, rpm:spec.idle, load:0, slip:0, drift:0, impact:0, shift:0,
      heave:0, pitch:0, roll:0, wheels:[0,0,0,0], distance:0, wheelspin:0,
      passL:0, passR:0, passHz:110
    });
    steerInput = shiftHold = reverseHold = lock = longAccel = latAccel = 0;
    pitchVelocity = rollVelocity = heaveVelocity = now = brakeHold = 0;
    cooldowns = new WeakMap();
    return state;
  }

  // A three-disc hull allows the nose to sweep around convex sidewalk corners.
  // Resolve penetration even for separating contacts, and only impulse on approach.
  function resolve(nx, nz, depth, lever, other) {
    const s = state;
    s.x += nx * depth;
    s.z += nz * depth;
    const torqueArm = (cz * nx + sx * nz) * lever;
    const otherVn = other ? (sin(other.yaw) * nx - cos(other.yaw) * nz) * (other.speed || 0) : 0;
    const closing = otherVn - (s.vx * nx + s.vz * nz + s.yawRate * torqueArm);
    if (closing <= 0) return;
    const hit = other && (cooldowns.get(other) || 0) > now;
    const restitution = closing < 2 || hit ? 0 : other ? .12 : .175;
    const impulse = closing * (1 + restitution) / (1 + torqueArm * torqueArm * .082);
    s.vx += nx * impulse;
    s.vz += nz * impulse;
    const vT = s.vx * nz - s.vz * nx;
    const friction = clamp(vT * .22, -impulse * .245, impulse * .245);
    s.vx -= nz * friction;
    s.vz += nx * friction;
    s.yawRate = clamp(s.yawRate + clamp(torqueArm * impulse * .104, -1, 1), -2.5, 2.5);
    if (!hit && closing > 1.8) {
      const force = unit((closing - 1.8) / 19);
      s.impact = max(s.impact, sqrt(force));
      pitchVelocity += (sx * nx - cz * nz) * force * .91;
      rollVelocity += (cz * nx + sx * nz) * force * .85;
      heaveVelocity += .54 * force;
      if (other) {
        cooldowns.set(other, now + .245);
        other.contact = 1.8;
      }
    }
  }

  function streets() {
    const s = state, limit = 635 - carRadius;
    for (const d of supports) {
      const x = s.x + sx * d, z = s.z - cz * d;
      if (abs(x) > limit) resolve(-sign(x), 0, abs(x) - limit, d);
      if (abs(z) > limit) resolve(0, -sign(z), abs(z) - limit, d);
      const dx = x - round(x / 120) * 120, dz = z - round(z / 120) * 120;
      const ex = 10 - abs(dx), ez = 10 - abs(dz);
      if (ex > carRadius || ez > carRadius) continue;
      if (ex > 0 && ez > 0) {
        const len = hypot(ex, ez);
        if (len < carRadius) resolve(-sign(dx)*ex/len, -sign(dz)*ez/len, carRadius - len, d);
      } else if (ex > ez) {
        resolve(-sign(dx), 0, carRadius - ex, d);
      } else {
        resolve(0, -sign(dz), carRadius - ez, d);
      }
    }
  }

  function contacts(traffic) {
    const s = state;
    let strongest=0;
    for (const t of traffic) {
      if (!t || t.active === false) continue;
      const x=t.x-s.x, z=t.z-s.z;
      if(abs(x)>32 || abs(z)>32) continue;
      const distanceSquared=x*x+z*z;
      if(distanceSquared>=1024) continue;
      const tx = sin(t.yaw), tz = cos(t.yaw);
      // A single nearby pass-by source, selected by apparent loudness.
      // Resolve radial velocities independently for listener and source.
      const dist=sqrt(distanceSquared+.4), speed=t.speed||0;
      const listener=(s.vx*x+s.vz*z)/dist, source=speed*(tx*x-tz*z)/dist;
      const level=unit(.077+abs(speed)*.036+abs(listener-source)*.012)
        * min(1,9/(5+dist))*(1-dist/32)**2;
      if(level>strongest){
        strongest=level;
        const pan=(cz*x+sx*z)/dist;
        s.passL=level*sqrt(.5-.43*pan);
        s.passR=level*sqrt(.5+.43*pan);
        s.passHz=(67+4.25*abs(speed))*(343+listener)/(343+source);
      }
      if(distanceSquared>36)continue;
      const r = (t.width || 1.92) * .49, sum = carRadius + r;
      const half = max(.45, (t.length || 4.5) * .5 - r);
      for (const d of supports) {
        let dx = s.x + sx*d - t.x, dz = s.z - cz*d - t.z;
        const l = clamp(dx*tx - dz*tz, -half, half);
        dx -= l * tx;
        dz += l * tz;
        const dsq = dx*dx + dz*dz;
        if (dsq >= sum*sum) continue;
        const dist = sqrt(dsq);
        if (dist < .00001) resolve(tz, tx, sum, d, t);
        else resolve(dx/dist, dz/dist, sum - dist, d, t);
      }
    }
  }

  // A road profile fixed in world space feeds four contacts. Damped sprung
  // mass carries heave, pitch and roll independently of wheel-arch movement.
  function suspension(dt) {
    const s = state, w = s.wheels;
    for (let i = 0; i < 4; i++) {
      const l = i < 2 ? a : -b, t = (i & 1 ? .84 : -.84);
      const x = s.x + sx*l + cz*t, z = s.z - cz*l + sx*t;
      const seam = min(abs(x - 40*round(x/40)),abs(z - 40*round(z/40)));
      const y = .0044*sin(1.2*x + .87*z) + .0021*sin(2.73*x - 2.61*z)
        + .0018*sin(6.51*x + 5.24*z) - max(0, 1 - seam/.165)*.012;
      w[i] = damp(w[i], y, 70, dt);
    }
    const ride = .25 * (w[0]+w[1]+w[2]+w[3]);
    const pitch = .5*(w[0]+w[1]-w[2]-w[3])/L + .00265*longAccel;
    const roll = .295*(w[1]+w[3]-w[0]-w[2]) + latAccel*.0036;
    heaveVelocity += ((ride - s.heave) * 206 - 17*heaveVelocity)*dt;
    pitchVelocity += ((pitch - s.pitch) * 178 - 16.5*spec.damping*pitchVelocity)*dt;
    rollVelocity += ((roll - s.roll) * 145 - 14.6*spec.damping*rollVelocity)*dt;
    s.heave = clamp(s.heave + heaveVelocity*dt,-.055,.066);
    s.pitch = clamp(s.pitch + pitchVelocity*dt,-.067,.065);
    s.roll = clamp(s.roll + rollVelocity*dt,-.093,.093);
  }

  function step(dt, inputs, wet = 0, traffic) {
    now += dt;
    const s = state;
    const gas = unit(inputs.gas || 0), brake = unit(inputs.brake || 0);
    const turn = clamp(inputs.turn || 0, -1, 1), hand = unit(inputs.handbrake || 0);
    sx = sin(s.yaw); cz = cos(s.yaw);
    const u = s.vx*sx - s.vz*cz, v = s.vx*cz + s.vz*sx;
    const speed = abs(u), velocity = hypot(u, v);
    const dynamic = unit((speed - 2.6)/4.7);
    const sideAngle = atan2(v, max(3, speed));
    s.impact = max(0, s.impact - dt*2.86);
    shiftHold = max(0, shiftHold - dt);
    s.shift = max(0, s.shift - dt);
    if (brake > .1 && gas < .08 && u < .48 && !hand) {
      reverseHold += dt;
      if (reverseHold >= .22 || u < -.65) s.gear = -1;
    } else reverseHold = 0;
    if (s.gear < 0 && ((gas > .08 && u > -.4) || u > 1.6)) s.gear = 1;
    const reverse = s.gear === -1;
    const opposition = (!reverse && u < -.55 && gas > .02) || (reverse && u > .55 && brake > .02);
    const demand = opposition ? 0 : reverse ? brake : gas;
    const footBrake = opposition ? max(gas, brake) : reverse ? gas : brake;
    brakeHold = footBrake > .015 || hand ? .08 : max(0, brakeHold - dt);
    s.brake = brakeHold ? max(.7, footBrake, hand) : 0;
    lock = damp(lock, hand, hand ? 15 : 6.8, dt);
    const grip = spec.grip * 9.81 * (1 - .222*wet) * (1 + .000031*speed*speed);
    const loadF = clamp(spec.front - longAccel*spec.height/(L*9.81), .25, .75);

    // Dual-clutch shift hysteresis and a variable launch clutch.
    const revScale = spec.final * 60 / (2*Math.PI*spec.radius);
    let ratio = spec.gears[max(0, s.gear)];
    const coupled = speed * revScale * ratio;
    if (!reverse && !shiftHold) {
      let next = s.gear;
      if (coupled > spec.shift*(.69 + demand*.31) && next < spec.gears.length-1) next++;
      else if (next > 1 && speed*revScale*spec.gears[next-1] < spec.shift*(.47 + demand*.285)) next--;
      if (next !== s.gear) {
        s.gear = next;
        ratio = spec.gears[next];
        s.shift = spec.shiftTime;
        shiftHold = .26;
      }
    }
    const rev = max(speed*revScale*ratio, spec.idle + demand*2440*unit(1-speed*.039));
    const power = demand * (s.shift > 0 ? .16 : 1) * (reverse ? .53 : 1);
    const rpmTarget = clamp(rev + s.wheelspin*1170, spec.idle, spec.red);
    s.rpm = damp(s.rpm, rpmTarget, s.shift ? 23 : 15, dt);
    s.load = damp(s.load, power, 21, dt);
    const torqueCurve = .696 + .318*unit((s.rpm-900)/2370) - .166*unit((s.rpm/spec.red-.72)/.28);
    const engine = spec.torque*torqueCurve*ratio*spec.final*spec.efficiency/(spec.mass*spec.radius);
    const driven = engine * power * (1 - lock*.9);
    const maxDrive = grip * spec.traction * (1 - lock*.48);
    const bound = reverse ? 15 : spec.red/(revScale*ratio);
    const drive = min(maxDrive, driven) * unit((bound - speed)*.72);
    s.wheelspin = damp(s.wheelspin, unit((driven-maxDrive)*.088)*unit(1.2-speed*.056), 8, dt);
    const brakeAccel = grip * footBrake*.984 + lock*(4.2 + min(8,speed*.31));
    const drag = .6125*spec.cda*speed*speed/spec.mass + .135 + wet*.043 + (1-demand)*.000087*s.rpm;
    const freeSpeed = u + (reverse ? -drive : drive)*dt;
    const ax = (reverse ? -drive : drive) - sign(freeSpeed)*min(drag+brakeAccel, abs(freeSpeed)/dt);

    // Dynamic bicycle. Per-axle slip angles and normal loads feed saturating
    // tyre forces. Steering assist eases lock at speed for digital inputs.
    steerInput = damp(steerInput, turn, abs(turn) < abs(steerInput) || turn*steerInput < 0 ? 15 : 8.6, dt);
    const steerLimit = spec.steer / (1 + .0053*speed*speed) + .013;
    const d = steerInput * min(spec.steer, steerLimit + lock*.205);
    const slide = unit((abs(sideAngle)-.075)*3.25)*dynamic;
    const drifting = max(slide, lock*dynamic);
    const counter = u > 0 ? sideAngle*(.27+.52*slide) : 0;
    s.steer = clamp(d + counter, -spec.steer, spec.steer);
    const alphaF = atan2(v + s.yawRate*a, max(2.5, speed)) - sign(u)*s.steer;
    const alphaR = atan2(v - s.yawRate*b, max(2.5, speed));
    const gripF = grip * loadF * sqrt(1 - .72*footBrake*footBrake);
    const gripR = grip * (1-loadF) * (1-lock*.84) *
      sqrt(1 - .268*(drive/maxDrive)**2 - .42*footBrake*footBrake);
    const front = -gripF * tanh(12*alphaF);
    const rear = -gripR * tanh(13.5*alphaR);
    let lateral = front*cos(s.steer) + rear;
    const yawAccel = (a*front*cos(s.steer) - b*rear) / spec.inertia;

    // A limited yaw controller adds stability when the rear breaks loose.
    // At parking speeds the no-slip solution avoids numerical tyre chatter.
    const kinematic = u * Math.tan(d) / L;
    const limit = min(2.3, grip/max(speed,1.5) * (1 + drifting*.58));
    const yawDemand = clamp(kinematic, -limit, limit);
    let omega = s.yawRate + yawAccel*dt;
    omega = damp(omega, yawDemand, 2.1 + drifting*3.6 + (1-abs(steerInput))*2.7, dt);
    omega = clamp(omega, -limit*.99 - .1, limit*.99 + .1);
    if (u > 0) {
      omega += sideAngle * (1-lock*.86) * (6 + slide*6)*dt;
      const restore = -v * (1-lock*.63) * (1.85 + slide*1.35);
      lateral = clamp(lateral + restore, -grip*(1.05+drifting*.27), grip*(1.05+drifting*.27));
    }
    s.yawRate = blend(damp(s.yawRate, kinematic, 16, dt), omega, dynamic);
    const tireDrag = min(speed/dt, abs(front*sin(s.steer))*.55 + abs(v)*slide*.31);
    const du = ax - sign(u)*tireDrag;
    const uNext = u + du*dt;
    const vNext = blend(damp(v, b*s.yawRate, 16, dt), v + lateral*dt, dynamic);
    s.vx = sx*uNext + cz*vNext;
    s.vz = -cz*uNext + sx*vNext;
    s.yaw += s.yawRate*dt;
    s.x += s.vx*dt;
    s.z += s.vz*dt;
    sx = sin(s.yaw); cz = cos(s.yaw);

    streets();
    s.passL=s.passR=0;
    if (traffic && traffic.length) { contacts(traffic); streets(); }
    s.speed = s.vx*sx - s.vz*cz;
    s.angle = atan2(s.vx*cz + s.vz*sx, max(2, abs(s.speed)));
    s.distance += velocity*dt;
    const slip = max(unit((abs(alphaF)-.105)*3.2), unit((abs(alphaR)-.06)*3.6),
      s.wheelspin*.72, lock, slide);
    s.slip = damp(s.slip, slip*unit(velocity*.215), 16, dt);
    s.drift = damp(s.drift, unit((abs(s.angle)-.097)*3.8)*unit((u-4)*.25), 12, dt);
    longAccel = damp(longAccel, du, 12, dt);
    latAccel = damp(latAccel, blend(u*s.yawRate, lateral, dynamic), 12, dt);
    suspension(dt);
    return s;
  }

  reset();
  return {state, reset, step};
}

