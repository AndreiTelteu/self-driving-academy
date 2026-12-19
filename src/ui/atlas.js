
/**
 * North-up district atlas: map canvas, routes, landmarks and fast travel.
 *
 * Responsibility: draw the fullscreen atlas and turn clicks into travel({x,z,yaw});
 *   game X/Z metres project directly into the atlas.
 * Invariants: landmark pads sit on the nearest approach lanes, never in water;
 *   links[] is rebuilt on every draw() so pointer hit-testing stays in sync.
 * Contract: createAtlas(app,travel) -> {open, toggle(), key(k), draw(), stats()}
 *   plus DOM listeners; app supplies params, race, state, action(), pause(),
 *   optional taxiHud.read() marker projection, selectFleetVehicle(id) and
 *   hasActiveRide(). Fleet T/C markers and real-anchor passenger P/S/D markers
 *   are drawn from the read-only taxiHud projection; clicking a fleet marker
 *   selects only the camera target. Fast travel (landmarks, gate, Home and map
 *   clicks) is refused with ACTIVE_RIDE_LOCK while a real ride is active.
 */
export function createAtlas(app,travel){
 'use strict';
 const canvas=document.createElement('canvas'),g=canvas.getContext('2d');
 document.body.append(canvas);
 canvas.hidden=true;
 canvas.style.cssText='position:fixed;inset:0;z-index:7;width:100%;height:100%;background:#050d18ee;backdrop-filter:blur(10px);cursor:crosshair;touch-action:none';
 canvas.setAttribute('aria-label','City map. Select a street or landmark to travel. Fleet T and civilian C markers select only the camera target; P/S/D markers show the active ride pickup, passenger and dropoff anchors. Fast travel is locked while a ride is active. Q changes race, R starts it, Home returns to the front gate, Tab closes.');
 const tau=Math.PI*2,clamp=(x,a,b)=>Math.min(b,Math.max(a,x));
 const cyan='#65f5e6',amber='#ffb34e',white='#f1f7ff',soft='#b2c8d8',ink='#08131e';
 const p=app.params,r=app.race;
 const places=[
   ['river','Shio River',-300,291,[-362.5,298,0]],
   ['tower','Tower',42,-300,[-2.5,-211,0]],
   ['falls','Eden Falls',46,-53,[-96,-2.5,Math.PI/2]],
   ['rail','Rail',357,-180,[357.5,-102,0]],
   ['wheel','Bayside Wheel',-60,420,[-2.5,531,0]],
   ['gate','Kōryū',-3,68,null]
 ];
 let cx=0,cy=0,size=1,links=[],hover='',width=0,height=0,markerModel=null,lastRefusal=null;
 function isRideLocked(){try{return app.hasActiveRide?.()===true}catch{return false}}
 function refreshMarkers(){markerModel=app.taxiHud&&typeof app.taxiHud.read==='function'?app.taxiHud.read():null}
 function selectFleet(vehicleId){lastRefusal=null;const result=typeof app.selectFleetVehicle==='function'?app.selectFleetVehicle(vehicleId):{ok:false,reason:'SELECTION_UNAVAILABLE'};refreshMarkers();if(!canvas.hidden)draw();return result}
 const px=x=>cx+x*size/1310,py=z=>cy+z*size/1310;
 const rect=(x,y,w,h,fill,radius=0,stroke,line=1)=>{
   g.beginPath();g.roundRect(x,y,w,h,Math.min(radius,w*.5,h*.5));
   if(fill){g.fillStyle=fill;g.fill()}
   if(stroke){g.strokeStyle=stroke;g.lineWidth=line;g.stroke()}
 };
 function segment(x,y,u,v,c,w=1){
   g.beginPath();g.moveTo(x,y);g.lineTo(u,v);g.strokeStyle=c;g.lineWidth=w;g.stroke()
 }
 function line(x,z,u,v,c,w){segment(px(x),py(z),px(u),py(v),c,w)}
 function circle(x,y,r,c,b,w=1){
   g.beginPath();g.arc(x,y,r,0,tau);
   if(c){g.fillStyle=c;g.fill()}
   if(b){g.strokeStyle=b;g.lineWidth=w;g.stroke()}
 }
 function font(sz,weight,slant){
   g.font=(slant?'italic ':'')+weight+' '+sz+'px Arial, "Liberation Sans", "Yu Gothic", "Noto Sans CJK JP", sans-serif'
 }
 function text(x,y,txt,color=white,sz=12,align='left',weight=700,slant=false,maxWidth=2048){
   font(sz,weight,slant);g.fillStyle=color;g.textAlign=align;g.textBaseline='middle';g.fillText(txt,x,y,maxWidth)
 }
 function icon(name,x,y,color,k=1){
   g.save();g.translate(x,y);g.scale(k,k);g.lineWidth=1.6;
   g.lineCap='round';g.lineJoin='round';g.strokeStyle=color;
   const a=(x,y,u,v,w=1.6)=>segment(x,y,u,v,color,w);
   if(name==='river'||name==='falls'){
     for(let j=0;j<(name==='falls'?1:3);j++){
       let y=4-j*4;
       g.beginPath();g.moveTo(-7,y);
       g.bezierCurveTo(-2,y-4,1,y+4,7,y);g.stroke()
     }
     if(name==='falls')for(const i of [-4,0,4])a(i,-5,i,i===0?1:-.5)
   }else if(name==='gate'){
     a(-8,-5,8,-5,2);a(-6,-2,6,-2);a(-4,-5,-5.5,6,2);a(4,-5,5.5,6,2);a(0,-4,0,-2)
   }else if(name==='wheel'){
     circle(0,-1,6,null,color,1.42);
     for(let n=0;n<4;n++){g.save();g.translate(0,-1);g.rotate(tau*n/8);a(-6,0,6,0,1);g.restore()}
     a(-4,7,0,-1);a(4,7,0,-1)
   }else if(name==='tower'){
     a(0,-7,0,-2);a(-4,-2,4,-2);a(-2,-2,-5.5,6);a(2,-2,5.5,6);a(-4,3,4,3);a(-1.8,-4,1.8,-4)
   }else if(name==='rail'){
     rect(-5.5,-6,11,9,null,2,color,1.6);a(-5.2,-1,5.2,-1);
     a(-3,3,-5,6.5);a(3,3,5,6.5);a(-4,5,4,5,1.1);circle(0,1,.7,color)
   }else if(name==='close'){a(-4,-4,4,4);a(-4,4,4,-4)}
   else if(name==='next'){a(-3,-5,2,0);a(2,0,-3,5)}
   else if(name==='race'){
     for(let j=0;j<4;j++)for(let i=0;i<5;i++)if(!((i+j)%2))rect(-6+i*2.5,-5+j*2.5,2.55,2.55,color)
   }
   g.restore()
 }
 function link(x,y,w,h,action){links.push({x,y,w,h,action})}
 function button(action,txt,key,x,y,w,h,tone='plain'){
   const over=hover===action;
   const accent=tone==='accent',gate=tone==='gate',color=accent?ink:gate?amber:white;
   rect(x,y,w,h,accent?(over?'#ffd28c':amber):gate?(over?'#583826':'#2a231f'):(over?'#30465b':'#132436'),5,
     accent?null:gate?'#a6713a':'#334d63');
   const showKey=key&&w>112;
   const left=x+11;
   let pad=left;
   if(showKey){
     const ww=key.length>1?37:20;
     rect(left,y+h*.5-10,ww,20,null,3,accent?'#674419':'#60768a');
     text(left+ww*.5,y+h*.5+.5,key,color,10,'center',800);
     pad+=ww+9
   }else{
     icon(action==='home'?'gate':action,left+6,y+h*.5,color,.93);pad+=19;
   }
   text(pad,y+h*.5+.5,txt,color,clamp(h*.34,10,14),'left',800,false,w-(pad-x)-8);
   link(x,y,w,h,action)
 }
 function island(x,z,radius,squash,phase){
   const points=[];
   for(let i=0;i<11;i++){
     const a=tau*i/11,R=radius*(.94+.17*Math.sin(a*4+phase)+.09*Math.sin(a*2));
     points.push([px(x+R*Math.cos(a)),py(z+squash*R*Math.sin(a))])
   }
   const start=points.at(-1);
   g.beginPath();g.moveTo((start[0]+points[0][0])*.5,(start[1]+points[0][1])*.5);
   points.forEach(([u,v],i)=>{
     const q=points[(i+1)%points.length];g.quadraticCurveTo(u,v,(u+q[0])*.5,(v+q[1])*.5)
   });
   g.closePath();g.strokeStyle='#2c929a';g.lineWidth=size*.004;g.stroke();
   g.fillStyle='#245c51';g.fill();g.strokeStyle='#458375';g.lineWidth=.77;g.stroke()
 }
 function waterways(){
   // Continuous channels under the east-west bridges, with a cut bank at each pier.
   function channel(x,z,w,d){
     const x0=px(x),y0=py(z),W=w*size/1310,H=d*size/1310;
     g.save();g.translate(x0,y0);g.scale(W,H);
     g.beginPath();g.moveTo(.075,0);
     for(let i=0;i<10;i++)g.bezierCurveTo(.017-.038*Math.sin(i*3),i/10+.02,.17,i/10+.076,.075,(i+1)/10);
     g.lineTo(.936,1);
     for(let i=9;i>=0;i--)g.bezierCurveTo(.997,i/10+.087,.866+.046*Math.cos(i*4),i/10+.03,.936,i/10);
     g.closePath();g.restore();
     g.fillStyle='#0e5164';g.fill();g.strokeStyle='#40aab6';g.lineWidth=Math.max(1,size*.002);g.stroke();
     g.save();g.clip();
     for(let i=1;i<8;i++){
       const x1=x0+i*W/8;
       g.beginPath();g.moveTo(x1,y0);
       for(let j=1;j<=12;j++){
         const v=H*(j-1)/12;
         g.bezierCurveTo(x1-W*.084,y0+v+H/48,x1+W*.104,y0+v+H/18,x1,y0+v+H/12)
       }
       g.strokeStyle=i%2?'#21748a':'#126377';g.lineWidth=.8;g.stroke()
     }
     g.restore()
   }
   channel(-360,-627,120,1254);
   channel(-121,-109,242,218);
   for(let i=-5;i<=4;i++){
     const sign=i%2?1:-1,z=i*120+60;
     island(-300+sign*24,z-14,15,.93,i);
     island(-300-sign*24,z+19,10,1.23,i+8);
     if(i%2)icon('river',px(-300),py(z-34),'#7adddb',size*.00093)
   }
   for(const [x,z,r] of [[-79,-67,21],[-29,-37,12],[-78,60,17],[-38,28,19],[76,54,24],[35,82,12],[55,-61,22],[86,-26,14]])island(x,z,r,.9,x)
 }
 function districtMap(){
   const left=cx-size*.5,top=cy-size*.5,step=size*120/1310;
   rect(left,top,size,size,'#0a1927',9,'#335269');
   for(let i=-5;i<5;i++)for(let j=-5;j<5;j++){
     const x=px(i*120),y=py(j*120);
     if(i===-3||((i===-1||i===0)&&(j===-1||j===0)))continue;
     const park=i===0&&j===-3||i===-1&&j===3;
     rect(x+step*.086,y+step*.086,step*.828,step*.828,
       park?'#19453f':(i+j)%2?'#182e42':'#172a3b',step*.068);
     if(park)continue;
     for(let k=0;k<3;k++)for(let q=0;q<3;q++){
       const n=Math.sin(73*i-j*5+k*72+q);
       const t=step*(.175+.05*n);
       const fill=n>.74?'#30495b':n<-.85?'#214044':'#263c50';
       if(k!==1||q!==1||n<.36)rect(x+step*(.14+k*.25),y+step*(.15+q*.25),t,step*(.175-.044*n),fill,step*.021)
     }
   }
   waterways();
   g.lineCap='round';g.lineJoin='round';
   for(let layer=0;layer<2;layer++)for(let i=-5;i<=5;i++){
     const col=layer?(i===0?'#7998ac':'#597388'):'#0c1828',w=size*(layer?.0057:.0108);
     line(i*120,-628,i*120,628,col,w);line(-628,i*120,628,i*120,col,w)
   }
   // Bridge parapets separate the expressway from the blue channel below.
   for(let i=-5;i<=5;i++)for(const s of [-1,1]){
     const z=i*120+s*8.3;
     line(-348,z,-252,z,'#7ba9b5',Math.max(1,size*.0018))
   }
   g.setLineDash([size*.008,size*.005]);line(-627,-180,627,-180,'#efbc73',Math.max(1,size*.0028));g.setLineDash([]);
   for(let i=-4;i<=4;i+=2)circle(px(i*120),py(-180),size*.004,'#f6cb85','#35425a',1)
 }
 function course(event){
   const pts=event.points,w=Math.max(2.6,size*.0073);
   function drawRoute(start,color,weight){
     const first=pts[start];g.beginPath();g.moveTo(px(first.x),py(first.z));
     for(let i=start+1;i<pts.length-1;i++){
       const b=pts[i],a=pts[i-1],c=pts[i+1];
       const dx=Math.sign(b.x-a.x),dz=Math.sign(b.z-a.z);
       g.lineTo(px(b.x-16*dx),py(b.z-16*dz));
       g.quadraticCurveTo(px(b.x),py(b.z),px(b.x+16*Math.sign(c.x-b.x)),py(b.z+16*Math.sign(c.z-b.z)))
     }
     g.lineTo(px(pts.at(-1).x),py(pts.at(-1).z));
     g.strokeStyle=color;g.lineWidth=weight;g.stroke()
   }
   const start=r.mode==='free'?0:clamp((r.next||1)-1,0,pts.length-2);
   drawRoute(0,'#0b2032',w*2.25);
   drawRoute(0,'#168485',w*1.45);
   drawRoute(start,cyan,w);
   for(let i=start;i<pts.length-1;i++){
     const a=pts[i],b=pts[i+1];
     if(Math.hypot(a.x-b.x,a.z-b.z)<175)continue;
     g.save();g.translate(px((a.x+b.x)*.5),py((a.z+b.z)*.5));g.rotate(Math.atan2(b.z-a.z,b.x-a.x));
     icon('next',0,0,ink,clamp(w*.128,.41,.91));g.restore()
   }
   const first=pts[0],last=pts.at(-1),loop=first.x===last.x&&first.z===last.z;
   const rad=clamp(size*.016,7,13);
   for(const [pt,tag] of loop?[[first,'S/F']]:[[first,'S'],[last,'F']]){
     const x=px(pt.x),y=py(pt.z);
     if(Math.hypot(px(app.state.x)-x,py(app.state.z)-y)<rad*1.4)continue;
     circle(x,y,rad*(loop?1.25:1),ink,cyan,1.65);
     text(x,y+.2,tag,white,rad*(loop?.98:1.2),'center',900)
   }
 }
 function labels(active){
   const tiny=size<480,sc=clamp(size/695,Math.min(.72,size/238),1.26),large=size>=622;
   const districts=[[-114,-531,'AOBA','青葉'],[-486,64,'SAKURAGI','桜木'],[448,54,'MINATO','港'],[219,538,'BAYSIDE','臨海'],[-174,-62,'KŌSEI','光星']];
   for(const [x,z,name,jp] of districts){
     if(size<255||size<340&&name==='KŌSEI')continue;
     g.shadowColor='#08131d';g.shadowBlur=5;
     text(px(x),py(z),name,'#e6f3fa',clamp(size*.022,8.1,17),'center',900,true);
     if(large)text(px(x),py(z)+sc*15,jp,'#b5cedb',10*sc,'center');
     g.shadowBlur=0
   }
   for(const [id,title,x,z] of places){
     const gate=id==='gate',hot=!active&&hover===id;
     const rad=sc*13.6,h=rad*2;
     const color=gate?amber:hot?white:'#ffcd89';
     const name=size<255?'':tiny&&id==='wheel'?'Wheel':title;
     const fs=clamp(size*.018,9,15);
     font(fs,800,false);
     const tw=Math.ceil(g.measureText(name).width),w=tw+h+(name?10*sc:0);
     // Offset the gate key from the vehicle and start line with a short leader.
     let u=px(x),v=py(z);
     if(gate){
       u=px(123);v=py(297);
       segment(px(x),py(z),px(13),py(215),amber,1.25);
       segment(px(13),py(215),u,v,amber,1.25);
       circle(px(x),py(z),3.8,ink,amber,1.4)
     }
     const flip=u-rad+w>cx+size*.482;
     const tx=flip?u+rad-w:u-rad,ty=v-rad;
     rect(tx,ty,w,h,hot?'#2b4658':'#081827f5',4,hot?amber:gate?'#b68043':'#37586d',1.1);
     icon(id,u,v,color,sc);
     text(flip?tx+sc*6:tx+h+sc,v+.2,name,color,fs,'left',800);
     const pad=clamp((size-210)*.025,.8,4);
     if(!active)link(tx-1.5,ty-pad,w+3,h+2*pad,id)
   }
   g.save();g.translate(px(app.state.x),py(app.state.z));g.rotate(app.state.yaw);
   const a=sc*12;
   circle(0,0,a+2,'#091521',white,1.4);
   g.beginPath();g.moveTo(0,-a);g.lineTo(.72*a,.7*a);g.lineTo(0,.38*a);g.lineTo(-.72*a,.7*a);g.closePath();g.fillStyle=amber;g.fill();g.restore();
   // Compact north indicator and a one-block scale.
   const nx=px(-532),ny=py(-535);
   circle(nx,ny,sc*18,'#071726ed','#6c8596');
   text(nx,ny+sc*4,'N',white,sc*11,'center',900);
   g.beginPath();g.moveTo(nx,ny-14*sc);g.lineTo(nx-4*sc,ny-5*sc);g.lineTo(nx+4*sc,ny-5*sc);g.closePath();g.fillStyle=cyan;g.fill();
   if(size>300){
     const ux=px(-545),uy=py(550),end=px(-425);
     rect(ux-6,uy-19*sc,end-ux+12,25*sc,'#081723e8',3);
     segment(ux,uy,end,uy,white,1.3);
     for(const x of [ux,end])segment(x,uy,x,uy-4*sc,white,1.3);
     text((ux+end)/2,uy-10*sc,'120 m',white,sc*11,'center')
   }
 }
 function brand(x,y,sc){
   g.save();g.translate(x,y);g.scale(sc,sc);
   g.save();g.transform(1,0,-.38,1,0,0);
   for(let j=0;j<3;j++)rect(4+j*6,-7,4.5,14,['#ffbd51','#ff862e','#f55436'][j]);
   g.restore();
   text(26,1,'SHUTO',white,15,'left',900,true);
   text(87,1,'EDENFALL',amber,12,'left',800,true);
   g.restore()
 }
 function details(event){
   return (event.distance/1000).toFixed(2)+' KM   /   '+event.level.toUpperCase()
 }
 function panel(x,y,w,h,event,active){
   const sc=clamp(w/281,.75,1.2),dense=h<472;
   const gap=Math.max(6,w*.036),tw=(w-gap)*.5;
   const bh=clamp(h*.094,30,46),dy=h/(dense?336:532);
   const Y=n=>y+n*dy;
   if(!dense)brand(x,Y(10),sc);
   const heading=Y(dense?17:56);
   text(x,heading,'CITY MAP',white,sc*(dense?27:38),'left',900,true);
   text(x+w,heading+2,'市街図',cyan,sc*14,'right');
   segment(x,Y(dense?40:97),x+w,Y(dense?40:97),'#334a60');
   text(x,Y(dense?61:129),active?'RACE PAUSED':'SELECTED EVENT',cyan,sc*12,'left',800);
   text(x+w,Y(dense?61:129),'0'+(event.index+1)+'  /  0'+r.routes.length,soft,sc*12,'right');
   text(x,Y(dense?89:166),event.name.toUpperCase(),white,sc*(dense?22:28),'left',900,true,w);
   text(x,Y(dense?112:194),details(event),soft,sc*13);
   if(!active){
     const y1=Y(dense?132:223);
     button('next','NEXT','Q',x,y1,tw,bh);
     button('race','RACE','R',x+tw+gap,y1,tw,bh,'accent')
   }
   const rideLocked=!active&&isRideLocked(),locked=active||rideLocked;
   segment(x,Y(dense?181:308),x+w,Y(dense?181:308),'#334a60');
   text(x,Y(dense?201:339),locked?'FAST TRAVEL LOCKED':'FAST TRAVEL',amber,sc*12);
   text(x,Y(dense?223:367),active?'Close the map to resume racing.':rideLocked?'Active ride in progress — fast travel locked.':'Select a street or landmark.',soft,sc*14,'left',500,false,w);
   if(!active)button('home','KŌRYŪ  /  FRONT GATE','HOME',x,Y(dense?240:393),w,bh,'gate');
   button('close','CLOSE MAP','TAB',x,y+h-bh,w,bh)
 }
 function stack(left,top,event,active){
   const room=Math.min(height-size,350),short=room<194;
   const bh=clamp(room*.181,29,44);
   const header=top-(short?30:47);
   if(room>=280)brand(left,top-89,1);
   const rideLocked=!active&&isRideLocked();
   text(left,header,'CITY MAP',white,clamp(size*.058,16,26),'left',900,true);
   text(left+size,header,active?'RACE PAUSED':rideLocked?'FAST TRAVEL LOCKED':size<250?'市街図':'FAST TRAVEL   /   市街図',amber,clamp(size*.029,9,13),'right');
   if(!short)text(left,top-17,active?'Close the map to resume racing.':rideLocked?'Active ride in progress — fast travel locked.':'Tap a street or landmark to travel.',soft,12,'left',500);
   const y=top+size,space=room*.64,bottom=Math.min(y+space*.93-bh,y+space*.29+bh+18);
   text(left,y+space*.15,event.name.toUpperCase(),white,clamp(size*.041,11,20),'left',900,true,size*.54);
   text(left+size,y+space*.15,details(event),cyan,clamp(size*.029,8,14),'right',800,false,size*.43);
   const w=(size-8)*.5;
   if(!active){
     const y1=y+space*.29;
     button('next','NEXT','',left,y1,w,bh);
     button('race','RACE','',left+w+8,y1,w,bh,'accent');
     button('home',w>158?'KŌRYŪ  /  FRONT GATE':'KŌRYŪ','',left,bottom,w,bh,'gate')
   }
   button('close','CLOSE','',active?left:left+w+8,active?y+space*.29:bottom,active?size:w,bh)
 }
 function drawMarkers(active){
   if(!markerModel||markerModel.ok!==true||!markerModel.markers)return;
   const markers=markerModel.markers.markers;
   for(const mk of markers){
     const u=px(mk.x),v=py(mk.z);
     if(mk.kind==='VEHICLE'){
       const rad=mk.playerSeat?6.2:mk.selected?5.8:mk.role==='T'?4.6:3.6;
       const fill=mk.role==='T'?amber:'#7f9cb2';
       if(mk.playerSeat)circle(u,v,rad+1,amber,ink,2);
       else circle(u,v,rad,fill,mk.selected?white:(mk.activeRideTaxi?'#7dffb2':'#0b1928'),mk.selected?2:1.4);
       if(mk.activeRideTaxi&&!mk.selected&&!mk.playerSeat)circle(u,v,rad+2.5,null,'#7dffb2',1.4);
       if(size>430&&!active){font(clamp(size*.015,8.5,12),900,false);g.fillStyle=ink;g.textAlign='center';g.textBaseline='middle';g.fillText(mk.role,u,v+.4)}
       const hit=rad+3;
       link(u-hit,v-hit,hit*2,hit*2,`fleet-select:${mk.vehicleId}`);
     }else if(mk.kind==='PASSENGER'){
       const rad=5;
       const col=mk.shortLabel==='P'?'#58f5e9':mk.shortLabel==='S'?'#ffb34e':mk.shortLabel==='D'?'#7dffb2':white;
       circle(u,v,rad+2,ink,col,1.8);
       font(clamp(size*.016,9,12),900,false);g.fillStyle=col;g.textAlign='center';g.textBaseline='middle';g.fillText(mk.shortLabel||'?',u,v+.4);
       if(mk.taxiId)link(u-rad-2,v-rad-2,(rad+2)*2,(rad+2)*2,`fleet-select:${mk.taxiId}`);
     }
   }
 }
 function draw(){
   if(canvas.hidden)return;
   if(!markerModel)refreshMarkers();
   links=[];width=innerWidth;height=innerHeight;
   const dpr=Math.min(2,devicePixelRatio||1);
   if(canvas.width!==Math.round(width*dpr)||canvas.height!==Math.round(height*dpr)){
     canvas.width=Math.round(width*dpr);canvas.height=Math.round(height*dpr)
   }
   g.setTransform(dpr,0,0,dpr,0,0);g.clearRect(0,0,width,height);
   const fade=g.createLinearGradient(0,0,width,height);
   fade.addColorStop(0,'#0b1a29dd');fade.addColorStop(.5,'#03101b99');fade.addColorStop(1,'#091928cc');
   g.fillStyle=fade;g.fillRect(0,0,width,height);
   const split=width>=760&&width>=height*.91||width>=392&&width>=height*1.07;
   const active=r.mode!=='free',event=r.routes[active?r.index:p.route];
   if(split){
     const side=clamp(width*.255,width<464?169:190,317),gap=clamp(width*.05,19,77);
     const margin=Math.min(width*.036,clamp(height*.063,12,60));
     size=Math.min(width-side-gap-2*margin,height-2*margin,1040);
     const start=(width-size-side-gap)*.5;
     cx=start+side+gap+size*.5;cy=height*.5;
     const h=Math.min(height-27,Math.max(318,Math.min(610,size*.91)));
     panel(start,cy-h*.5,side,h,event,active)
   }else{
     size=Math.max(110,Math.min(width-26,height-Math.min(224,Math.max(166,height*.35))));
     cx=width*.5;cy=height*.5-Math.min(height-size,350)*.14;
     stack(cx-size*.5,cy-size*.5,event,active)
   }
   districtMap();course(event);labels(active);drawMarkers(active)
 }
 function close(){canvas.hidden=true;hover='';app.pause(false)}
 function execute(action){
   if(action==='close'){close();return}
   if(typeof action==='string'&&action.startsWith('fleet-select:')){selectFleet(action.slice('fleet-select:'.length));return}
   if(r.mode!=='free')return;
   if(action==='next'){app.action('route');draw();return}
   if(action==='race'){close();app.action('race');return}
   const item=places.find(([id])=>id===action);
   if(!item&&action!=='home')return;
   if(isRideLocked()){lastRefusal={action,reason:'ACTIVE_RIDE_LOCK'};app.notice?.('FAST TRAVEL LOCKED');return}
   close();
   if(action==='home'||action==='gate'){app.action('home');return}
   const [x,z,yaw]=item[4];
   travel({x,z,yaw})
 }
 const target=(x,y)=>{for(let i=links.length-1;i>=0;i--){const a=links[i];if(x>=a.x&&x<=a.x+a.w&&y>=a.y&&y<=a.y+a.h)return a}return undefined};
 canvas.addEventListener('pointermove',e=>{
   const over=target(e.clientX,e.clientY)?.action||'';
   if(over!==hover){hover=over;canvas.style.cursor=hover?'pointer':'crosshair';draw()}
 });
 canvas.addEventListener('pointerdown',e=>{
   e.preventDefault();e.stopPropagation();
   const x=e.clientX,y=e.clientY,hit=target(x,y);
   if(hit){execute(hit.action);return}
   if(r.mode!=='free'||Math.max(Math.abs(x-cx),Math.abs(y-cy))>size*.5){close();return}
   if(isRideLocked()){lastRefusal={action:'map-travel',reason:'ACTIVE_RIDE_LOCK'};app.notice?.('FAST TRAVEL LOCKED');return}
   const X=(x-cx)*1310/size,Z=(y-cy)*1310/size;
   const limit=a=>clamp(a,-600,600),nearest=a=>limit(Math.round(a/120)*120);
   const xx=nearest(X),zz=nearest(Z),north=Math.abs(xx-X)<Math.abs(zz-Z),sign=(north?Z:-X)>-540?1:-1;
   close();
   travel(north?{x:xx-2.5*sign,z:limit(Z),yaw:sign>0?0:Math.PI}:{x:limit(X),z:zz-2.5*sign,yaw:Math.PI/2*sign})
 });
 addEventListener('resize',draw);
 function stats(){
   const lockReason=r.mode!=='free'?'RACE_ACTIVE':(isRideLocked()?'ACTIVE_RIDE':null);
   const layer=markerModel&&markerModel.ok===true&&markerModel.markers?markerModel.markers:null;
   const markerLinks=links.filter(l=>typeof l.action==='string'&&l.action.startsWith('fleet-select:')).map(l=>Object.freeze({
     action:l.action,
     vehicleId:l.action.slice('fleet-select:'.length),
     x:Math.round(l.x),y:Math.round(l.y),w:Math.round(l.w),h:Math.round(l.h),
   }));
   return Object.freeze({
     version:'347-atlas-markers-v1',
     open:!canvas.hidden,
     locked:lockReason!==null,
     lockReason,
     lastRefusal:lastRefusal?{...lastRefusal}:null,
     markerCount:layer?layer.markerCount:0,
     vehicleMarkerCount:layer?layer.vehicleMarkerCount:0,
     passengerMarkerCount:layer?layer.passengerMarkerCount:0,
     omissions:layer?layer.omissions.length:0,
     markerLinks,
   });
 }
 return {
   get open(){return !canvas.hidden},
   toggle(){
     if(!canvas.hidden){close();return}
     lastRefusal=null;
     app.pause(true);document.getElementById('pause').hidden=true;
     refreshMarkers();
     canvas.hidden=false;canvas.style.cursor='crosshair';draw()
   },
   key(k){
     if(['Escape','Tab','KeyP'].includes(k))close();
     else if(r.mode==='free')execute(({KeyQ:'next',KeyR:'race',Home:'home'})[k])
   },
   stats
 };
};
