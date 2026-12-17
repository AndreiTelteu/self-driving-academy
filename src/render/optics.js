/**
 * Optics: HDR presentation and the post stack (lens shader + optional WebGPU chain).
 *
 * Invariants: WebGPU is optional - any failure calls fallback() and the GL path
 * draws the same quad; `mode` reports the live path; `sun` is the uniform bridge
 * written by `render/sun.js`; shader texts (WGSL and GLSL) are untouched here.
 *
 * Contract: `await createOptics(renderer, canvas, forceGL)` ->
 *   { sun, focusUV, focus, get mode, rt, resize(w,h,msaa), render(...) }.
 */
import { THREE } from '../core/three.js';

const fullscreen=`
struct Output { @builtin(position) p: vec4f, @location(0) uv: vec2f };
@vertex fn vertex(@builtin(vertex_index) idx:u32) -> Output {
 let u=vec2f(f32((idx<<1u)&2u),f32(idx&2u));
 return Output(vec4f(u*vec2f(2.,-2.)+vec2f(-1.,1.),0.,1.),u);
}
@group(0) @binding(0) var samp:sampler;
@group(0) @binding(1) var frame:texture_2d<f32>;
fn decode(c:vec3f)->vec3f { return c*c/max(vec3f(.001),vec3f(1.)-.948*c*c); }
fn read(uv:vec2f)->vec3f {return textureSampleLevel(frame,samp,uv,0.).rgb;}
`;
const reduce=`
@fragment fn downsample(input:Output)->@location(0) vec4f {
 let d=1./vec2f(textureDimensions(frame)); let uv=input.uv;
 let a=read(uv+d*vec2f(.81, .81));let b=read(uv+d*vec2f(-.81, .81));
 let c=read(uv+d*vec2f(.81,-.81));let e=read(uv-d*.81);
 let k=read(uv);
 REPLACE
 return vec4f(result,1.);
}`;
const final=`
@group(0) @binding(2) var bright:texture_2d<f32>;
@group(0) @binding(3) var medium:texture_2d<f32>;
@group(0) @binding(4) var large:texture_2d<f32>;
@group(0) @binding(5) var wide:texture_2d<f32>;
@group(0) @binding(6) var<uniform> params:vec4f;
fn glow(image:texture_2d<f32>,uv:vec2f)->vec3f{
 let d=vec2f(1.22,1.11)/vec2f(textureDimensions(image));
 return (textureSampleLevel(image,samp,uv+d*vec2f(.4,1.),0.).rgb+
   textureSampleLevel(image,samp,uv+d*vec2f(-1.,.4),0.).rgb+
   textureSampleLevel(image,samp,uv+d*vec2f(1.,-.4),0.).rgb+
   textureSampleLevel(image,samp,uv-d*vec2f(.4,1.),0.).rgb)*.25;
}
fn luma(c:vec3f)->f32{return dot(c,vec3f(.299,.587,.114));}
fn fxaa(uv:vec2f,px:vec2f)->vec3f{
 let C=read(uv); let L=luma(C);
 let nw=luma(read(uv-px*.65)); let ne=luma(read(uv+px*vec2f(.65,-.65)));
 let sw=luma(read(uv+px*vec2f(-.65,.65)));let se=luma(read(uv+px*.65));
 let low=min(min(min(nw,ne),min(sw,se)),L);let high=max(max(max(nw,ne),max(sw,se)),L);
 if(high-low<max(.025,.12*high)){return C;}
 let diff=vec2f(-nw-ne+sw+se,nw+sw-ne-se);
 let dir=clamp(diff/(min(abs(diff.x),abs(diff.y))+max(.0078125,(nw+ne+sw+se)*.03125)),vec2f(-6.),vec2f(6.))*px;
 let a=(read(uv+dir*.1667)+read(uv-dir*.1667))*.5;
 let b=a*.5+(read(uv+dir*.5)+read(uv-dir*.5))*.25;
 return mix(C,select(b,a,luma(b)<low||luma(b)>high),.79);
}
fn film(c:vec3f)->vec3f{
 let x=max(vec3f(0.),c*params.x-.0035);
 let t=(x*(2.51*x+.03))/(x*(2.43*x+.59)+.14);
 return pow(clamp(t,vec3f(.0),vec3f(1.)),vec3f(.454545));
}
@fragment fn composite(input:Output)->@location(0) vec4f{
 let uv=input.uv;let off=uv-vec2f(.5,.49);let r2=dot(off,off);
 let px=1./vec2f(textureDimensions(frame));
 var c=fxaa(uv,px);
 let blur=clamp(params.y*.021,0.,1.)*smoothstep(.026,.45,r2);
 if(blur>.006){
   let v=off*.028*blur;
   var m=vec3f(0.);
   for(var i=0;i<5;i++){m+=read(uv-v*(f32(i)*.25));}
   c=mix(c,m*.2,.68*sqrt(blur));
 }
 let stretch=vec2f(9.,.0)*px;
 let flare=(textureSampleLevel(medium,samp,uv+stretch,0.).rgb+textureSampleLevel(medium,samp,uv-stretch,0.).rgb)*.034+
 (textureSampleLevel(medium,samp,uv+stretch*2.74,0.).rgb+textureSampleLevel(medium,samp,uv-stretch*2.74,0.).rgb)*.016;
 let g=flare+glow(bright,uv)*.26+glow(medium,uv)*.245+glow(large,uv)*.33+glow(wide,uv)*.35;
 let grain=fract(52.982*fract(dot(input.p.xy+vec2f(params.z*56.31),vec2f(.06711056,.00583715))))-.5;
 let hdr=decode(c)*(1.-.062*params.w)+g*params.w;
 let graded=hdr*vec3f(1.,.995,1.016)*(1.-.69*r2);
 let result=film(graded)+grain*.010;
 return vec4f(result,1.);
}`;
async function post(canvas,onLoss){
 if(!navigator.gpu)throw new Error('WebGPU unavailable');
 const adapter=await navigator.gpu.requestAdapter({powerPreference:'high-performance'});
 if(!adapter)throw new Error('GPU adapter unavailable');
 const device=await adapter.requestDevice();
 device.lost.then(e=>onLoss(e.message));
 device.addEventListener('uncapturederror',e=>{console.error(e.error.message);onLoss(e.error.message)});
 const fmt=navigator.gpu.getPreferredCanvasFormat(),ctx=canvas.getContext('webgpu');
 ctx.configure({device,format:fmt,alphaMode:'opaque'});
 const sampler=device.createSampler({magFilter:'linear',minFilter:'linear',addressModeU:'clamp-to-edge',addressModeV:'clamp-to-edge'});
 const uniform=device.createBuffer({size:16,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST});
 async function pipeline(code,fn,format){
  const module=device.createShaderModule({code:fullscreen+code});
  const info=await module.getCompilationInfo();
  for(const e of info.messages){if(e.type==='error')throw Error(e.lineNum+' '+e.message)}
  return device.createRenderPipelineAsync({layout:'auto',vertex:{module,entryPoint:'vertex'},fragment:{module,entryPoint:fn,targets:[{format}]},primitive:{topology:'triangle-list'}});
 }
 const [prefilter,down,finish]=await Promise.all([
  pipeline(reduce.replace('REPLACE','let h=(decode(a)+decode(b)+decode(c)+decode(e)+decode(k)*2.)/6.;let result=h*smoothstep(.40,1.35,max(max(h.r,h.g),h.b));'),'downsample','rgba16float'),
  pipeline(reduce.replace('REPLACE','let result=(a+b+c+e+k*2.)/6.;'),'downsample','rgba16float'),
  pipeline(final,'composite',fmt)
 ]);
 let src,targets=[],ops=[],last;
 function bind(p,bindings){return device.createBindGroup({layout:p.getBindGroupLayout(0),entries:bindings.map((resource,binding)=>({resource,binding}))})}
 function resize(w,h){
  if(src)src.destroy();targets.forEach(t=>t.destroy());targets=[];ops=[];
  canvas.width=w;canvas.height=h;
  const use=GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.RENDER_ATTACHMENT;
  src=device.createTexture({size:[w,h],format:'rgba8unorm',usage:use|GPUTextureUsage.COPY_DST});
  let view=src.createView();const views=[sampler,view];
  for(let i=0;i<4;i++){
   w=Math.ceil(w/2);h=Math.ceil(h/2);
   const rt=device.createTexture({size:[w,h],format:'rgba16float',usage:use});
   targets.push(rt);const pipe=i?down:prefilter;const bg=bind(pipe,[sampler,view]);
   view=rt.createView();views.push(view);ops.push([view,pipe,bg]);
  }
  last=bind(finish,[...views,{buffer:uniform}]);
 }
 const data=new Float32Array(4);
 function render(source,exposure,speed,t,bloom){
   if(!src||src.width!==source.width||src.height!==source.height)resize(source.width,source.height);
   device.queue.copyExternalImageToTexture({source},{texture:src},[src.width,src.height]);
   data.set([exposure,speed,t,bloom]);device.queue.writeBuffer(uniform,0,data);
   const enc=device.createCommandEncoder();
   function pass(view,pipe,bg){
    const p=enc.beginRenderPass({colorAttachments:[{view,loadOp:'clear',storeOp:'store',clearValue:[0,0,0,1]}]});
    p.setPipeline(pipe);p.setBindGroup(0,bg);p.draw(3);p.end()
   }
   for(const op of ops)pass(...op);
   pass(ctx.getCurrentTexture().createView(),finish,last);device.queue.submit([enc.finish()]);
 }
 return {render,adapter:adapter.info?.architecture}
}
export async function createOptics(renderer,canvas,forceGL){
 let gpu,webgpu=false;const source=renderer.domElement;
 function fallback(reason){if(webgpu)rt.dispose();console.warn('GL presentation:',reason);webgpu=false;source.hidden=false;canvas.hidden=true}
 try{if(!forceGL){gpu=await post(canvas,fallback);webgpu=true;source.hidden=true;canvas.hidden=false}else fallback('selected')}catch(e){fallback(e)}
 const rt=new THREE.WebGLRenderTarget(640,360,{type:THREE.HalfFloatType,depthBuffer:true,depthTexture:new THREE.DepthTexture(640,360)});
 const quad=new THREE.Scene(),eye=new THREE.Camera();
 const sun={dusk:{value:0},depth:{value:null},transform:{value:new THREE.Matrix4()},params:{value:new THREE.Vector4()}};
 const u={focusUV:{value:new THREE.Vector2(.5,.5)},aperture:{value:0},dusk:sun.dusk,sunDepth:sun.depth,sunView:sun.transform,sunDir:sun.params,tex:{value:rt.texture},depths:{value:rt.depthTexture},cam:{value:new THREE.Vector4()},dx:{value:new THREE.Vector2()},fast:{value:webgpu},exposure:{value:1},wiper:{value:new THREE.Vector2()}};
 const mat=new THREE.ShaderMaterial({uniforms:u,depthTest:false,depthWrite:false,vertexShader:`
 varying vec2 tc;
 void main(){gl_Position=vec4(position.xy,0.,1.);tc=uv;}`,fragmentShader:`
 #include <packing>
 varying vec2 tc;uniform highp sampler2D tex,depths,sunDepth;
 uniform vec4 sunDir;uniform float dusk,aperture;uniform vec2 focusUV;
 uniform mat4 sunView;uniform vec2 dx,wiper;uniform vec4 cam;uniform bool fast;uniform float exposure;
 vec3 viewPos(vec2 uv){
  float z=textureLod(depths,uv,0.).r;
  float d=cam.z/(1.-z*(1.-cam.w));
  return vec3((uv*2.-1.)*cam.xy,-1.)*d;
 }
 float occlusion(vec2 uv){
  vec3 P=viewPos(uv);
  vec3 N=normalize(cross(dFdx(P),dFdy(P)));
  if(P.z < -75.||P.z>-.08)return 1.;
  float radius=min(.97,-P.z*.11+.16);
  float start=fract(dot(floor(gl_FragCoord.xy),vec2(.754877,.56984)))*6.283;
  vec2 turn=vec2(cos(start),sin(start));
  float oc=0.;
  for(int i=0;i<14;i++){
    turn=mat2(-.7374,.6755,-.6755,-.7374)*turn;
    float h=(float(i)+.58)/14.;
    vec2 off=turn*max(dx, (.022+h*h)*radius/(-2.*P.z*cam.xy));
    vec3 Q=viewPos(uv+off)-P;
    float len=length(Q);
    float a=max(0.,dot(Q,N)/max(.00001,len)-.14);
    oc+=a*(1.-smoothstep(radius*.23,radius,len));
  }
  return max(.25,1.-oc*.164*(1.-smoothstep(29.,75.,-P.z)));
 }
 // Ray-integrate shafts through the sun frustum. Each sample uses an
 // independently jittered entrance along the viewing ray to break up bands.
 vec3 scatter(vec2 uv,vec3 color){
   if(sunDir.w<.005)return color;
   vec3 end=viewPos(uv);
   float d=min(76.,length(end));
   if(d<2.)return color;
   vec3 dir=normalize(end);
   vec3 front=sunView[3].xyz;
   vec3 delta=mat3(sunView)*dir*d;
   float jitter=fract(52.982*fract(dot(gl_FragCoord.xy,vec2(.06711056,.00583715))));
   float flux=0.;
   for(int i=0;i<9;i++){
    vec3 q=front+delta*((float(i)+jitter)/9.);
    float a=max(abs(q.x-.5),abs(q.y-.5));
    float light=step(q.z-.00016,unpackRGBAToDepth(textureLod(sunDepth,q.xy,0.)));
    flux+=mix(light,.31,smoothstep(.407,.5,a));
   }
   float fwd=pow(clamp(dot(dir,sunDir.xyz),0.,1.),7.);
   float haze=1.-exp(-d*(.0021+.0014*sunDir.w));
   vec3 fog=vec3(.045,.101,.173)*(1.-dusk*.68)+(.89-.59*sunDir.w)*mix(vec3(.84,.41,.18),vec3(.06,.21,.45),dusk)*(.20+1.56*fwd)*flux/9.;
   return mix(color,fog,haze);
 }
 vec3 bloomTap(vec2 uv,float lod){
  vec3 h=textureLod(tex,uv,lod).rgb;
  return min(h,vec3(10.))*smoothstep(.26,1.08,max(max(h.r,h.g),h.b));
 }
 vec3 gauze(vec2 uv,float l){
   vec2 r=dx*exp2(l)*.91;
   return .25*(bloomTap(uv+vec2(.38,1.)*r,l)+bloomTap(uv-vec2(.38,1.)*r,l)
             +bloomTap(uv+vec2(1.,-.38)*r,l)+bloomTap(uv-vec2(1.,-.38)*r,l));
 }
 vec3 soften(vec2 uv,vec3 c){
   vec3 n=textureLod(tex,uv+vec2(0.,dx.y),0.).rgb;
   vec3 e=textureLod(tex,uv+vec2(dx.x,0.),0.).rgb;
   vec3 s=textureLod(tex,uv-vec2(0.,dx.y),0.).rgb;
   vec3 w=textureLod(tex,uv-vec2(dx.x,0.),0.).rgb;
   vec3 avg=(n+e+s+w)*.25;
   float a=length(abs(c-avg));
   return mix(c,min(avg,vec3(4.)),.29*smoothstep(.085,.45,a));
 }
 vec3 glass(vec2 uv,vec3 color){
  if(wiper.x<.015||viewPos(uv).z>-.92)return color;
  vec2 xy=(uv-vec2(.49,.24))*vec2(cam.x/cam.y,1.);
  float radius=length(xy);
  float theta=atan(xy.y,xy.x);
  float phase=mod(wiper.y,1.8);
  float sweep=3.03-2.84*(.5-.5*cos(min(1.,phase/.95)*6.28318));
  float diff=abs(sweep-theta)*radius;
  float blade=(1.-smoothstep(.005,.009+dx.y,diff))*smoothstep(.115,.13,radius)*(1.-smoothstep(.71,.728,radius));
  float age=phase;
  if(radius<.73&&theta>.15&&theta<3.06){
    float pass=acos(clamp(1.-2.*(3.03-theta)/2.84,-1.,1.))*.95/6.28318;
    float last=.95-pass;
    age=phase<pass?phase+1.8-last:phase<last?phase-pass:phase-last;
  }
  vec2 q=xy*82.;
  vec2 cell=floor(q);vec3 p=fract(cell.xyx*vec3(.1031,.1030,.0973));
  p+=dot(p,p.yxz+33.33);p=fract((p.xxy+p.yzz)*p.zyx);
  vec2 bead=fract(q)-.18-.64*p.xy;
  bead.x*=1.19;
  float len=length(bead); float visible=smoothstep(.0,.13,age-.04-p.z*1.13/max(wiper.x,.05));
  float coverage=(1.-smoothstep(.122,.21,len))*visible;
  if(coverage>.005){
   vec3 lens=textureLod(tex,uv+bead*vec2(.047,.081),0.).rgb;
   color=mix(color,lens*.86+.42*smoothstep(.045,.125,-bead.y)*vec3(.71,.88,1.),.64*coverage);
  }
  return mix(color,vec3(.004,.005,.009),blade*.94);
 }
 void main(){
  vec3 c=max(vec3(0.),texture2D(tex,tc).rgb)*occlusion(tc);
  // Selective focus thin lens. A depth-aware disc rejects sharp foreground
  // contributors when a ray samples the defocused background.
  if(aperture>.01){
    float subject=-viewPos(focusUV).z;
    float z=-viewPos(tc).z;
    float k=aperture*(1./dx.y)/1080.;
    float coc=k*min(1.4,abs(z-subject)/max(z,.05));
    if(coc>.48){
      vec3 sum=c;
      float w=1.;
      vec2 dir=vec2(1.,0.);
      for(int i=0;i<24;i++){
        dir=mat2(-.73737,.67549,-.67549,-.73737)*dir;
        float a=sqrt((float(i)+.5)/24.);
        vec2 pt=tc+dx*dir*(coc*a);
        float d=-viewPos(pt).z;
        float rr=k*min(1.4,abs(d-subject)/max(d,.05));
        float weight=d>=z-.15?1.:smoothstep(a*coc-.4,a*coc+.4,rr);
        sum+=min(vec3(8.),textureLod(tex,pt,0.).rgb)*weight;w+=weight;
      }
      c=mix(c,sum/w,smoothstep(.48,1.95,coc));
    }
  }
  c=scatter(tc,c);
  float energy=max(max(c.x,c.y),c.z);
  float mood=1.-smoothstep(.07,.62,energy);
  c*=mix(vec3(1.),vec3(.22,.37,.62),max(0.,dusk)*mood);
  c*=mix(vec3(1.),vec3(1.31,1.13,.99),max(0.,-dusk));
  c*=vec3(1.015,.998,1.014);
  c+=vec3(.0009,.002,.003)*mood;
  c=min(c,vec3(32.));
  if(wiper.x>.015)c=glass(tc,c);
  if(fast){ gl_FragColor=vec4(sqrt(c/(1.+.948*c)),1.);return;}
  vec3 g=gauze(tc,1.3)*.092+gauze(tc,2.5)*.115+gauze(tc,4.25)*.12;
  vec2 halo=vec2(dx.x*11.,0.);
  g+=.018*(bloomTap(tc+halo,2.)+bloomTap(tc-halo,2.));
  if(wiper.x<.01&&aperture<.01)c=soften(tc,c);
  vec2 d=tc-vec2(.5,.49);
  vec3 x=max(vec3(0.),(c+g)*exposure*(1.-.69*dot(d,d))-.0035);
  gl_FragColor=vec4(pow(clamp((x*(2.51*x+.03))/(x*(2.43*x+.59)+.14),0.,1.),vec3(.454545)),1.);
 }`});
 const q=new THREE.Mesh(new THREE.PlaneGeometry(2,2),mat);q.frustumCulled=false;quad.add(q);
 return {sun,focusUV:u.focusUV,focus:u.aperture,get mode(){return webgpu?'WebGPU':'WebGL2'},rt,
 resize(w,h,msaa){renderer.setSize(w,h,false);if(rt.samples!==msaa){rt.dispose();rt.samples=msaa}rt.setSize(w,h);u.dx.value.set(1/w,1/h)},
 render(scene,camera,exposure,speed,t,bloom,windshield=0){
   rt.texture.generateMipmaps=!webgpu;
   rt.texture.minFilter=webgpu?THREE.LinearFilter:THREE.LinearMipmapLinearFilter;
   u.wiper.value.set(windshield,t);
   renderer.setRenderTarget(rt);renderer.render(scene,camera);renderer.setRenderTarget(null);
   const hf=Math.tan(camera.fov*Math.PI/360);
   u.cam.value.set(hf*camera.aspect,hf,camera.near,camera.near/camera.far);
   u.fast.value=webgpu;u.exposure.value=exposure;renderer.render(quad,eye);
   if(webgpu){try{gpu.render(source,exposure,speed,t,bloom)}catch(e){fallback(e)}}
 }};
};
