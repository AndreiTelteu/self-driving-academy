
/* SHUTO / EDENFALL | instruments, navigation, stage results and pit lane */
/**
 * 2D HUD overlay: instruments, minimap, stage timer, results and pause menu.
 *
 * Responsibility: paint the entire 2D layer for free roam, races and menus.
 * Invariants: canvas backing store follows devicePixelRatio while layout uses
 *   the scaled W/H set by resize(); DOM ids come from index.html; no THREE.
 * Contract: createHud(app) -> {resize, draw, panel, key}; app supplies params,
 *   options, race, state, ui, autopilot, data(), action() and pause(), plus the
 *   optional passenger read model handle `passengers` (PBI 319).
 */
const tau=Math.PI*2,rad=Math.PI/180,abs=Math.abs,min=Math.min,max=Math.max,floor=Math.floor;
const amber='#ffb34e',cyan='#58f5e9',white='#fff',dim='#c6d3df',dark='#0c1725';
const $=id=>document.getElementById(id);
function timer(t){
 let ms=Math.round(max(0,t)*1000);
 return Math.floor(ms/60000).toString().padStart(2,'0')+':'+(Math.floor(ms/1000)%60).toString().padStart(2,'0')+'.'+(ms%1000).toString().padStart(3,'0');
}
function district(x,z){
 if(max(abs(x),abs(z))<115)return ['EDEN FALLS','水庭'];
 if(abs(x+300)<85)return ['SHIO RIVER','潮川'];
 if(max(abs(x),abs(z))<180)return ['KŌSEI','光星'];
 if(abs(x)>abs(z))return x>0?['MINATO','港']:['SAKURAGI','桜木'];
 return z<0?['AOBA','青葉']:['BAYSIDE','臨海'];
}
export function createHud(app, options = {}){
 const taxiHud = options && options.taxiHud ? options.taxiHud : app.taxiHud || null;
 const cv=$('hud'),g=cv.getContext('2d'),{params:p,options:o,race:r}=app;
 let W,H,scale,touch,portrait,sel=0,rows=[],last='free',lastTaxiHud=null;
 function resize(){
  touch=matchMedia('(pointer:coarse)').matches;portrait=innerWidth<innerHeight;
  const dpr=Math.min(2,devicePixelRatio||1);
  cv.width=Math.round(innerWidth*dpr);cv.height=Math.round(innerHeight*dpr);
  scale=dpr*max(.58,min(innerWidth/1480,innerHeight/850,1.7));
  if(portrait)scale=dpr*min(innerWidth/645,1.25);
  W=cv.width/scale;H=cv.height/scale;g.setTransform(scale,0,0,scale,0,0);
 }
 function text(s,x,y,sz,bold=700,col=white,align='left',italic=false,tracking=0,family='Arial'){
  g.font=(italic?'italic ':'')+bold+' '+sz+'px '+family+', sans-serif';g.textBaseline='middle';g.textAlign=align;g.fillStyle=col;
  if('letterSpacing'in g)g.letterSpacing=tracking+'px';g.fillText(s,x,y);
  if('letterSpacing'in g)g.letterSpacing='0px';
 }
 function poly(c,...points){g.beginPath();g.moveTo(points[0],points[1]);for(let i=2;i<points.length;i+=2)g.lineTo(points[i],points[i+1]);g.closePath();g.fillStyle=c;g.fill()}
 function circle(x,y,rad,fill,outline,w=1){g.beginPath();g.arc(x,y,rad,0,tau);if(fill){g.fillStyle=fill;g.fill()}if(outline){g.strokeStyle=outline;g.lineWidth=w;g.stroke()}}
 function line(x1,y1,x2,y2,col,w){g.beginPath();g.moveTo(x1,y1);g.lineTo(x2,y2);g.strokeStyle=col;g.lineWidth=w;g.stroke()}
 function arc(x,y,size,a,b,col,w){g.beginPath();g.arc(x,y,size,a*rad,b*rad);g.strokeStyle=col;g.lineWidth=w;g.stroke()}
 function key(name,x,y,w=25,accent=false){
  g.beginPath();g.roundRect(x,y-10,w,20,3);
  g.fillStyle=accent?amber:'rgba(12,21,33,.67)';g.fill();
  if(!accent){g.lineWidth=1;g.strokeStyle='#cad8eb99';g.stroke()}
  text(name,x+w/2,y+.4,11,900,accent?dark:white,'center');
 }
 function shade(x,y,w,h,a){
  g.save();g.translate(x,y);g.scale(w,h);const k=g.createRadialGradient(0,0,0,0,0,1);
  k.addColorStop(0,'rgba(4,10,18,'+a+')');k.addColorStop(.54,'rgba(4,10,18,'+a*.65+')');k.addColorStop(1,'rgba(4,10,18,0)');
  g.fillStyle=k;g.fillRect(-1,-1,2,2);g.restore();
 }
 function brand(x,y){
  g.save();g.translate(x,y);g.transform(1,0,-.38,1,0,0);
  for(let j=0;j<3;j++){g.fillStyle=[amber,'#ff862e','#fd522c'][j];g.fillRect(j*9,-10,6.3,20)}
  g.scale(1.13,1);text('SHUTO',28,1,24,900,white,'left',false,-1,'Arial Black');
  text('EDENFALL',130,1.5,14,800,cyan,'left',false,1.8);g.restore();
 }
 function weather(x,y,rain){
  g.save();g.translate(x,y);g.lineWidth=1.9;g.strokeStyle=white;g.lineJoin='round';
  if(rain>.075){
   g.beginPath();g.moveTo(-8,2);g.bezierCurveTo(-17,2,-15,-8,-8,-8);g.bezierCurveTo(-5,-19,8,-16,8,-8);g.bezierCurveTo(17,-8,17,2,10,2);g.closePath();g.stroke();
   for(let i=-1;i<=1;i++)line(i*6+1,5,i*6-1,9,'#b6e7ff',1.7)
  }else{
   g.beginPath();g.arc(0,-1,11,-.37,4.44);g.bezierCurveTo(-6,-2,3,2,10,-5);g.stroke()
  }
  g.restore();
 }
 function instruments(x,y,state){
  const speed=Math.round(abs(state.speed)*3.6),rpm=state.rpm,limit=p.vehicle?7700:8400;
  const charge=min(1,rpm/limit),red=charge>.93?'#ff664d':amber;
  g.save();g.translate(x,y);
  shade(10,15,199,156,.69);
  const a=158,b=392;
  arc(0,0,104,a,b,'#e2f0ff58',1.1);
  arc(0,0,97,a,b,'#0d172782',8);
  for(let j=0;j<54;j++){
   const f=j/54;
   arc(0,0,97,a+f*(b-a),a+(f+.0144)*(b-a),f<charge?red:f>=.87?'#fa574b':'#ebf2ff65',7.8);
  }
  for(let i=0;i<=9;i++){
   const angle=(a+(b-a)*i/9)*rad,xx=Math.cos(angle),yy=Math.sin(angle);
   line(85*xx,85*yy,90*xx,90*yy,i>=8?'#ff6452':white,1.6);
   text(i+'',77*xx,77*yy,10,800,i>=8?'#ff8876':'#ddeaf7','center',true);
  }
  let u=(a+(b-a)*charge)*rad;
  line(Math.cos(u)*87,Math.sin(u)*87,Math.cos(u)*110,Math.sin(u)*110,white,2.9);
  g.save();g.transform(1,0,-.17,1,0,0);
  const display=String(speed).padStart(3,'0');
  for(let i=0;i<3;i++)text(display[i],-38+i*38,0,67,900,i<3-String(speed).length?'#ffffff38':white,'center',false,-2,'Arial');
  g.restore();
  text('KM/H',-16,43,12,800,dim,'center',true,1.4);
  poly(red,15,30,47,30,41,56,9,56);
  text(state.gear<0?'R':String(state.gear||'N'),28,44,20,900,dark,'center',true);
  text(o.vehicle[p.vehicle].toUpperCase(),-1,79,12,800,white,'center',true,2.1);
  g.restore();
 }
 function map(x,y,s,ui,active){
  const R=89,px=.627,cy=17;
  g.save();g.translate(x,y);shade(0,0,153,140,.54);circle(0,0,R+3,'#0c1521bb','#e5f1ff8a',1.2);
  g.save();g.beginPath();g.arc(0,0,R,0,tau);g.clip();
  g.fillStyle='#081423ce';g.fillRect(-R,-R,R*2,R*2);g.translate(0,cy);g.rotate(-ui.camYaw);
  g.scale(px,px);g.translate(-s.x,-s.z);
  const X=Math.round(s.x/120),Z=Math.round(s.z/120);
  for(let i=X-2;i<=X+2;i++)for(let j=Z-2;j<=Z+2;j++){
   if(i<-6||i>5||j<-6||j>5)continue;
   let x=i*120+13,z=j*120+13;
   const water=i===-3&&j>=-5&&j<5||(i===0||i===-1)&&(j===-1||j===0);
   g.fillStyle=water?'#17404d':i===0&&j===-3?'#294d48':'#1c2d40';
   g.beginPath();g.roundRect(x,z,94,94,7);g.fill();
   if(water){
    g.beginPath();g.arc(x+41,z+47,22,0,tau);g.fillStyle='#206158';g.fill();
    g.beginPath();g.arc(x+54,z+41,14,0,tau);g.fill();
    continue;
   }
   g.fillStyle='#78899a26';
   for(let t=0;t<3;t++)for(let k=0;k<3;k++){
    if(i===0&&j===-3||t===1&&k===1)continue;
    const w=Math.cos(135*i-j+t*5+k*8)*4;
    g.fillRect(x+5+29*k,z+5+29*t,23+w,22-w);
   }
  }
  for(let pass=0;pass<=1;pass++){
   let w=pass?10:16,col=pass?'#a9bcc5':'#627489';
   for(let i=-5;i<=5;i++){
    if(abs(i-X)<=2)line(i*120,-635,i*120,635,col,w);
    if(abs(i-Z)<=2)line(-635,i*120,635,i*120,col,w);
   }
  }
  if(active){
   const P=r.routes[r.index].points;g.lineJoin='round';g.lineCap='round';
   for(let pass=0;pass<=1;pass++){
    g.beginPath();
    for(let i=max(0,r.next-1);i<P.length;i++)g.lineTo(P[i].x,P[i].z);
    g.strokeStyle=pass?cyan:'#086d78';g.lineWidth=pass?7:12;g.stroke();
   }
   const target=P[r.next];circle(target.x,target.z,7,cyan,dark,2);
  }
  const markerLayer=lastTaxiHud&&lastTaxiHud.ok===true&&lastTaxiHud.markers?lastTaxiHud.markers.markers:null;
  if(markerLayer&&markerLayer.length){
   for(const mk of markerLayer){
    if(mk.kind!=='VEHICLE')continue;
    if(abs(mk.x-s.x)>=190||abs(mk.z-s.z)>=190)continue;
    if(mk.playerSeat)circle(mk.x,mk.z,4.6,amber,dark,1.2);
    else if(mk.role==='T')circle(mk.x,mk.z,3.2,amber,mk.selected?white:null,mk.selected?1.2:0);
    else circle(mk.x,mk.z,2.5,mk.selected?white:'#647b90',mk.activeRideTaxi?'#ffd28c':null,mk.activeRideTaxi?0.9:0);
    if(mk.selected&&!mk.playerSeat)circle(mk.x,mk.z,5.2,null,white,1.1);
   }
   for(const mk of markerLayer){
    if(mk.kind!=='PASSENGER')continue;
    if(abs(mk.x-s.x)>=190||abs(mk.z-s.z)>=190)continue;
    const col=mk.shortLabel==='P'?'#58f5e9':mk.shortLabel==='S'?'#ffb34e':mk.shortLabel==='D'?'#7dffb2':'#fff';
    circle(mk.x,mk.z,4.4,col,dark,1.15);
   }
  }else{
   for(const car of ui.vehicles)if(abs(car.x-s.x)<173&&abs(car.z-s.z)<173)circle(car.x,car.z,2.8,'#344758');
  }
  if(active)for(const a of r.ai)if(a.active)circle(a.x,a.z,5.7,'#ff5368',white,1.4);
  g.restore();
  g.save();g.translate(0,cy);g.rotate(s.yaw-ui.camYaw);
  poly(dark,0,-17,12,11,0,7,-12,11);poly(white,0,-14,10,9,0,5,-10,9);poly(amber,0,-10,7,6,0,3,-7,6);g.restore();
  const nx=-Math.sin(ui.camYaw)*(R+2),ny=-Math.cos(ui.camYaw)*(R+2);
  circle(nx,ny,10,dark,'#cddbe6',1);text('N',nx,ny,10,800,white,'center');
  const [en,jp]=district(s.x,s.z);
  text(en+'  /  '+jp,1,113,12,800,white,'center',false,1.35,'Segoe UI');
  g.restore();
 }
 function flag(x,y,col){
   g.save();g.translate(x,y);g.transform(1,0,-.22,1,0,0);g.fillStyle=col;
   for(let j=0;j<4;j++)for(let i=0;i<5;i++)if(!((i+j)%2))g.fillRect(i*4,j*4,4.1,4.1);
   g.fillRect(-2,0,2,21);g.restore()
 }
 function draw(){
  g.clearRect(0,0,W,H);
  if(!p.hud||app.cinema||app.studio)return;
  lastTaxiHud=taxiHud?taxiHud.readForHud():null;
  const s=app.state,ui=app.ui,active=r.mode!=='free',route=r.routes[active?r.index:p.route];
  const safe=touch?125:0;
  shade(53,0,437,217,.86);shade(W-34,0,362,154,.73);
  const m=portrait?25:42,my=portrait?36:42;
  brand(m,my);
  if(!active){
   flag(m+2,my+38,amber);
   text(route.name.toUpperCase(),m+32,my+47,18,900,white,'left',true,.1);
   text((route.distance/1000).toFixed(2)+' KM',m+33,my+69,11.5,800,dim,'left',false,1.1);
   if(!touch){key('R',m+119,my+69,21,true);text('RACE',m+147,my+69,11.5,800,white);
    key('Q',m+191,my+69,21);text('NEXT',m+219,my+69,11.5,800,white)}
  }else{
    text(route.name.toUpperCase(),m,my+41,19,900,white,'left',true,.45);
    if(r.demo)text(app.autopilot?'SHOWRUN':'UNRANKED',m+234,my+41,10,800,amber,'right',true,1);
    text(timer(r.time),m,my+70,22,800,white,'left',true,0,'Consolas');
    text(Math.floor(r.progress*100)+'%',m+232,my+70,16,800,cyan,'right',true);
    line(m,my+91,m+232,my+91,'#ffffff50',3);line(m,my+91,m+232*r.progress,my+91,cyan,3);
  }
  const right=W-m-(touch?74:0);
  if(active){
    text('POS',right-93,my,12,900,cyan,'right',true,1.5);
    text(''+r.rank,right-48,my+3,49,900,white,'right',true);
    text('/ 4',right,my+9,23,900,dim,'right',true);
    text('GATE  '+r.next+' / '+(route.points.length-1),right,my+43,13,800,white,'right',true,1.3);
    if(r.mode==='racing'&&r.time>.85){
     const yy=portrait?178:56;
     const msg=r.wrongWay?'WRONG WAY':r.offRoute?'OFF ROUTE':null;
     if(msg){
       shade(W/2,yy,173,54,.87);text(msg+'    [B] RESET',W/2,yy,18,900,amber,'center',true);
     }else{
       const arrow=r.turn>0?'↱':r.turn<0?'↰':'↑';
       shade(W/2,yy,137,67,.79);
       text(arrow,W/2-50,yy-4,39,800,cyan,'center',false,0,'Segoe UI Symbol');
       text(Math.round(r.toGate)+' m',W/2+17,yy-4,23,900,white,'center',true);
       text(r.next===route.points.length-1?'FINISH':r.turn?'TURN':'STRAIGHT',W/2+17,yy+17,10,800,cyan,'center',false,1.5);
     }
    }
  }else{
    const weatherLabel=ui.rain>.69?'HEAVY RAIN':ui.rain>.075?'LIGHT RAIN':'CLEAR';
    text('FREE DRIVE',right,my,16,900,white,'right',true,1.15);
    text(weatherLabel,right,my+23,11.5,800,dim,'right',false,1.5);
    weather(right-146,my+13,ui.rain);
    if(ui.points)text(ui.points.toLocaleString('en-US')+'  DRIFT PTS',right,my+48,12,900,amber,'right',true,1);
  }
  const passenger=app.passengers?.frame?.();
  if(passenger&&passenger.phase&&passenger.phase!=='NONE'){
    const label='PASSENGER  '+passenger.phase+'  OCC '+passenger.occupancy+'  ['+(passenger.markerSummary||'-')+']';
    shade(W/2,32,232,38,.62);
    text(label,W/2,32,12,800,white,'center',false,1.15);
  }
  if(lastTaxiHud){
    const stripW=min(max(300,W-48),560);
    if(lastTaxiHud.ok===true){
      const modeLine=lastTaxiHud.modeText+'  ·  '+lastTaxiHud.seatText+'  ·  '+lastTaxiHud.serviceText;
      const rideLine=lastTaxiHud.ride?lastTaxiHud.rideText+'  ·  '+lastTaxiHud.passengerText:lastTaxiHud.rideText+'  ·  '+lastTaxiHud.passengerText;
      shade(W/2,79,stripW,58,.6);
      text(modeLine,W/2,66,11,800,white,'center',false,.45);
      text(rideLine,W/2,83,10.5,800,lastTaxiHud.mode==='AUTO'?'#c6d3df':amber,'center',false,.25);
      if(lastTaxiHud.ride&&lastTaxiHud.ride.eta){
        const etaLine=lastTaxiHud.etaText+(lastTaxiHud.ride.stage?'  ·  '+(lastTaxiHud.ride.stage==='PICKUP'?'PICKUP':'DROPOFF'):'');
        text(etaLine,W/2,97,10.5,800,lastTaxiHud.ride.eta.state==='UNAVAILABLE'?'#ffb34e':'#58f5e9','center',false,.35);
      }else{
        text(lastTaxiHud.etaText,W/2,97,10.5,800,'#c6d3df','center',false,.35);
      }
    }else{
      shade(W/2,79,stripW,42,.6);
      text('HUD '+lastTaxiHud.code+' ['+lastTaxiHud.reason+']',W/2,79,11,800,amber,'center',false,.4);
    }
  }
  if(p.fps){
    const a=app.data(),x=W-m,y=my+101;
    shade(x-80,y+11,164,45,.85);
    text(ui.fps+' FPS    P99 '+(a.p99?a.p99.toFixed(1):'…')+' ms',x,y,14,700,white,'right',false,0,'Consolas');
    text(a.width+' × '+a.height+'   '+a.mode,x,y+20,13,700,cyan,'right',false,0,'Consolas');
  }
  const bottom=H-(portrait?159:147)-safe;
  map(m+91,bottom,s,ui,active);instruments(W-m-108,bottom+26,s);
  if(!touch&&W>980&&!active&&abs(s.speed)<1.7){
   const y=H-38;
   shade(W/2,H,403,110,.64);
   const hints=[['WASD','DRIVE',48,106],['SPACE','DRIFT',49,106],['C','CAMERA',23,96],['G','CAR',23,74],['J','FLIGHT',21,78],['TAB','MAP',36,86],['ESC','MENU',36,88]];
   let x=W/2-318;
   for(const [k,label,w,gap] of hints){key(k,x,y,w);text(label,x+w+7,y,11,800,white);x+=gap}
  }
  if(active&&r.time<.85&&r.mode!=='finish'){
    const go=r.mode==='racing',n=go?'GO':String(Math.ceil(-r.time));
    shade(W/2,H*.284,138,100,.62);text(n,W/2,H*.287,78,900,go?cyan:white,'center',true,-4,'Arial Black');
  }else if(r.mode==='finish'){
    shade(W/2,H*.35,470,216,.94);
    const rank=['','1ST','2ND','3RD','4TH'][r.rank];
    text(rank+' PLACE',W/2,H*.30,64,900,white,'center',true,-2,'Arial Black');
    text(timer(r.time)+(r.demo?'   EXHIBITION':r.isPB?'   NEW BEST':'   BEST '+timer(r.best)),W/2,H*.30+55,21,900,cyan,'center',true,1);
    text(touch?'OPEN MENU TO RACE AGAIN':'R    START '+r.routes[p.route].name.toUpperCase()+'       Q    NEXT       X    FREE DRIVE',W/2,H*.30+96,13,800,white,'center',false,1);
  }else if(ui.combo>3){
    text('DRIFT  '+floor(ui.combo),W/2,H*.21,25,900,amber,'center',true);
  }else if(ui.toastTime>0){
    g.save();g.globalAlpha=min(1,ui.toastTime*3);shade(W/2,H*.215,163,45,.73);text(ui.toast,W/2,H*.215,18,900,white,'center',true,1.5);g.restore();
  }
  last=r.mode;
 }
 function panel(){
   $('pause').hidden=!p.paused;
   if(!p.paused){sel=0;return}
   const odiv=$('options');odiv.replaceChildren();
   rows=[['resume','RESUME','Esc'],['atlas','CITY MAP','Tab'],['route','EVENT',r.routes[p.route].name+'   /   '+r.routes[p.route].level],
    ['race','START RACE','R'],['demo','WATCH SHOWRUN','Y'],['tour','CITY FLIGHT','J'],...(touch?[]:[['photo','PHOTO STUDIO','I']]),...(r.mode==='free'?[]:[['free','LEAVE EVENT','X']]),
    ['vehicle','CAR',o.vehicle[p.vehicle]],['color','PAINT',o.color[p.color]],['cam','CAMERA',o.cam[p.cam]],
    ['light','SKY',o.light[p.light]],['weather','WEATHER',o.weather[p.weather]],['quality','GRAPHICS',o.quality[p.quality]],
    ['muted','AUDIO',p.muted?'Off':'On'],['hud','HUD',p.hud?'On':'Off'],['settings','SETTINGS','O'],['learning','LEARNING / PROFILE','F2'],['missions','MISSIONS / PROGRESS','F4'],['fleet','FLEET / RIDES','N'],
    ['save-game','SAVE GAME TO FILE',''],['load-game','LOAD GAME FROM FILE',''],['profile-export','EXPORT PROFILE',''],['profile-import','IMPORT PROFILE',''],
    ['reset','BACK ON ROAD','B'],['fullscreen','FULL SCREEN','F']];
   sel=min(sel,rows.length-1);
   for(const [i,row] of rows.entries()){
    let [cmd,name,val]=row,b=document.createElement('button'),v=document.createElement('b');
    b.setAttribute('type','button');
    b.textContent=name;v.textContent=val;b.appendChild(v);b.className=i===sel?'sel':'';
    b.onpointerenter=()=>{sel=i;highlight(false)};b.onclick=()=>{sel=i;app.action(cmd)};
    odiv.appendChild(b);
   }
   const best=r.routes[p.route].best;
   $('help').textContent=(best?'Best '+timer(best)+' · ':'')+(touch?'Tap a setting to cycle. Hold BRK to reverse.':'WASD / Arrows to drive · Hold S to reverse · Space to drift · Shift to look back · Drag to orbit · I photo · Home dragon · L sky · J city flight · Q event · G car · V paint · T weather · C camera · H HUD · M mute · F3 FPS');
 }
 function highlight(scroll=true){
   const bs=$('options').children;
   for(let i=0;i<bs.length;i++)bs[i].className=i===sel?'sel':'';
   if(scroll)bs[sel]?.scrollIntoView({block:'nearest'});
 }
 function menuKey(k){
  if(k==='Escape')return app.pause(false);
  if(k==='KeyO')return app.action('settings');
  if(k==='F2')return app.action('learning');
  if(k==='F4')return app.action('missions');
  if(k==='KeyN')return app.action('fleet');
  if(k==='ArrowDown'||k==='KeyS'||k==='Tab')sel=(sel+1)%rows.length;
  else if(k==='ArrowUp'||k==='KeyW')sel=(sel+rows.length-1)%rows.length;
  else if(['ArrowLeft','ArrowRight','Enter','Space','KeyA','KeyD'].includes(k)){
   const cmd=rows[sel][0];
   if(['Enter','Space'].includes(k)||o[cmd]||['route','muted','hud','save-game','load-game','profile-export','profile-import'].includes(cmd))app.action(cmd,k==='ArrowLeft'||k==='KeyA'?-1:1);
  }
  highlight();
 }
 resize();return {resize,draw,panel,key:menuKey}
};
