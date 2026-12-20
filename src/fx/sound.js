
/**
 * Engine, road and biome sound synthesis.
 *
 * Responsibility: turn one simulation snapshot into a stereo engine/tyre/road
 *   mix, plus the spatial ambience of the surrounding city.
 * Invariants: the generator is self-contained DSP so it can run inside an
 *   AudioWorklet (serialised with toString) or render a recorded drive; noise
 *   seeds are deterministic; no THREE dependency.
 * Contract: createSound(options?) -> {unlock, update(dt,s,inputs,wet,index), mute, biome,
 *   playImpact(command), stats()}. Extending PBI 354 keeps the single AudioContext: impact
 *   material voices are procedural AudioBuffers (no files) scheduled on the same master gain
 *   and bounded to 4 simultaneous impact voices; `options.onUnlock` fires once on the first
 *   real user gesture without adding listeners.
 * External seam: runtime.skywellSources holds the world's wide-source list.
 */
import { runtime } from '../core/runtime.js';
  function makeMotor(rate) {
    const tau = Math.PI * 2;
    const dt = 1/rate;
    const poles = f => 1 - Math.exp(-tau*f*dt);
    const decay = t => Math.exp(-dt/t);
    const clip = a => a / (1 + Math.abs(a));
    const saturate = x => Math.max(0, Math.min(1, x));
    // Low-cost phase-continuous oscillator in cycles.
    function wave(phase) {
      const x = 2*(phase-Math.floor(phase+.5));
      const a = 4*x*(1-Math.abs(x));
      return a*(.775+.225*Math.abs(a));
    }
    let seed = 1310033;
    function noise() {
      seed = (Math.imul(1664525,seed)+1013904223) | 0;
      return seed * (1/2147483648);
    }
    function mode(hz,Q) {
      const phase = tau * hz * dt, a = Math.sin(phase)/(2*Q);
      const b0 = a/(1+a), k1 = 2*Math.cos(phase)/(1+a), k2=(a-1)/(1+a);
      let z1 = 0, z2 = 0;
      return x => {
        const v = x*b0;
        const y = v + z1;
        z1 = k1*y + z2;
        z2 = k2*y - v;
        return y;
      };
    }
    function tube(ms,cutoff,feedback) {
      const data = new Float32Array(Math.round(rate*ms/1000));
      let head = 0, tone = 0;
      const c = poles(cutoff);
      return x => {
        const y = data[head];
        tone += c*(y-tone);
        data[head++] = x + feedback*tone;
        if (head === data.length) head = 0;
        return tone;
      };
    }
    const pipeL = tube(4.26,2400,-.48), pipeR = tube(5.07,2100,-.415);
    const wallL = tube(39.2,3540,.38), wallR = tube(66.7,2880,.31);
    const low = mode(108,1.6), mid = mode(235,1.1), growl = mode(527,1.44);
    const airbox = mode(1135,1.32), rasp = mode(1580,1.8), turbine = mode(3410,4.2);
    const skidL = mode(835,7), skidR = mode(1090,9), rub = mode(475,2.4);
    const thud = mode(74,1.32), crunch = mode(486,2.04), metal = mode(2740,6.32);
    const dropsL = mode(3530,2.2), dropsR = mode(4170,2.4);
    const revSmooth = poles(10), smooth=poles(6), slow=poles(.57), air=poles(350);
    const pDecay=decay(.00103), pRise=poles(2100), dBlast=decay(.042), dChirp=decay(.129);
    const dHit=decay(.10), dKnock=decay(.021), dGrain=decay(.0052);
    const muffle = poles(3400), rumble = poles(16), road=poles(2490), wobble=poles(26);
    let rpm=900, load=0, slip=0, wet=0, speed=0, boost=0, car=0;
    let crank=0, cylinder=0, spikeL=0, spikeR=0, pressureL=0, pressureR=0;
    let growlL=0,growlR=0, hum=0, airL=0, airR=0, roadL=0, roadR=0;
    let flutter=0, exhaustPop=0, impact=0, knock=0, impactPhase=0;
    let skidPhase=0, skidPitch=0, hiss=0, grainL=0, grainR=0, dcL=0, dcR=0;
    let turbinePhase=0, flutterPhase=0, tireCycle=0, burst=0, burstTimer=0;
    let nearL=0, nearR=0, nearHz=110, nearPhase=0;
    let fuel=1, variation=0, idle=0, vacuum=0, valve=0, shiftCut=0;
    const chest=mode(156,.92), intakeAir=mode(743,1.05), gearbox=mode(2600,.81);
    const collector=mode(305,1.9), longHeader=mode(831,2.38), tail=mode(133,1.3);
    const shiftRelease=decay(.048), shake=decay(.026);
    // Each waterfall has a common low-end surge and diffuse, decorrelated
    // spray. A separate noise stream keeps combustion jitter deterministic.
    const undertow=mode(91,.79), cascade=mode(374,.71);
    const plumeL=mode(1420,.79), plumeR=mode(1560,.86);
    const sprayL=mode(4380,1.74), sprayR=mode(4850,1.82);
    const pressure=mode(55,1.41), wing=mode(126,.91);
    const rush=mode(317,.9), vane=mode(930,.98);
    const slew=poles(4.1), throat=poles(83), feather=poles(1.68);
    let waterL=0,waterR=0,flyL=0,flyR=0,stroke=0,whirl=0,pitch=44;
    const railBody=mode(120,1.2), railEdge=mode(515,2.3), railClick=mode(1800,3.6);
    const axleAttack=poles(33),axleRelease=decay(.055);
    let tramL=0,tramR=0,driverTone=0,railPitch=175,axle=0;
    let source=114173, vibrato=0, wake=0, drift=0;
    function breeze(){
      source=(Math.imul(source,22695477)+1)|0;
      return source*(1/2147483648);
    }
    let command = {rpm:900,load:0,slip:0,wet:0,speed:0,car:0,impact:0,gear:1};
    const sequence = [.77,1.155,1.11,.816,1.09,1.01];
    function set(next) {
      if (next.impact > command.impact+.09) {
        impact = Math.max(impact,next.impact);
        knock = Math.max(knock,next.impact);
        impactPhase = 0;
      }
      if (next.gear !== command.gear && rpm>2400 && speed>.12) {
        if(load>.38 && boost>.24)burstTimer = Math.round(rate*(.066+noise()*.013));
        shiftCut = .82*load;
        exhaustPop = Math.max(exhaustPop,.096 + (.71+noise()*.105)*load);
        flutter = Math.max(flutter,.45*boost);
      }
      if (next.load<command.load-.23 && boost>.22 && rpm>3300) {
        flutter = boost;
        burstTimer=Math.round(rate*.082);
        exhaustPop = Math.max(exhaustPop, .44*boost);
        flutterPhase=0;
      }
      command = next;
    }
    function render(left,right) {
      const c=command;
      const targetSpeed = Math.min(1.35,Math.abs(c.speed)/64);
      const squeal = c.slip * saturate(Math.abs(c.speed)/8);
      const env=c.ambience;
      const water=(env?.l||env?.r||waterL+waterR>1e-6);
      const rail=(env?.railL||env?.railR||tramL+tramR>1e-6);
      const flight=(env?.a||env?.b||flyL+flyR>1e-6);
      for (let i=0;i<left.length;i++) {
        rpm += revSmooth*(c.rpm-rpm);
        load += smooth*(c.load-load);
        slip += smooth*(squeal-slip);
        car += smooth*(c.car-car);
        speed += smooth*(targetSpeed-speed);
        wet += smooth*(c.wet-wet);
        const rev=saturate((rpm-850)/7500);
        boost += slow*(load*(.21 + .79*rev)-boost);
        const nl=noise(), nr=noise();
        const n=(nl+nr)*.5;
        idle += wobble*(n-idle);
        vacuum += slow*(n-vacuum);
        // Every 120 degrees of crank rotation a cylinder charges its primary.
        // Alternating banks, unequal header lengths and changing gas velocity
        // produce the exhaust note without prerecorded samples.
        crank += rpm*(1+variation + idle*(.31-.21*load) + vacuum*(4.5-3.9*rev))*dt/20;
        if (crank >= 1) {
          crank -= 1;
          cylinder = (cylinder+1)%6;
          variation = noise()*(.006 + .026*(1-load));
          fuel = (.73 + .42*load + .17*rev)*sequence[cylinder]*(1+noise()*(.183-.092*load));
          if (cylinder & 1) spikeL += fuel; else spikeR += fuel;
          if (load < .075 && rev>.52 && noise() > .985) exhaustPop += .135;
        }
        spikeL *= pDecay; spikeR *= pDecay;
        pressureL += pRise*(spikeL-pressureL);
        pressureR += pRise*(spikeR-pressureR);
        const rawL=pressureL*(1+nl*.51), rawR=pressureR*(1+nr*.54);
        const backL = pipeL(rawL), backR = pipeR(rawR);
        const manifolds = rawL+rawR - .55*(backL+backR);
        const banks = rawL-rawR + .59*(backL-backR);
        const charge = manifolds + (.52-car*.46)*banks;
        const crankOrder = (cylinder + crank)/3;
        const v6 = low(charge)*1.18 + mid(charge)*.83 + growl(charge)*.68;
        const straightSix = tail(charge)*.81 + collector(charge)*1.21 + longHeader(charge)*1.08;
        const body = v6+(straightSix-v6)*car;
        const intake = airbox(manifolds*(.41+.99*load));
        const upper = rasp(charge)*(.21+.29*rev+.16*car);
        // Combustion transient plus reflected pulses. Independent crank orders
        // avoid a pure constant-pitch whine at wide open throttle.
        const torque = (.153 + .346*load + .106*boost + .057*rev)*(1-shiftCut);
        shiftCut*=shiftRelease;
        const mechanical = (.032+car*.013)*wave(crankOrder) + .021*wave(crankOrder*2)
          + (.012-.01*car)*wave((cylinder+crank)*.5) + (.008+car*.012)*wave(crankOrder*4);
        hum += air*(n-hum);
        const induction = chest(n)*2.18 + intakeAir(n)*1.31 + gearbox(n)*.27;
        const dry = clip((body + intake*.45 + upper + .19*charge)*2.28)*torque
          + mechanical*(.62+.63*rev)
          + (induction + hum*.59)*(.057 + torque*(.39+.47*charge));
        const spread=.115*torque;
        growlL += muffle*(dry + spread*(backL-backR + banks*.38)-growlL);
        growlR += muffle*(dry + spread*(backR-backL - banks*.38)-growlR);
        // Turbo spool, blow-off valve and the short overrun pop on an upshift.
        turbinePhase += (730+boost*1755+rev*420)*dt;
        flutterPhase += (9+flutter*12)*dt;
        const hissBand = turbine(n);
        valve += road*(n-valve);
        const whistle = .012*wave(turbinePhase)*boost + hissBand*boost*.128;
        const blowOff = (n-valve)*flutter*(.205+.154*wave(flutterPhase));
        hiss += air*(n-hiss);
        if(burstTimer > 0 && --burstTimer===0) burst=.37+.11*noise();
        const crackle = (exhaustPop + burst)*((hiss*1.91+n*.31) + .211*wave(crankOrder*.5));
        burst*=shake;
        exhaustPop *= dBlast;
        flutter *= dChirp;
        // Rubber and road. The two shoulder bands run at slightly different
        // resonances and the continuous squeal is frequency-modulated by slip.
        skidPitch += wobble*(nr-skidPitch);
        skidPhase += dt*(595+290*slip + 260*speed + 1650*skidPitch);
        const squeak=wave(skidPhase)+.33*wave(1.84*skidPhase);
        const skid = slip*slip * (1-.29*wet);
        const scrub = rub(n)*.398*slip + (.153*squeak + .029*n)*skid;
        const rubberL = skidL(nl)*1.12*skid, rubberR=skidR(nr)*1.16*skid;
        airL += air*(nl-airL); airR += air*(nr-airR);
        roadL += road*(nl-roadL); roadR += road*(nr-roadR);
        tireCycle += speed*29.55*dt;
        const wind = speed*(.21+.19*speed);
        const spray = Math.sqrt(speed)*(.065+.118*wet);
        const tread = speed*.013*(wave(tireCycle*2)+.66*wave(tireCycle*5));
        // Discrete resonant drops above diffuse rain.
        if (nl > .998) grainL = wet*nr*nr;
        if (nr > .998) grainR = wet*nl*nl;
        grainL *= dGrain; grainR *= dGrain;
        const drizzleL=dropsL(nl)*(.043*wet+.168*grainL) + .059*wet*roadL;
        const drizzleR=dropsR(nr)*(.043*wet+.168*grainR) + .059*wet*roadR;
        const weatherL = airL*wind+roadL*spray+drizzleL;
        const weatherR = airR*wind+roadR*spray+drizzleR;
        nearL += smooth*((c.passL||0)-nearL);
        nearR += smooth*((c.passR||0)-nearR);
        nearHz += smooth*((c.passHz||110)-nearHz);
        nearPhase += nearHz*dt;
        const passing=.135*wave(nearPhase)+.079*wave(nearPhase*2)
          +.037*wave(nearPhase*3)+.37*induction+.48*hum+.11*wet*valve;
        impactPhase += (55 + 89*impact)*dt;
        const crash = (thud(n)*5.14 + crunch(n)*2.26 + metal(n)*1.32
          + .60*wave(impactPhase))*impact + knock*1.06*n;
        impact *= dHit; knock *= dKnock;
        const center=whistle+blowOff+crackle+scrub+crash+tread;
        let outL=growlL+center+rubberL+weatherL+nearL*passing;
        let outR=growlR+center+rubberR+weatherR+nearR*passing;
        if(water){
          waterL+=slew*((env?.l||0)-waterL);
          waterR+=slew*((env?.r||0)-waterR);
          const u=breeze(),v=breeze();
          const wash=.61*undertow(u)+.226*cascade(v);
          outL+=waterL*(wash+.139*plumeL(u)+.047*sprayL(u));
          outR+=waterR*(wash+.137*plumeR(v)+.048*sprayR(v));
        }
        if(rail){
          tramL+=slew*((env?.railL||0)-tramL);
          tramR+=slew*((env?.railR||0)-tramR);
          railPitch+=slew*((env?.railHz||175)-railPitch);
          axle=Math.max(axle*axleRelease,axle+axleAttack*((env?.joint||0)-axle));
          driverTone+=dt*railPitch;
          const u=breeze();
          const steel=.014*wave(driverTone)+.008*wave(driverTone*2.01)+.003*wave(driverTone*5.33);
          const railNoise=steel+(.41+1.6*axle)*railBody(u)+(.12+.53*axle)*railEdge(u)+(.03+.26*axle)*railClick(u);
          outL+=tramL*railNoise;outR+=tramR*railNoise;
        }
        if(flight){
          flyL+=slew*((env?.a||0)-flyL);
          flyR+=slew*((env?.b||0)-flyR);
          stroke+=slew*((env?.beat||0)-stroke);
          wake+=feather*(stroke-wake);
          pitch+=slew*((env?.pitch||44)-pitch);
          const u=breeze();
          vibrato+=throat*(u-vibrato);
          drift+=feather*(u-drift);
          // Spring-loaded wing and the turbine spools have separate inertia.
          // Harmonic detuning and pressure fluctuations produce blade beating.
          whirl+=pitch*dt*(1+.045*vibrato+.32*drift+.073*wake);
          const rotor=.025*wave(whirl)+.016*wave(whirl*2.012)
            +.008*wave(whirl*4.91)+.004*wave(whirl*9.96);
          const thrust=pressure(u)*1.12+wing(u)*.80+rush(u)*.48;
          const pass=rotor*(.86+.55*stroke)+thrust*(.28+stroke)+vane(u)*(.071+.118*wake);
          outL+=flyL*pass;
          outR+=flyR*pass;
        }
        const lf=outL+.27*wallL(outR);
        const rf=outR+.24*wallR(outL);
        dcL += rumble*(lf-dcL);
        dcR += rumble*(rf-dcR);
        left[i]=clip(1.64*(lf-dcL));
        right[i]=clip(1.64*(rf-dcR));
      }
    }
    return {set,render};
  }

  function command(s, inputs, wet, index) {
    return {rpm:s.rpm,gear:s.gear,load:s.load ?? inputs.gas ?? 0,
      wet,car:index ? 1 : 0,speed:s.speed,slip:s.slip,impact:s.impact,
      passL:s.passL||0,passR:s.passR||0,passHz:s.passHz||110,
      ambience:inputs.ambience};
  }

  function audioThread(make) {
    class Motor extends AudioWorkletProcessor {
      constructor() {
        super();
        this.motor=make(sampleRate);
        this.port.onmessage = e=>this.motor.set(e.data);
      }
      process(inputs,outputs) {
        this.motor.render(outputs[0][0],outputs[0][1]);
        return true;
      }
    }
    registerProcessor('shuto-motor',Motor);
  }
