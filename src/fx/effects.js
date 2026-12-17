
/**
 * Weather and tyre atmospherics: rain volume, spray, hot rubber, skid trails.
 *
 * Responsibility: own the hidden "Atmospherics" group (rain instances, spray
 *   points, skid ribbon) and drive it from car + weather state.
 * Invariants: shader sources and instanced buffers are preallocated exactly as
 *   in the single-file build; nothing allocates per frame; group starts hidden.
 * Contract: createEffects(scene) -> {show(v), update(dt,t,s,camera,wet,rain,inputs)}.
 */
import { THREE } from '../core/three.js';

 const T=THREE;
export function createEffects(scene){

  const group=new T.Group();group.name='Atmospherics';scene.add(group);group.visible=false;
  const N=14500,rainGeo=new T.InstancedBufferGeometry();
  const seeds=new Float32Array(N*4);for(let i=0;i<N*4;i++)seeds[i]=Math.random();
  rainGeo.setAttribute('seed',new T.InstancedBufferAttribute(seeds,4));
  rainGeo.setAttribute('position',new T.Float32BufferAttribute([-1,0,0,1,0,0,1,1,0,-1,1,0],3));rainGeo.setIndex([0,1,2,2,3,0]);
  const u={time:{value:0},velocity:{value:new T.Vector2()},amount:{value:0},anchor:{value:new T.Vector2()}};
  const drops=new T.Mesh(rainGeo,new T.ShaderMaterial({
    transparent:true,depthWrite:false,blending:T.AdditiveBlending,side:T.DoubleSide,forceSinglePass:true,uniforms:u,
    vertexShader:`
     attribute vec4 seed;uniform float time,amount;uniform vec2 velocity,anchor;
     varying vec2 v;varying float f;
     void main(){
      vec3 vel=vec3(1.5+sin(time*.23),-15.-seed.w*4.,.47);
      vec3 box=vec3(36.,13.,36.);
      vec3 org=vec3(anchor.x-18.,0.,anchor.y-18.);
      vec3 p=mod(seed.xyz*box+time*vel-org,box)+org;
      float d=length(cameraPosition-p);
      float len=(.008+seed.w*.009)*(.81+amount*.58);
      v=position.xy;
      p+=max(.0035,d*.00076)*position.x*vec3(viewMatrix[0][0],viewMatrix[1][0],viewMatrix[2][0]);
      p-=(vel-vec3(velocity.x,0.,velocity.y))*position.y*len;
      f=(.053+.114*seed.w)*smoothstep(.64,2.9,d)*(1.-smoothstep(9.,18.,d))*(.56+amount);
      gl_Position=projectionMatrix*viewMatrix*vec4(p,1.);
     }`,
    fragmentShader:`
     varying vec2 v;varying float f;
     void main(){gl_FragColor=vec4(.58,.71,.98,f*(1.-abs(v.x))*(1.-abs(2.*v.y-1.)));}`
  }));drops.frustumCulled=false;drops.renderOrder=81;group.add(drops);
  const count=520,p=new Float32Array(count*3),info=new Float32Array(count*4);
  const particles=Array.from({length:count},()=>({age:5,life:1,vx:0,vz:0,vy:0}));
  const points=new T.BufferGeometry();points.setAttribute('position',new T.BufferAttribute(p,3));
  points.setAttribute('param',new T.BufferAttribute(info,4));
  const spray=new T.Points(points,new T.ShaderMaterial({
    transparent:true,depthWrite:false,uniforms:{},
    vertexShader:`
     attribute vec4 param; varying vec3 tint; varying float opacity;
     void main(){vec4 view=modelViewMatrix*vec4(position,1.);
       gl_Position=projectionMatrix*view;
       opacity=param.y;gl_PointSize=clamp(param.x/max(1.,-view.z),1.,300.);
       tint=mix(vec3(.23,.28,.35),vec3(.62,.64,.71),param.w)+vec3(.45,.025,.018)*param.z;
     }`,
    fragmentShader:`
     varying vec3 tint; varying float opacity;
     void main(){vec2 q=gl_PointCoord*2.-1.;float a=dot(q,q);if(a>1.)discard;
       gl_FragColor=vec4(tint,opacity*pow(1.-a,3.));}`
  }));spray.frustumCulled=false;spray.renderOrder=76;group.add(spray);
  const len=600,trailP=new Float32Array(len*18),trailC=new Float32Array(len*24);
  const path=new T.BufferGeometry();
  path.setAttribute('position',new T.BufferAttribute(trailP,3));
  path.setAttribute('color',new T.BufferAttribute(trailC,4));
  const skids=new T.Mesh(path,new T.MeshBasicMaterial({side:T.DoubleSide,vertexColors:true,transparent:true,depthWrite:false,polygonOffset:true,polygonOffsetFactor:-2}));
  skids.frustumCulled=false;skids.renderOrder=3;group.add(skids);
  let idx=0,cursor=0,acc=0,last=[null,null];
  function tick(dt,t,s,camera,wet,rain,inputs){
    u.time.value=t;u.amount.value=rain;u.velocity.value.set(s.vx,s.vz);
    u.anchor.value.set(camera.position.x,camera.position.z);
    rainGeo.instanceCount=Math.round(N*rain);drops.visible=rain>.01;
    const sn=Math.sin(s.yaw),cs=Math.cos(s.yaw),speed=Math.abs(s.speed);
    const slide=Math.max(s.drift,s.slip*.71,inputs.handbrake*.65);
    const intensity=Math.min(1,speed*.035)*Math.max(.48*wet,slide);
    acc+=intensity*dt*184;
    for(let i=0;i<2;i++){
      const sign=i?1:-1;
      const x=s.x-sn*1.32+sign*cs*.85,z=s.z+cs*1.32+sign*sn*.85;
      const b=[x-.128*cs,z-.128*sn,x+.128*cs,z+.128*sn];
      const a=last[i];
      if(slide>.25&&speed>3){
        if(a){
         let d=Math.hypot(a[0]-b[0],a[1]-b[1]);
         if(d>.095&&d<4){
           trailP.set([a[0],.013,a[1],a[2],.013,a[3],b[0],.013,b[1],b[0],.013,b[1],a[2],.013,a[3],b[2],.013,b[3]],cursor*18);
           for(let j=0;j<6;j++)trailC.set([.004,.006,.009,Math.min(.7,slide*.79)],cursor*24+j*4);
           cursor=(cursor+1)%len;path.attributes.position.needsUpdate=true;path.attributes.color.needsUpdate=true;
         }
         if(d>.095)last[i]=b;
        }else last[i]=b;
      }else last[i]=null;
    }
    while(acc>=1){
      acc--;
      const j=idx++%count,k=particles[j],sign=j%2?1:-1,r=Math.random();
      p.set([s.x-sn*1.66+sign*cs*.89,.09,s.z+cs*1.66+sign*sn*.89],j*3);
      k.age=0;k.life=.19+.16*r+.47*slide;k.vx=s.vx*.25+sign*cs*1.48-sn*1.42;
      k.vz=s.vz*.25+sign*sn*1.48+cs*1.42;k.vy=.45+1.76*r;k.power=intensity;k.smoke=slide;
    }
    for(let j=0;j<count;j++){
      const k=particles[j];k.age+=dt;
      if(k.age>=k.life){info[j*4+1]=0;continue}
      p[j*3]+=k.vx*dt;p[j*3+1]+=k.vy*dt;p[j*3+2]+=k.vz*dt;
      let ratio=k.age/k.life;
      info[j*4]=Math.min(innerHeight,1300)*(.22+ratio*1.46);
      info[j*4+1]=(.14+.40*k.power)*(1.-ratio)**2;
      info[j*4+2]=(1.-ratio)*(.39+s.brake*.55);info[j*4+3]=k.smoke;
    }
    points.attributes.position.needsUpdate=points.attributes.param.needsUpdate=true;
  }
  return {show(v){group.visible=v},update:tick};
 };
