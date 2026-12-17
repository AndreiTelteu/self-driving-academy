/**
 * Fleet pack decoder.
 *
 * Responsibility: turn the "fleet" pack into one indexed BufferGeometry per
 * body and LOD; every instance shares those decoded vertex buffers.
 * Format: 4-byte LE JSON length, header {designs, parts:[design,lod,style,n,ni],
 * styles}, then 12 bytes per vertex (int16 position + int16 normal) and uint16
 * indices; design rows are [W,L,B,roof,wb,radius].
 * Exports: loadFleet() -> { designs, geometry(model, lod) }, cached on bytes.
 */

import { THREE } from '../core/three.js';
import { getPack } from '../core/packs.js';

/* Decode the Blender fleet into a single indexed mesh per body and LOD.
   Vertex buffers are shared across instances, including distant race rivals. */
  let archive,cache;
  function unpack(bytes){
    const T=THREE;
    const size=new DataView(bytes.buffer,bytes.byteOffset,4).getUint32(0,true);
    const {designs,parts,styles}=JSON.parse(new TextDecoder().decode(bytes.subarray(4,4+size)));
    let cursor=bytes.byteOffset+4+size;
    const groups=Array.from({length:designs.length*3},()=>[]);
    for(const [id,lod,style,n,ni] of parts){
      const input=new Int16Array(bytes.buffer,cursor,n*6);cursor+=12*n;
      const faces=new Uint16Array(bytes.buffer,cursor,ni);cursor+=2*ni;
      groups[id+designs.length*lod].push({input,faces,style,n});
    }
    const buffers=groups.map((group,id)=>{
      const model=id%designs.length, [,,,roof,wb,radius]=designs[model];
      const nv=group.reduce((n,g)=>n+g.n,0),ni=group.reduce((n,g)=>n+g.faces.length,0);
      const index=new Uint16Array(ni);
      const position=new Float32Array(nv*3),normal=new Int16Array(nv*3),color=new Float32Array(nv*3);
      const uv=new Float32Array(nv*2),finish=new Float32Array(nv*4),joint=new Float32Array(nv*3);
      let base=0,k=0;
      for(const {input,faces,style,n} of group){
        const [hex,rough,metal,emit,kind]=styles[style], rgb=new T.Color(parseInt(hex,16));
        const spin=style.startsWith('Spin');
        for(let j=0;j<n;j++){
          const v=base+j,i=3*v,p=6*j;
          const x=input[p]*.0001,y=input[p+1]*.0001,z=input[p+2]*.0001;
          position[i]=x;position[i+1]=y;position[i+2]=z;
          normal[i]=input[p+3];normal[i+1]=input[p+4];normal[i+2]=input[p+5];
          rgb.toArray(color,i);
          finish[4*v]=rough;finish[4*v+1]=metal;finish[4*v+2]=emit;finish[4*v+3]=kind;
          if(kind>1){
            const sign=kind===4;
            uv[2*v]=.5+Math.sign(z-(sign?.08:0))*x/(sign?.497:.335);
            uv[2*v+1]=.5+(y-(sign?roof+.11:.42))/(sign?.12:.147);
          }
          if(spin){joint[i]=Math.sign(z)*wb*.5;joint[i+1]=radius;joint[i+2]=1;}
        }
        for(let j=0;j<faces.length;j++)index[k++]=base+faces[j];
        base+=n;
      }
      return {index:new T.BufferAttribute(index,1),attributes:{
        position:new T.BufferAttribute(position,3),normal:new T.BufferAttribute(normal,3,true),
        uv:new T.BufferAttribute(uv,2),color:new T.BufferAttribute(color,3),
        finish:new T.BufferAttribute(finish,4),joint:new T.BufferAttribute(joint,3)}};
    });
    function geometry(model,lod){
      // Give each draw its own motion stream, including when another draw
      // references the same static shell in this frame.
      const {index,attributes}=buffers[model+designs.length*lod],g=new T.BufferGeometry();
      g.name='Fleet '+model+' LOD '+lod;
      g.setIndex(index);
      for(const key of Object.keys(attributes))g.setAttribute(key,attributes[key]);
      g.computeBoundingSphere();
      return g;
    }
    return {designs,geometry};
  }
  export function loadFleet(){
    const bytes=getPack('fleet');
    if(bytes!==archive || !cache){cache=unpack(bytes);archive=bytes;}
    return cache;
  };