export function createSound(options = {}) {
    let ctx, master, node, push, muted=false, latest;
    let ambience, previousRange=0, closing=0;
    const onUnlock = options && typeof options.onUnlock === 'function' ? options.onUnlock : null;
    let unlockedNotified = false;
    let impactBuffers = null;
    const impactVoices = [];
    let impactPlayed = 0, impactErrors = 0, impactNoContext = 0, impactVoiceDrops = 0;
    let lastImpact = null;
    function makeImpactBuffer(material) {
      const rate = ctx.sampleRate;
      const durations = { WOOD: 0.22, PLASTIC: 0.14, METAL: 0.55, GLASS: 0.42 };
      const length = Math.max(1, Math.floor(rate * (durations[material] || 0.25)));
      const buffer = ctx.createBuffer(1, length, rate);
      const data = buffer.getChannelData(0);
      let seed = material === 'WOOD' ? 0x174b3 : material === 'PLASTIC' ? 0x2c91f
        : material === 'METAL' ? 0x3a6d5 : 0x4f127;
      let low = 0;
      for (let i = 0; i < length; i += 1) {
        seed = (Math.imul(seed, 1664525) + 1013904223) | 0;
        const noise = seed * (1 / 2147483648);
        const t = i / rate;
        let sample = 0;
        if (material === 'WOOD') {
          const envelope = Math.exp(-t * 20);
          const knock = Math.sin(2 * Math.PI * (150 + 70 * Math.exp(-t * 30)) * t);
          low += 0.18 * (noise - low);
          sample = (0.55 * knock + 0.75 * (noise - low)) * envelope;
        } else if (material === 'PLASTIC') {
          const envelope = Math.exp(-t * 36);
          const clack = Math.sin(2 * Math.PI * 740 * t) * 0.55 + Math.sin(2 * Math.PI * 1180 * t) * 0.35;
          low += 0.35 * (noise - low);
          sample = (clack + 0.85 * (noise - low) * Math.exp(-t * 60)) * envelope;
        } else if (material === 'METAL') {
          const envelope = Math.exp(-t * 7.5);
          const ring = Math.sin(2 * Math.PI * 523 * t) * 0.5
            + Math.sin(2 * Math.PI * 1371 * t) * 0.3
            + Math.sin(2 * Math.PI * 2213 * t) * 0.18;
          sample = ring * envelope + noise * 0.18 * Math.exp(-t * 40);
        } else {
          const envelope = Math.exp(-t * 11);
          const shard = Math.sin(2 * Math.PI * 2400 * t) * 0.4
            + Math.sin(2 * Math.PI * 3630 * t) * 0.25
            + Math.sin(2 * Math.PI * 5210 * t) * 0.16;
          low += 0.55 * (noise - low);
          sample = (shard * 0.7 + (noise - low) * 0.75 * Math.exp(-t * 26)) * envelope;
        }
        data[i] = Math.max(-1, Math.min(1, sample * 0.85));
      }
      return buffer;
    }
    function ensureImpactBuffers() {
      if (!ctx) return false;
      if (impactBuffers) return true;
      const buffers = new Map();
      for (const material of ['WOOD', 'PLASTIC', 'METAL', 'GLASS']) {
        buffers.set(material, makeImpactBuffer(material));
      }
      impactBuffers = buffers;
      return true;
    }
    function playImpact(command) {
      if (!command || typeof command !== 'object') return { ok: false, reason: 'INVALID_COMMAND' };
      if (!ctx) {
        impactNoContext += 1;
        return { ok: false, reason: 'NO_AUDIO_CONTEXT' };
      }
      if (ctx.state === 'suspended') ctx.resume().catch(() => {});
      try {
        ensureImpactBuffers();
      } catch (error) {
        impactErrors += 1;
        return { ok: false, reason: 'BUFFER_FAILED', message: String(error?.message || error) };
      }
      const material = typeof command.material === 'string' && impactBuffers.has(command.material)
        ? command.material
        : 'WOOD';
      const playbackRate = Number.isFinite(command.playbackRate) && command.playbackRate > 0
        ? command.playbackRate : 1;
      const intensity = Math.max(0, Math.min(1, Number.isFinite(command.intensity) ? command.intensity : 0));
      const light = command.light === true;
      try {
        while (impactVoices.length >= 4) {
          const oldest = impactVoices.shift();
          try { oldest.source.stop(); } catch {}
          try { oldest.gain.disconnect(); } catch {}
          impactVoiceDrops += 1;
        }
        const source = ctx.createBufferSource();
        source.buffer = impactBuffers.get(material);
        source.playbackRate.value = playbackRate;
        const gain = ctx.createGain();
        gain.gain.value = Math.min(1, (light ? 0.24 : 0.46) + intensity * 0.5);
        source.connect(gain);
        gain.connect(master);
        const entry = { source, gain, material, playbackRate, intensity, light, eventId: command.eventId ?? null, voiceId: command.voiceId ?? null };
        impactVoices.push(entry);
        source.onended = () => {
          const index = impactVoices.indexOf(entry);
          if (index !== -1) impactVoices.splice(index, 1);
          try { gain.disconnect(); } catch {}
        };
        source.start(ctx.currentTime);
        impactPlayed += 1;
        lastImpact = {
          material, playbackRate, intensity, light,
          eventId: command.eventId ?? null, voiceId: command.voiceId ?? null,
          bufferId: command.bufferId ?? ('buffer:' + material), at: ctx.currentTime,
        };
        return {
          ok: true, played: true, material, playbackRate, intensity, light,
          bufferId: 'buffer:' + material,
        };
      } catch (error) {
        impactErrors += 1;
        return { ok: false, reason: 'PLAYBACK_FAILED', message: String(error?.message || error) };
      }
    }
    function audioStats() {
      return Object.freeze({
        unlocked: Boolean(ctx),
        contextState: ctx ? ctx.state : 'NONE',
        sampleRate: ctx ? ctx.sampleRate : null,
        engineNode: Boolean(node),
        worklet: Boolean(node && node.port && typeof node.port.postMessage === 'function' && !node.onaudioprocess),
        impactBuffers: impactBuffers ? impactBuffers.size : 0,
        impactBufferCapacity: 8,
        impactVoices: impactVoices.length,
        impactVoiceCapacity: 4,
        played: impactPlayed,
        droppedVoices: impactVoiceDrops,
        errors: impactErrors,
        noContext: impactNoContext,
        lastImpact,
      });
    }
    function biome(dt,camera,head,beat=0,time=0,rain=0,train=null){
      // Pan in listener space, including when orbiting or reversing the chase
      // camera. The spreading term broadens the image of nearby wide sources.
      const O=camera.position,R=camera.matrixWorld.elements;
      const pan=(x,y,z,d)=>(x*R[0]+y*R[1]+z*R[2])/(d+2);
      let l=0,r=0,a=0,b=0,pitch=44;
      for(const q of runtime.skywellSources||[]){
        const x=q.x-O.x,y=q.y+2-O.y,z=q.z-O.z;
        const d2=x*x+y*y+z*z;
        if(d2>=160*160)continue;
        const d=Math.sqrt(d2),side=.39*pan(x,y,z,d);
        const rise=1+.088*Math.sin(time*1.86+q.x)+.061*Math.sin(time*3.13+q.z);
        const gain=1.53*q.scale*rise*(1+.13*rain)*(1-d2/25600)/(1+d2/1390);
        l+=gain*Math.sqrt(.5-side);r+=gain*Math.sqrt(.5+side);
      }
      if(head){
        const x=head.x-O.x,y=head.y-O.y,z=head.z-O.z;
        const d=Math.hypot(x,y,z),side=.455*pan(x,y,z,d);
        // A camera cut is a jump in listener position, not a velocity spike.
        const delta=previousRange-d;
        if(dt>0&&previousRange>0&&Math.abs(delta)<112*dt)
          closing+=(delta/dt-closing)*(1-Math.exp(-7*dt));
        else closing=0;
        previousRange=d;
        const gain=1.43*Math.max(0,1-d*d/40000)/(1+d*d/1850);
        a=gain*Math.sqrt(.5-side);b=gain*Math.sqrt(.5+side);
        pitch=(44+.77*Math.sin(time*.74)+.51*Math.sin(time*2.1))*343/(343-closing);
      }
      let railL=0,railR=0,railHz=175,joint=0;
      if(train&&Math.abs(O.z+180)<110){
        const car=train.nearest(O.x,O.z,time),dx=car.x-O.x;
        const x=dx-Math.min(55,Math.max(-55,dx)),y=14.9-O.y,z=car.z-O.z,d=Math.hypot(x,y,z);
        const side=.38*pan(x,y,z,d),gain=1.24*Math.max(0,1-d*d/12100)/(1+d*d/720);
        railL=gain*Math.sqrt(.5-side);railR=gain*Math.sqrt(.5+side);
        railHz=175*343/(343+20*car.dir*x/(d+.2));
        // Two bogies per carriage. A wheel crossing a girder joint
        // excites separate low and high steel resonances in the worklet.
        const girder=car.x-Math.round(O.x/15)*15;
        const u=Math.abs(girder),carCenter=9.83+19.66*Math.min(2,Math.floor(u/19.66));
        const offset=u-carCenter;
        const axleDist=Math.abs(offset-(offset<0?-6.81:carCenter>45?4.05:6.81));
        if(u<59)joint=Math.exp(-3.1*(axleDist-1.01)**2);
      }
      ambience={l,r,a,b,pitch,beat,railL,railR,railHz,joint};
    }
    function setGain() {
      if(master) master.gain.setTargetAtTime(muted || document.hidden ? 0 : .72, ctx.currentTime, .025);
    }
    async function initialize() {
      if(ctx.audioWorklet && globalThis.AudioWorkletNode) {
        const code='('+audioThread.toString()+')('+makeMotor.toString()+');';
        // Local files have opaque origins. Chromium cannot import a blob:null
        // sibling in that case, but a self-contained data module works.
        const local=location?.protocol==='file:';
        const url=local ? 'data:text/javascript;charset=utf-8,'+encodeURIComponent(code)
          : URL.createObjectURL(new Blob([code],{type:'text/javascript'}));
        try {
          await ctx.audioWorklet.addModule(url);
          node=new AudioWorkletNode(ctx,'shuto-motor',{numberOfInputs:0,numberOfOutputs:1,outputChannelCount:[2]});
          push = data=>node.port.postMessage(data);
        } catch (e) {
          // Some local file policies disable blob worklets.
        } finally { if (!local) URL.revokeObjectURL(url); }
      }
      if(!node && ctx.createScriptProcessor) {
        const motor=makeMotor(ctx.sampleRate);
        node=ctx.createScriptProcessor(2048,0,2);
        node.onaudioprocess = e=>motor.render(e.outputBuffer.getChannelData(0),e.outputBuffer.getChannelData(1));
        push = motor.set;
      }
      if (node) {
        if (latest) push(latest);
        node.connect(master);
        setGain();
      }
    }
    function unlock() {
      if (!unlockedNotified) {
        unlockedNotified = true;
        if (onUnlock) {
          try { onUnlock(); } catch { /* host feedback gesture is best effort */ }
        }
      }
      if (!ctx) {
        const Context = globalThis.AudioContext || globalThis.webkitAudioContext;
        if(!Context) return;
        ctx = new Context({latencyHint:'interactive'});
        master=ctx.createGain();
        master.gain.value=0;
        master.connect(ctx.destination);
        try { ensureImpactBuffers(); } catch { /* impact buffers are optional until playback */ }
        document.addEventListener('visibilitychange',setGain);
        initialize().catch(e=>console.warn('Engine audio unavailable',e));
      }
      if(ctx.state==='suspended') ctx.resume().catch(()=>{});
    }
    function update(dt,s,inputs,wet,index) {
      // A fresh snapshot also travels with the controls in offline recordings.
      if(ambience)inputs.ambience=ambience;
      latest=command(s, inputs, wet, index);
      if(push) push(latest);
    }
    function mute(value) { muted=!!value; setGain(); }
    return {unlock,update,mute,biome,playImpact,stats:audioStats};
  };
