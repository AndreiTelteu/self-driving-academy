/**
 * Geometry transport: Blender packs -> BufferGeometry (layout: Docs/DATA_FORMATS.md).
 *
 * Invariants: `books`/`models` cache parsed headers and decoded meshes, so repeated
 * lookups return the same object; the binary stride is fixed - never alter it;
 * `mat()` with no options returns one shared material instance.
 *
 * Exports the `Eden` helper (not a factory): { geo, mat, mesh, instances, names }.
 * Packs must already be loaded through `core/packs.js`; `Eden` never fetches.
 */
import { THREE } from './three.js';
import { getPack } from './packs.js';

 const T=THREE,books=new Map(),models=new Map();
 function load(pack){
   if(books.has(pack))return books.get(pack);
   const data=getPack(pack);
   if(!data)throw Error('Missing geometry pack '+pack);
   const dv=new DataView(data.buffer,data.byteOffset,data.byteLength),hdr=dv.getUint32(0,true);
   const index=JSON.parse(new TextDecoder().decode(data.subarray(4,4+hdr)));
   const book={dv,index,base:4+hdr};books.set(pack,book);return book;
 }
 function geo(pack,name){
  const k=pack+'/'+name;if(models.has(k))return models.get(k);
  const {dv,index,base}=load(pack);
  if(!index[name])throw Error('Missing mesh '+k);
  const [offset,n,ni,lo,w,colors]=index[name];let i=base+offset;
  const g=new T.BufferGeometry(),p=new Float32Array(n*3),normal=new Int16Array(n*3),uv=new Float32Array(n*2),finish=new Float32Array(n*4),c=new Float32Array(n*3),idx=n<=65535?new Uint16Array(ni):new Uint32Array(ni);
  for(let j=0;j<n;j++,i+=18){
   const slot=dv.getUint16(i+16,true),a=colors[slot];
   for(let t=0;t<3;t++){
    p[3*j+t]=lo[t]+w[t]*dv.getUint16(i+t*2,true)/65535;
    normal[3*j+t]=dv.getInt16(i+6+t*2,true);
    c[3*j+t]=a[t];finish[4*j+t]=a[3+t];
   }
   finish[4*j+3]=slot;
   uv[j*2]=T.DataUtils.fromHalfFloat(dv.getUint16(i+12,true));uv[j*2+1]=T.DataUtils.fromHalfFloat(dv.getUint16(i+14,true));
  }
  for(let j=0;j<ni;j++,i+=idx.BYTES_PER_ELEMENT)idx[j]=idx.BYTES_PER_ELEMENT===2?dv.getUint16(i,true):dv.getUint32(i,true);
  g.name=k;
  for(const [id,arr,s] of [['position',p,3],['normal',normal,3],['color',c,3],['uv',uv,2],['finish',finish,4]])g.setAttribute(id,new T.BufferAttribute(arr,s,id==='normal'));
  g.setIndex(new T.BufferAttribute(idx,1));g.computeBoundingSphere();g.computeBoundingBox();models.set(k,g);return g
 }
 let common=null;
 function mat(options){
  if(!options&&common)return common;
  const m=new T.MeshStandardMaterial({vertexColors:true,side:T.DoubleSide,envMapIntensity:.96,...options});
  m.onBeforeCompile=shader=>{
    shader.vertexShader='attribute vec4 finish;\nvarying vec3 vEdenSurf;\n'+shader.vertexShader.replace('#include <color_vertex>','#include <color_vertex>\nvEdenSurf=finish.xyz;');
    shader.fragmentShader='varying vec3 vEdenSurf;\n'+shader.fragmentShader
     .replace('#include <roughnessmap_fragment>','#include <roughnessmap_fragment>\nroughnessFactor=clamp(vEdenSurf.y,.045,1.);')
     .replace('#include <metalnessmap_fragment>','#include <metalnessmap_fragment>\nmetalnessFactor=clamp(vEdenSurf.x,0.,1.);')
     .replace('#include <emissivemap_fragment>','#include <emissivemap_fragment>\ntotalEmissiveRadiance+=diffuseColor.rgb*vEdenSurf.z;');
  };
  m.customProgramCacheKey=()=> 'eden1';
  if(!options)common=m;
  return m;
 }
export const Eden={geo,mat,mesh(pack,name){const m=new T.Mesh(geo(pack,name),mat());m.name=pack+'/'+name;return m},instances(pack,name,n){const m=new T.InstancedMesh(geo(pack,name),mat(),n);m.name=pack+'/'+name;return m},names(pack){return Object.keys(load(pack).index)}};
