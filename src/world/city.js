/**
 * Retail fabric: shop interiors, curtain walls and luminous signage for the
 * Blender arcologies, baked into one procedural 4096px atlas.
 *
 * Side effect during construction (order matters: city -> arcology -> biome):
 * fills `runtime.city.atlas` for world/arcology.js and appends the shop-roof
 * `runtime.city.gardens` and `runtime.city.sites` plot lists it consumes.
 *
 * Exports `createCity(scene)` -> `{ group, update(dt, time, camera, wet) }`.
 */
import { THREE } from '../core/three.js';
import { runtime } from '../core/runtime.js';

/* SHUTO | retail fabric around the Blender arcologies. Shop interiors, curtain walls, and luminous signage share a custom procedural atlas. */
'use strict';
const T=THREE, tau=Math.PI*2;
let seed;
function r(){ seed=Math.imul(1664525,seed)+1013904223|0; return (seed>>>0)/4294967296 }
const rr=(a,b)=>a+(b-a)*r(), ii=n=>(r()*n)|0,pick=a=>a[ii(a.length)],clip=(n,min,max)=>Math.max(min,Math.min(max,n));
function buildAtlas(){
 const cv=document.createElement('canvas');cv.width=cv.height=4096;
 const g=cv.getContext('2d',{alpha:false});
 const rect=(x,y,w,h,c)=>{g.fillStyle=c;g.fillRect(x,y,w,h)};
 function grad(x,y,w,h,...colors){let k=g.createLinearGradient(x,y,x+w,y+h);
   colors.forEach((c,i)=>k.addColorStop(i/(colors.length-1),c));return k}
 function line(x,y,X,Y,c='#fff',w=1){g.strokeStyle=c;g.lineWidth=w;g.beginPath();g.moveTo(x,y);g.lineTo(X,Y);g.stroke()}
 function disc(x,y,w,h,c){g.beginPath();g.ellipse(x,y,w,h,0,0,tau);g.fillStyle=c;g.fill()}
 function poly(c,...p){g.beginPath();g.moveTo(p[0],p[1]);for(let i=2;i<p.length;i+=2)g.lineTo(p[i],p[i+1]);g.closePath();g.fillStyle=c;g.fill()}
 const gothic='"Yu Gothic","YuGothic", "MS Gothic","Meiryo","Noto Sans CJK JP","Hiragino Sans",sans-serif',brush='"Yu Mincho","MS Mincho","Noto Serif CJK JP","Hiragino Mincho ProN","Times New Roman",serif';
 function text(s,x,y,w,h,c='#fff',font=gothic,wt=900){
   g.save();g.translate(x,y);g.font=wt+' 100px '+font;g.textAlign='center';g.textBaseline='middle';
   let m=g.measureText(s);g.scale(w/Math.max(1,m.width),h/100);g.fillStyle=c;g.fillText(s,0,3);g.restore()
 }
 function tile(x,y,w,h,fn){g.save();g.translate(x,y);g.beginPath();g.rect(0,0,w,h);g.clip();fn();g.restore()}
 const steel=['#637381','#415568','#434857','#707a80','#657387','#83939a','#565967','#798081','#727478','#63616b','#4d5059','#767985','#696870','#929398','#666269','#656572'];
 // Each 16-bay facade texture contains real room silhouettes, blinds and mullions.
 function bay(n,j){
   const curtain=n<6, dwelling=n>=11;
   const frame=curtain?2:n<9?7:14,t=curtain?5:dwelling?17:9,b=curtain?97:dwelling?98:90,w=128-frame*2;
   const edge=steel[n],room=pick(['#aeb8cb','#dedfc6','#c1d5dc','#98bccb','#b0cddb','#e8d7bf','#ead0aa',...(dwelling?['#e9bb80','#f6d7a6','#e6ceaf']:[])]);
   const light=(j===0||j===6||r()<(curtain?.47:dwelling?.32:.53));
   rect(0,0,128,128,edge);
   rect(0,0,128,t+2,grad(0,0,0,t+2,'#182231ae','#1b233a44','#bcc8dd24'));
   rect(frame-3,t-3,w+6,b-t+8,'#131929');
   rect(frame,t,w,b-t,light?grad(0,t,0,b-t,'#9296a3',room,room,'#6b7274'):grad(0,t,0,b-t,'#11192b','#49596d','#303d4b','#1a2133'));
   if(light){
     poly('#17213655',frame,t,128-frame,t,99,38,26,38);
     for(let m=0;m<2;m++)rect(frame+3+m*w*.5,t+5,w*.37,3,'#fffee4');
     rect(27,32,65,2,'#fffce1b8');line(12,18,39,39,'#22314588');line(114,18,89,39,'#22314588');
     if(r()<.6)rect(20+ii(82),22,5+ii(12),74,'#13192d77');
     for(let k=0;k<7;k++){
       let y=b-7-ii(23); rect(frame+ii(w-10),y,ii(17)+4,b-y,'#111724ab')
     }
     if(r()<.6){
       let x=28+ii(70);disc(x,b-35,4,5,'#121629ba');disc(x,b-25,7,10,'#172335bc')
     }
   }
   if((dwelling&&r()<.7)||r()<.19)rect(frame,t,w*rr(.1,.7),b-t,light?'#22233366':'#26334f98');
   if(r()<.67){let h=t+ii(73);for(let y=t;y<h;y+=3)rect(frame,y,w,1.8,'#2734407f')}
   if(!dwelling){rect(frame,t,w,b-t,grad(0,0,70,100,'#2d466455','#a1b0ce13','#222b361f','#14253760'))}
   let panes=n%3===0?3:2;
   for(let f=1;f<panes;f++){let x=frame+Math.floor(w*f/panes);rect(x-2,t,3,b-t,'#111b27');rect(x+1,t,1,b-t,'#9da3ac')}
   if(n%4!==0)rect(frame,b-17,w,3,'#262c38');
   rect(frame,t,w,3,'#060f2080');rect(0,b+4,128,123-b,grad(0,b,0,128-b,'#2d354555','#fff6f248','#11152251','#17243366'));
   rect(0,b+3,128,2,'#c3ccef48');rect(0,0,2,128,'#151f33aa');rect(2,0,1,128,'#c8d5e062');rect(0,126,128,2,'#131c2aa0');
   if(n===5||n===8||n===9||n===14){
    for(let h=b+10;h<123;h+=4)rect(3,h,125,2,'#1420325a');
   }
   if(n===13||n===15||n===11){
     rect(0,89,128,3,'#161d29');rect(0,88,128,1,'#bbbec5');
     rect(0,91,128,28,'#131d2b55');for(let x=1;x<128;x+=7)rect(x,90,2,30,'#172133');
     if(n!==15&&r()<.5){rect(24,96,35,23,'#87919a');disc(36,108,9,9,'#37435a');for(let y=99;y<118;y+=3)rect(25,y,31,1,'#152036')}
   }
 }
 for(let n=0;n<16;n++)for(let j=0;j<16;j++)tile(n%8*512+j%4*128,Math.floor(n/8)*512+Math.floor(j/4)*128,128,128,()=>bay(n,j));
 const drinks=['#bbc6c8','#848ba8','#bc5552','#312e39','#a77945','#324767','#d1b87e','#2c3143','#737665','#757f71','#8098a8','#ae9148'];
 function shelf(x,y,w,h){
   rect(x,y,w,h,'#191e24');
   for(let f=0;f<4;f++){
     let Y=y+(f+1)*h/4;let ww=9+ii(8);
     for(let i=x+4;i<x+w-ww;i+=ww){
       let dy=h*rr(.11,.2);
       rect(i,Y-dy,ww-1,dy,pick(drinks));rect(i+1,Y-dy*.87,ww-3,dy*.44,'#fff3bf5f');rect(i,Y-dy*.42,ww-1,3,'#10142378');
       rect(i+1,Y-dy-3,ww/2,3,pick(drinks))
     }
     rect(x,Y-3,w,4,'#e6d4bd');rect(x,Y+1,w,5,'#0d142775')
   }
 }
 function person(x,y,k){
   const col=pick(['#151522','#2a292c','#353045','#20222c','#2e2824','#454041']);
   disc(x,y+4*k,19*k,24*k,'#896b57');disc(x-4*k,y-4*k,20*k,21*k,'#211f21');rect(x-21*k,y,28*k,17*k,'#211e24');
   disc(x,y+59*k,36*k,46*k,col);rect(x-36*k,y+52*k,72*k,122*k,col);
 }
 for(let n=0;n<8;n++)tile(n%4*1024,1024+Math.floor(n/4)*512,1024,512,()=>{
   let cool=n===0||n===5||n===7,food=n%2===1&&n!==5;
   let c=cool?'#c3d5e1':n===6?'#9a8476':'#e9b66d';
   rect(0,0,1024,512,grad(0,0,0,512,'#191921',c,'#dcd0b9','#927d69','#544048','#a69785'));
   for(let i=-2;i<7;i++)line(512+300*(i-2),0,512+117*(i-2),149,'#10142655',5);
   for(let i=-2;i<7;i++)line(512+300*(i-2),512,512+87*(i-2),355,'#10142666',2);
   for(let i=0;i<9;i++){
     let y=45+i*12;rect(0,y,1024,2,'#1e233366');
     if(i%3===0)for(let j=0;j<5;j++){
       let x=j*227+34;
       if(food||n===2){line(x+20,0,x+20,124,'#131823',3);disc(x+20,149,23,34,'#fff4be');rect(x+10,112,20,8,'#211c1c')}
       else rect(x,y,146-i*7,9-i*.6,'#fffbe0')
     }
   }
   if(!food&&n!==6){
     for(let i=0;i<4;i++)shelf(i*258,172,255,169);
     for(let i=0;i<4;i++)person(174+ii(712),220+ii(33),rr(.75,.95));
     for(let i=0;i<4;i++)if(i!==2)shelf(i*253+13,245,245,168)
   }else{
     for(let i=0;i<24;i++)rect(i*43,172,41,223,grad(0,170,0,180,'#68422c','#27202b','#4f3930'));
     for(let i=0;i<17;i++){let x=i*63;rect(x,156,54,97,pick(['#cca67c','#b28e55','#e3c89e']));text(pick(['麺','豚','醤','酒','焼','串','鶏','辛','茶']),x+27,193,46,54,'#36292a',brush);text('¥'+(ii(8)+2)+'00',x+27,231,33,18,'#4c2b29')}
     for(let i=0;i<11;i++)person(21+ii(980),245+ii(31),rr(.82,1.35));
     rect(0,305,1024,125,grad(0,305,0,125,'#b07445','#27222a','#6d4330','#33232a'));rect(0,302,1024,6,'#efc48f');
     for(let i=0;i<34;i++)rect(i*31,314,5,100,'#2a1f23');
     for(let i=0;i<4;i++)person(126+ii(831),267+ii(10),1.5)
   }
   for(let i=0;i<4;i++){
     let x=32+ii(931);rect(x,70,9,366,'#161b22');rect(x+9,70,3,325,'#626671')
   }
   rect(0,0,1024,512,grad(0,0,0,512,'#07132198','#21223611','#26365436','#061527a8'));
   for(let i=0;i<3;i++){
     let x=ii(869)+30,y=ii(120)+101;
     rect(x,y,91,137,'#f9e7bb');rect(x+3,y+4,85,128,pick(['#bd5630','#246b85','#d79f24','#1d3a54','#9d3839']));text(pick(['セール','ランチ','限定','新発売']),x+45,y+23,76,26);disc(x+46,y+80,37,33,'#ffd586');disc(x+46,y+80,28,22,'#9f5631');text('30%',x+46,y+83,70,39);
   }
 });
 // Projecting sign boards. Vertical strips, shop headers and logos share a family.
 const brands=[
 ['串焼横丁','串焼  大吉','SUMIBI  /  YAKITORI','#c2180a','#fff0ba'],
 ['カラオケ','歌広場','KARAOKE   24H','#115dde','#e9f2fb'],
 ['新都警備','新都警備局','CIVIC   SECURITY','#8c171d','#ffd9b4'],
 ['焼肉食堂','黒毛和牛  焼肉','KURO  ·  SUMIBI','#241b1d','#ffb939'],
 ['居酒屋','居酒屋  金魚','IZAKAYA   KINGYO','#f2c542','#4f130d'],
 ['コーヒー','月光珈琲','MOONLIGHT   COFFEE','#152c30','#e2d8ad'],
 ['極楽温泉','ゆらら温泉','YURARA   ONSEN','#f1e6cd','#231731'],
 ['義体整備','幻影義体工房','SYNTHETIC   LIMBS','#22091d','#ff5435'],
 ['星野製薬','星野遺伝子研究所','HOSHINO GENETICS','#065687','#9affdd'],
 ['ラーメン','麺屋  風神','TONKOTSU RAMEN','#ed4221','#fff0be'],
 ['記憶銀行','青空記憶銀行','MEMORY   VAULT','#07435a','#9beeff'],
 ['東京商事','東京商事','TOKYO   TRADING','#194e9e','#f4fafe'],
 ['ホテル葵','ホテル葵','HOTEL   AOI','#422746','#ffc17b'],
 ['大衆酒場','一番酒場','S A K A B A','#0d161d','#f34122'],
 ['接続室','接続スタジオ','NEURAL   LINK','#561546','#f9bacb'],
 ['仮想空間','夢幻回廊','DREAM   ARCADE','#1b1434','#f33582'],
 ['古書店','古書  ふじや','FUJIYA   BOOKS','#eaced5','#252630'],
 ['衣料百貨','高橋百貨店','TAKAHASHI','#d41555','#f8e6de'],
 ['さくら屋','さくら屋','S A K U R A','#28172e','#ff82ad'],
 ['北野寿司','北野寿司','KITANO  /  SUSHI','#f8e8c2','#211921'],
 ['アイドル','ミライ','MIRAI   LIVE','#fe45a2','#ffede5'],
 ['北斗重工','北斗重工業','HOKUTO   INDUSTRIES','#a32316','#ffedc2'],
 ['まんが館','コミック館','MANGA    CAFE','#d09029','#251c24'],
 ['音楽市場','音楽市場','MUSIC   MARKET','#1a178a','#ffc849'],
 ['再生医療','新都心クリニック','CELL   THERAPY','#064245','#72fafa'],
 ['深夜営業','ナイトマート','NIGHT   MART','#067383','#e3feff'],
 ['東洋建設','東洋建設','TOYO   GROUP','#1c2135','#b3def4'],
 ['博多餃子','博多  焼餃子','HAKATA   GYOZA','#ecb541','#a01712'],
 ['八重洲','八重洲光学','YAESU   OPTICS','#c22633','#ffebcd'],
 ['高級時計','銀河時計店','GINGA   WATCHES','#1d222b','#c5d7d8'],
 ['龍神電力','龍神電力','RYUJIN   POWER','#062536','#9fdff4'],
 ['ホテル華','ホテル  華','HOTEL   HANA','#363346','#ddaf77']
 ];
 brands.forEach(([s,j,en,b,f],i)=>{
   let font=[0,3,4,5,6,9,12,13,16,17,19,21,27,29,31].includes(i)?brush:gothic;
   tile(128*i,2048,128,768,()=>{
     rect(0,0,128,768,b);rect(0,0,128,768,grad(0,0,128,0,'#0d122738','#ffffff00','#10102544'));
     if(i%3!==1){rect(5,3,2,761,f);rect(120,3,2,761,f)}
     let center=63;
     disc(center,66,44,44,f);text(s[0],center,66,73,73,b,font);
     if(i%2===0)rect(12,128,104,2,f);
     const h=512/s.length;
     [...s].forEach((a,k)=>{
       g.save();g.translate(center,147+(k+.5)*h);if(a==='ー')g.rotate(Math.PI/2);
       text(a,0,0,106,h*.92,f,font);g.restore()
     });
     rect(10,680,108,65,f);text(pick(['24H','1F','3F','2F','B1', '入口']),64,715,90,51,b,gothic);
   });
   tile((i%8)*512,2816+Math.floor(i/8)*128,512,128,()=>{
     rect(0,0,512,128,b);if(i%2===0){rect(0,5,512,3,f);rect(0,119,512,3,f)}
     disc(62,64,45,45,f);text(s[0],62,64,71,78,b,font);
     if(i%3===1){text(en,302,51,361,61,f,'Arial');text(j,302,95,202,28,f,font)}
     else{text(j,302,51,349,78,f,font);text(en,302,98,265,23,f,'Arial',700)}
   });
 });
 // Service corridor, office and parking textures share one strip.
 for(let i=0;i<4;i++)tile(i*512,3328,512,256,()=>{
   rect(0,0,512,256,'#151d2a');
   if(i===0||i===1){
     rect(8,3,496,250,grad(0,0,0,252,'#161e29',i?'#738395':'#87838a','#505865','#282f3b'));
     for(let y=6;y<250;y+=7){
       rect(10,y,492,1,'#dae9ff65');rect(10,y+1,492,2,'#050c20af');
     }
     for(let x of [24,472]){rect(x,175,20,8,'#181e27');rect(x+1,183,17,1,'#c3d1dd')}
     text(i?'臨海倉庫':'閉店',256,107,i?194:100,50,'#202531cf');
     text(i?'B A Y S I D E':'C L O S E D',256,144,88,11,'#202531cf','Arial');
     rect(11,219,490,13,'#111e2c66');rect(9,237,496,9,'#384149');
   }else{
     rect(5,3,502,248,grad(0,0,0,248,'#0c1521','#445061','#163244','#171c25','#4d5265'));
     for(let x of [17,415])rect(x,72,80,143,i===2?'#5b422c':'#374258');
     for(let j=0;j<9;j++){
      let y=14+j*7;
      for(let x of [32,167,302,437])rect(256+(x-256)*(1.-j*.049),y,37-j*2,2,'#fff0d8');
      if(j<5)rect(157+j*49,80,22,91,'#0d1421');
     }
     for(let x of [0,135,256,377,506]){rect(x,0,7,256,'#121a27');rect(x,7,1,236,'#647585')}
     rect(0,53,512,5,'#1b2231');rect(0,127,512,7,'#b4cbe299');
     rect(246,105,3,42,'#bbc4cd');rect(268,105,3,42,'#bbc4cd');
     text(i===2?'光星ビル':'青葉センター',250,28,213,32,'#fff3d1');
     rect(43,83,61,42,'#d1ccbf');text('受付',74,104,46,23,'#202938')
   }
 });
 tile(2048,3328,768,256,()=>{
   rect(0,0,768,256,'#0a0f18');
   for(let t=0;t<2;t++){
    let x=384*t;
    poly('#212733',x+17,247,x+331,247,x+257,158,x+110,158);
    poly('#313743',x+17,60,x+114,114,x+114,159,x+17,246);
    poly('#363c48',x+331,60,x+254,114,x+254,159,x+331,246);
    rect(x+337,4,43,245,'#444953');rect(x+335,116,46,35,'#936a28');
    for(let j=0;j<6;j++)rect(x+105+j*8,62+j*8,147-j*16,4-j*.53,'#e3dcbd');
    rect(x+110,177,12,61,'#afb5a5');rect(x+111,181,300,8,'#b5a89c');
    for(let j=0;j<6;j++)rect(x+128+j*54,181,20,8,'#b9362c');
    rect(x+104,166,24,31,'#b3711e');rect(x+108,171,15,6,'#161d27');
    rect(x,0,384,47,'#171e2a');rect(x+118,6,113,36,t?'#397959':'#804338');
    text(t?'入口 IN':'出口 OUT',x+171,25,88,23,'#fff7e7')
   }
 });
 tile(2816,3328,512,256,()=>{
   rect(0,0,512,256,'#182032');
   for(let y=7;y<248;y+=11)rect(0,y,512,9,grad(0,y,0,9,'#9ba0a4','#5c6874','#232835'));
   for(let x=0;x<512;x+=127){rect(x,0,9,256,'#454a56');rect(x,0,1,256,'#adb3ca')}
 });
 tile(3328,3328,256,256,()=>{
   rect(0,0,256,256,grad(0,0,0,256,'#d2d8dc','#90979b','#6b7279'));
   rect(216,7,32,20,'#436184');rect(215,0,3,256,'#5a6165');disc(108,130,98,96,'#191f26');
   for(let n=0;n<7;n++){
     g.save();g.translate(108,130);g.rotate(n*tau/7);
     poly('#323c45',0,0,3,-67,47,-73,46,-36);g.restore()
   }
   for(let d=20;d<98;d+=5){g.strokeStyle='#84919d';g.lineWidth=1.5;g.beginPath();g.arc(108,130,d,0,tau);g.stroke()}
   disc(108,130,23,23,'#697784');rect(105,34,4,193,'#87909c');
   for(let y=53;y<241;y+=8)rect(222,y,22,3,'#313a43');
 });
 tile(3584,3328,256,256,()=>{
   rect(0,0,256,256,'#0c2d6c');text('P',126,100,155,214,'#ebeff4','Arial');
   rect(8,197,240,51,'#d3911f');text('24時間',130,222,193,48,'#252939')
 });
 tile(3840,3328,256,256,()=>{
   rect(0,0,256,256,'#1b212e');
   for(let j=0;j<9;j++){
     rect(3,4+j*28,251,23,'#39465a');rect(4,5+j*28,24,21,'#192432');
     text((9-j)+'F',16,16+j*28,20,14,'#c9d0db');
     text(brands[3*j][1],112,16+j*28,133,17,j%3===0?'#fab67c':'#e0e3df');
   }
 });

 // Original commercial art for the large panels. Each is 512 square.
 for(let i=0;i<8;i++)tile(i*512,3584,512,512,()=>{
  const bg=['#ce1e38','#151629','#f0ae2e','#0274aa','#100e1a','#491744','#feeae7','#254a9e'][i];
  rect(0,0,512,512,bg);
  if(i===0){ // new single
    const hair='#231830',skin='#fedcbe';
    disc(268,219,227,261,hair);
    poly(skin,110,156,206,65,353,116,344,260,290,372,240,391,144,320,118,281);
    poly('#e79783',165,86,102,287,86,162,197,75,318,120,359,303);
    for(const x of [172,277]){
      disc(x,235,36,16,'#fff9e9');disc(x+2,234,14,17,'#ab281c');disc(x+4,232,8,12,hair);disc(x-1,227,4,4,'white');
      poly(hair,x-44,211,x-23,217,x+39,217,x+42,237,x+28,225,x-32,225);
      line(x-31,202,x+21,198,hair,7);
    }
    line(220,280,225,261,'#b9736e',3);poly('#cf2447',191,308,238,304,252,308,224,319);
    poly(hair,262,49,183,50,96,144,109,215,136,167,128,205,177,154,155,192,233,165,194,199,290,152,279,176,330,208,343,372,365,115);
    for(let j=0;j<9;j++)line(160+j*4,91,223+j*13,53+j*6,'#fe575c',1.3);
    disc(353,270,16,18,'#ffe4a7');disc(353,270,10,12,hair);line(353,284,353,321,'#ffe4a7',4);
    text('ミライ',446,390,94,41,'#ffdeac');text('光',428,74,124,126,'#ffedda',brush);
    text('MIRAI',193,424,337,115,'#fff4dc','Arial');text('N E W   S I N G L E     /     0 8 . 2 7',193,486,326,24,'white','Arial');
  }else if(i===1||i===3){
    let c=i===1?'#ed4446':'#41d4e8';
    for(let k=0;k<90;k++){let a=rr(-.65,.65),y=ii(512);line(0,y,512,y-155+a*13,c+'33',rr(1,9))}
    text(i===1?'限界を超えろ':'氷の爽快感',184,104,305,69,'#def3ff',gothic);
    text(i===1?'AKARI':'RAMUNE',165,204,262,101,'white','Arial');text(i===1?'エナジー':'レモンソーダ',161,277,240,43,'white');
    text('S H U T O    /    T O K Y O',148,459,214,18,'white','Arial');
    g.save();g.translate(385,240);g.rotate(.29);
    rect(-73,-152,146,305,grad(-73,0,146,0,'#131321',c,'#fff6e7',c,bg,'#081421'));
    disc(0,152,73,15,'#838091');disc(0,145,73,18,c);disc(0,-150,74,15,'#d4dfdf');disc(0,-150,68,12,'#373749');
    text(i===1?'赤':'氷',0,-24,124,121,bg,brush);text(i===1?'AKARI':'RAMUNE',0,69,117,42,'white','Arial');g.restore()
  }else if(i===2){
    for(let j=0;j<28;j++){let a=tau*j/28;poly('#de3225',186,219,186+700*Math.sin(a),219+700*Math.cos(a),186+700*Math.sin(a+.13),219+700*Math.cos(a+.13))}
    poly('#fff3d6',46,192,29,32,169,135,239,136,377,22,344,212);disc(199,245,170,144,'#fff3d6');
    for(let x of [120,280]){disc(x,222,21,24,'#29223b');disc(x-7,211,6,7,'white')}
    disc(201,267,16,9,'#dd6355');line(200,271,172,298,'#212336',5);line(200,271,236,297,'#212336',5);
    text('猫',433,114,151,182,'#14132b',brush);text('ネコカフェ',256,435,451,117,'#201324')
  }else if(i===4){
    // Ryūjin Power's optical tracking mark also appears at the Kōsen gallery.
    rect(0,0,512,512,grad(0,0,512,512,'#101221','#143c4b','#101623'));
    for(let n=0;n<23;n++){
      line(n*24,0,n*24,512,'#81fefa19',1);
      line(0,n*24,512,n*24,'#81fefa19',1);
    }
    g.save();g.translate(256,208);
    for(let r=0;r<7;r++){
      for(let k=0;k<4;k++){
        g.beginPath();
        let a=tau*k/4+r*.78;
        g.arc(0,0,67+r*15,a,a+1.24);
        g.strokeStyle=['#ff752a','#f9aa5a','#ffc994','#68fce5','#88eafb','#22adbc','#fea061'][r];
        g.lineWidth=r===1||r===4?8:3;g.stroke();
      }
    }
    for(let n=0;n<72;n++){
      g.rotate(tau/72);
      line(0,140,0,n%6===0?183:153,n%6===0?'#ed8a46':'#62ddd2',n%6===0?4:2)
    }
    poly('#f59035',0,89,-56,46,-69,-9,-25,-73,0,-98,25,-73,69,-9,56,46);
    poly('#0e2431',0,-89,24,-13,0,80,-24,-13);
    disc(24,-33,13,13,'#fffbc5');
    g.restore();
    for(let side of [-1,1]){
      line(255+side*47,209,255+side*241,209,'#82e4e6',2);
      line(255+side*223,199,255+side*223,219,'#a2ffd4',3);
    }
    text('龍神電力',255,420,382,81,'#8cfff2',gothic);
    text('R Y U J I N    •    P O W E R',255,480,247,22,'#e3fdfa','Arial');
    text('制御系統  /  06',64,24,99,14,'#83d9dd');
    text('SYSTEM 06',452,24,89,14,'#83d9dd','Arial');
  }else if(i===5){
    const c='#fc39a3';
    for(let j=1;j<22;j++){
      g.beginPath();g.ellipse(256,259,99+j*6,97+j*6,0,0,tau);g.strokeStyle=c;g.lineWidth=(j%3===1?2:1);g.stroke();
    }
    text('夢',256,250,240,227,c,brush);text('S A K U R A',256,443,267,52,'#fff2ce','Arial');
    text('桜木  シアター',256,44,194,29,'#fff2ce');
  }else if(i===6){
    disc(252,229,182,182,'#d32130');poly('#1c1d31',0,401,245,112,512,402,512,512,0,512);
    poly('#faf1d9',130,249,245,112,330,203,262,174,248,198,221,183);
    text('東洋建設',256,406,429,104,'#f5ddbf',brush);text('T O Y O    G R O U P',256,480,274,32,'white')
  }else{
    for(let j=0;j<28;j++){let y=ii(402);rect(0,y,512,rr(3,22),'#87c5ef22')}
    text('青葉',254,157,394,201,'white',brush);text('百貨店',256,335,324,144,'white');
    text('A O B A    S T O R E',256,456,283,51,'white','Arial')
  }
 });
 const a=new T.CanvasTexture(cv);a.anisotropy=4;a.flipY=false;
 return a;
}
const vs=`
 attribute vec4 span;
 attribute vec4 edge;
 attribute vec4 tile;
 attribute vec4 coat;
 attribute vec2 rice;
 varying vec3 world;
 varying vec2 uv0;
 varying vec3 tint;
 varying vec4 tex;
 varying vec2 norm;
 varying vec2 scale0;
 varying float m; 
 #include <fog_pars_vertex>
 void main(){
  uv0=position.xy;
  vec2 q=span.xz+edge.xy*(uv0.x-.5);
  norm=normalize(vec2(-edge.y,edge.x));
  q+=norm*edge.z*(uv0.y-.5);
  world=vec3(q.x,span.y+span.w*uv0.y,q.y);
  tint=coat.rgb;
  m=coat.a;
  tex=tile;
  scale0=rice;
  vec4 mvPosition=viewMatrix*vec4(world,1.);
  gl_Position=projectionMatrix*mvPosition;
  #include <fog_vertex>
 }`;
const fs=`
 varying vec3 world;
 varying vec2 uv0;
 varying vec3 tint;
 varying vec4 tex;
 varying vec2 norm;
 varying vec2 scale0;
 varying float m;
 uniform sampler2D atlas;
 uniform float wet,slowTime;
 #include <fog_pars_fragment>
 float hash(vec2 p){
  vec3 q=fract(vec3(p.xyx)*vec3(.1031,.1030,.0973));
  q+=dot(q,q.yzx+33.33);
  return fract((q.x+q.y)*q.z);
 }
 void main(){
  vec3 V=normalize(cameraPosition-world);
  vec3 C=tint;
  if(m>.5){
   vec2 u=vec2(uv0.x,1.-uv0.y)*scale0;
   vec2 du=dFdx(u)*tex.zw,dv=dFdy(u)*tex.zw;
   vec2 v=fract(u);
   vec2 loc=tex.xy+v*tex.zw;
   float f=clamp(abs(dot(V.xz,norm)),0.,1.);
   float F=(1.-f)*(1.-f);
   if(m>1.5&&m<2.5) {
    vec2 delta=vec2(dot(V.xz,vec2(norm.y,-norm.x)),-V.y);
    loc=tex.xy+tex.zw*(.5+(v-.5)*.78-delta*.104);
   }
   vec3 al=textureGrad(atlas,loc,du,dv).rgb;
   al=al*al;
   if(m<1.5){
    vec2 cell=floor(u*4.);
    float rn=hash(cell+tex.xy*109.);
    float edgeAO=smoothstep(0.,.09,min(uv0.x,1.-uv0.x));
    float t=smoothstep(0.,.21,uv0.y)*.25+.75;
    float inner=smoothstep(.24,.54,max(al.r,al.g));
    C*=al*mix(.36,.79,edgeAO)*t;
    C+=al*inner*mix(.02,.79,rn*rn);
    float inv=1./max(.16,f);
    vec3 rv=V-dot(V.xz,norm)*2.*vec3(norm.x,0.,norm.y);
    vec2 Rpos=vec2(dot(vec2(-norm.y,norm.x),world.xz-rv.xz*27.*inv),world.y-rv.y*27.*inv);
    vec2 tileUV=vec2(.125,-.125);
    vec2 st=Rpos*.06;
    vec3 refl=textureGrad(atlas,vec2(.0008,.1242)+fract(st)*(tileUV*.986),dFdx(st)*tileUV,dFdy(st)*tileUV).rgb;
    vec3 sky=vec3(.081,.139,.21)*smoothstep(18.,76.,Rpos.y);
    C+=(refl*refl*vec3(.31,.47,.69)+sky)*(.032+F*.23)*(.84+.16*wet);
    vec3 spill=mix(vec3(.085,.02,.008),vec3(.005,.037,.074),hash(tex.xy*832.));
    C+=spill*exp(-.18*abs(world.y-9.))*(.28+(1.-edgeAO)*.6);
    C+=vec3(.014,.018,.028)*smoothstep(22.,92.,world.y);
   }else if(m<2.5){
    C*=al*max(.31,1.-.65*F);
    C+=vec3(.032,.055,.094)*F;
    C*=smoothstep(.0,.43,uv0.y)*.84+.16;
    C*=.38+.62*smoothstep(.0,.1,min(min(uv0.x,1.-uv0.x),1.-uv0.y));
   }else if(m>4.5){
    C*=al*(.6+.4*smoothstep(0.,.18,min(min(v.x,1.-v.x),min(v.y,1.-v.y))));
   }else{
    C*=mix(al,vec3(dot(al,vec3(.28,.56,.16))),.032);
    C*=.78-.19*smoothstep(.1,.39,al.r*al.g*(1.-al.b));
    C*=.81+.19*smoothstep(.0,.13,min(min(uv0.x,1.-uv0.x),min(uv0.y,1.-uv0.y)));
    if(m>3.5){
     float k=1.-smoothstep(.002,.026,fwidth(uv0.y));
     C*=1.+.065*k*sin(uv0.y*919.);
     C+=vec3(.064,.118,.155)*pow(max(0.,sin(uv0.y*3.14+slowTime)),12.);
    }
   }
  }
  gl_FragColor=vec4(C,1.);
  #include <fog_fragment>
 }`;

// Bayside observation wheel, one draw call for the armature, rim and 32 gimballed cars.
function observationWheel(scene,uniforms){
 const V=(x,y,z)=>new T.Vector3(x,y,z);
 const v=[],c=[],q=[],p=[],idx=[];
 const steel=[.094,.128,.174],silver=[.31,.36,.394],navy=[.017,.032,.06],steelBlue=[.07,.145,.207],
       aqua=[.06,1.87,2.94],gold=[3.14,1.52,.41],ice=[1.4,2.6,3.7],pink=[3.2,.12,.42],windowGlass=[.05,.16,.217];
 let px=0,py=0,part=0;
 function panel(a,b,d,e,col,light=0,shade=1){
   let first=v.length/3;
   for(let P of [a,b,d,e]){
     v.push(P.x,P.y,P.z);
     c.push(col[0]*shade,col[1]*shade,col[2]*shade);
     q.push(px,py,part,light);
   }
   p.push(0,0,1,0,1,1,0,1);
   idx.push(first,first+1,first+2,first,first+2,first+3)
 }
 function bar(a,b,w,color,light=0,width2=w){
   let axis=b.clone().sub(a).normalize(),ref=Math.abs(axis.z)<.9?V(0,0,1):V(0,1,0);
   const U=axis.clone().cross(ref).normalize().multiplyScalar(w*.5);
   const W=axis.clone().cross(U).normalize().multiplyScalar(width2*.5);
   let L=[U.clone().add(W),W.clone().sub(U),U.clone().add(W).negate(),U.clone().sub(W)];
   for(let i=0;i<4;i++){
     let t=L[i],o=L[(i+1)%4];
     let shade=light?1:[.58,.86,.36,.96][i];
     panel(a.clone().add(t),b.clone().add(t),b.clone().add(o),a.clone().add(o),color,light,shade)
   }
 }
 function box(x,y,z,w,h,d,col,light=0){
   let X=w/2,Y=h/2,Z=d/2;
   for(let s of [-1,1]){
    panel(V(x-X,y-Y,z+Z*s),V(x+X,y-Y,z+Z*s),V(x+X,y+Y,z+Z*s),V(x-X,y+Y,z+Z*s),col,light);
    panel(V(x+X*s,y-Y,z-Z),V(x+X*s,y-Y,z+Z),V(x+X*s,y+Y,z+Z),V(x+X*s,y+Y,z-Z),col,light,light?1:.74);
    panel(V(x-X,y+s*Y,z-Z),V(x-X,y+s*Y,z+Z),V(x+X,y+s*Y,z+Z),V(x+X,y+s*Y,z-Z),col,light,light?1:s>0?1.2:.32)
   }
 }
 const H=45,R=39,N=32,S=tau/N;
 const at=(a,rad,z)=>V(rad*Math.cos(a),H+rad*Math.sin(a),z);
 const LED=[1,1,1];
 // Anchored A-frames, maintenance decks and blue perimeter lighting.
 for(let s of [-1,1]){
   for(let t of [-1,1]){
     box(t*19,1,s*10,6.8,2,7,steel);
     box(t*19,2,s*10,5.3,.4,5.1,silver);
     bar(V(t*19,2,s*10),V(0,H,s*4.2),2.75,silver,0,2.1);
     for(let dx of [-1,1])bar(V(t*19+dx,2,s*11.1),V(dx,H,s*5.3),.14,aqua,3);
     bar(V(t*19,2,s*10),V(0,16,s*8.5),.86,steelBlue);
     bar(V(t*19,2,s*11),V(0,16,s*9.5),.087,gold,3)
   }
   box(0,H,s*4.23,6.9,4.5,3.2,steelBlue);
   box(0,6.52,s*10,34,.89,2.18,navy);
   box(0,6.62,s*11.16,33,.16,.14,gold,3);
   for(let i=0;i<32;i++){
     let a=tau*i/32,b=tau*(i+1)/32;
     panel(at(a,4,s*6),at(b,4,s*6),at(b,3.38,s*6),at(a,3.38,s*6),ice,1);
     panel(at(a,3.38,s*6),at(b,3.38,s*6),at(b,0,s*6),at(a,0,s*6),navy);
     if(i%4===0)bar(at(a,.54,s*6.19),at(a+.27,2.84,s*6.19),.34,gold,3)
   }
 }
 box(0,H,0,3.85,3.85,10.4,navy);
 box(0,1.41,0,25,2.82,15,steel);
 box(0,2.92,0,26,.26,16,silver);
 for(let side of [-1,1]){box(0,2.62,side*7.6,24,.27,.24,aqua,3);box(0,1.55,side*7.6,22,.4,.28,steelBlue)}
 part=1;
 for(let i=0;i<N;i++){
   let a=S*i,b=a+S;
   for(let s of [-1,1]){
     let z=1.95*s;
     for(let rad of [35.9,39]){
       bar(at(a,rad,z),at(b,rad,z),.35,steel);
       bar(at(a,rad,z+.27*s),at(b,rad,z+.27*s),rad===39?.31:.21,LED,1)
     }
     bar(at(a,35.9,z),at((a+b)/2,R,z),.18,silver);
     bar(at((a+b)/2,R,z),at(b,35.9,z),.18,silver);
     bar(at(a,35.9,z),at(a,R,z),.27,steelBlue);
     bar(at(a,2.3,s*3.4),at(a,35.9,z),.16,steel);
     bar(at(a,4.8,s*3.58),at(a,35.5,z+.19*s),.192,LED,2);
     bar(at(b,4.3,s*3.1),at(a,35.8,z),.075,silver);
     if(i%2===0)bar(at(a,14.6,s*2.94),at(a+S*2,14.6,s*2.94),.13,LED,2);
   }
   bar(at(a,R,-2.12),at(a,R,2.12),.28,steelBlue);
   bar(at(a,36,-1.95),at(a,36,1.95),.19,steel);
   // The rotating pivot is independent from each upright cabin.
   part=2;px=R*Math.cos(a);py=R*Math.sin(a);let y=H+py;
   const light=i%3===0?pink:i%3===1?aqua:gold;
   for(let t of [-1,1])bar(V(px,y,t*.38),V(px+t*.94,y-.72,t*.6),.109,silver);
   box(px,y-.78,0,2.9,.31,2.59,navy);
   box(px,y-.84,0,2.98,.129,2.68,light,3);
   box(px,y-1.66,0,2.59,1.44,2.44,windowGlass);
   box(px,y-2.57,0,2.74,.48,2.58,steelBlue);
   box(px,y-2.48,0,2.8,.22,2.68,LED,1);
   for(let s of [-1,1]){
     box(px,y-1.37,s*1.237,2.36,.59,.019,[.7,.54,.31],3);
     box(px,y-1.63,s*1.28,.16,1.44,.12,navy);
     for(let t of [-1,1])box(px+1.24*s,y-1.63,t*1.21,.12,1.42,.13,silver)
   }
   part=1;px=py=0;
 }
 part=0;
 // Chasing bulbs along the forecourt.
 for(let s of [-1,1]){
   for(let m=-1;m<=1;m++){
     let z=s*25,x=12*m;
     bar(V(x,.2,z),V(x,6.32,z),.14,steel);
     box(x,6.48,z,.47,.42,.47,ice,3);
     if(m<1)for(let j=0;j<14;j++){
        let A=x+j*12/14,B=x+(j+1)*12/14,ya=6.28-Math.sin(Math.PI*j/14)*1.27,yb=6.28-Math.sin(Math.PI*(j+1)/14)*1.27;
        bar(V(A,ya,z),V(B,yb,z),.047,navy);
        box(A,ya-.18,z,.24,.31,.24,j%2?gold:pink,3)
     }
   }
 }
 const atlas=document.createElement('canvas');atlas.width=1024;atlas.height=192;
 const g=atlas.getContext('2d');
 g.fillStyle='#0e192e';g.fillRect(0,0,1024,192);
 g.fillStyle='#89eef8';g.fillRect(0,0,1024,6);g.fillRect(0,186,1024,6);
 g.textAlign='center';g.fillStyle='#ffe6a5';g.font='900 89px Arial';g.fillText('BAYSIDE   WHEEL',512,98);
 g.font='bold 44px "Yu Gothic","MS Gothic",sans-serif';g.fillStyle='#e0ecf1';g.fillText('臨 海 大 観 覧 車',512,159);
 const sign=new T.CanvasTexture(atlas);sign.anisotropy=4;
 for(let s of [-1,1]){
   let z=s*11.56;
   panel(V(-11*s,6.92,z),V(11*s,6.92,z),V(11*s,11.02,z),V(-11*s,11.02,z),ice,4)
 }
 const geo=new T.BufferGeometry();
 for(let [key,data,stride] of [['position',v,3],['shade',c,3],['origin',q,4],['uv',p,2]])geo.setAttribute(key,new T.Float32BufferAttribute(data,stride));
 geo.setIndex(idx);
 const mat=new T.ShaderMaterial({
   uniforms:{...uniforms,label:{value:sign}},side:T.DoubleSide,fog:true,
   vertexShader:`
   attribute vec3 shade;
   attribute vec4 origin;
   varying vec3 light;
   varying vec2 tc;
   varying float emissive;
   uniform float slowTime;
   #include <fog_pars_vertex>
   void main(){
     vec3 p=position;
     float t=slowTime*1.694915;
     float a=t*.02618;
     mat2 rot=mat2(cos(a),sin(a),-sin(a),cos(a));
     if(origin.z==1.)p.xy=rot*(position.xy-vec2(0.,45.))+vec2(0.,45.);
     if(origin.z==2.)p.xy+=rot*origin.xy-origin.xy;
     light=shade;
     emissive=origin.w;
     tc=uv;
     if(emissive>0.&&emissive<3.){
       vec2 v=p.xy-vec2(0.,45.);
       float b=atan(v.y,v.x),r=length(v);
       float phase=b+t*.4+r*.036;
       vec3 col=vec3(.52)+.48*cos(phase+vec3(-.75,2.72,1.31));
       float pulse=.5+.5*cos(b*4.+t*1.05);
       light=col*col*vec3(4.2,2.15,3.91)+vec3(.06,.14,.19);
       if(emissive==2.)light*=.35+1.65*pulse*pulse*pulse;
     }
     vec4 mvPosition=modelViewMatrix*vec4(p,1.);
     gl_Position=projectionMatrix*mvPosition;
     #include <fog_vertex>
   }`,
   fragmentShader:`
   varying vec3 light;
   varying vec2 tc;
   varying float emissive;
   uniform sampler2D label;
   #include <fog_pars_fragment>
   void main(){
     vec3 c=light;
     if(emissive>3.5){vec3 a=texture2D(label,tc).rgb;c=a*a*1.64;}
     float d=vFogDepth*fogDensity;
     float tr=exp(-d*d*(emissive>.5?.36:.82));
     gl_FragColor=vec4(mix(fogColor,c,tr),1.);
   }`
 });
 const wheel=new T.Mesh(geo,mat);wheel.position.set(-60,0,420);wheel.rotation.y=1.034;
 wheel.name='Bayside observation wheel';scene.add(wheel);
 return wheel;
}


export function createCity(scene){
 seed=480239812;
 const atlas=buildAtlas();
 runtime.city.atlas=atlas;
 const gardens=runtime.city.gardens=[],sites=runtime.city.sites=[];
 const uniforms=T.UniformsUtils.clone(T.UniformsLib.fog);
 Object.assign(uniforms,{atlas:{value:atlas},wet:{value:1},slowTime:{value:0}});
 const mat=new T.ShaderMaterial({name:'Office glass & shop interiors',uniforms,fog:true,vertexShader:vs,fragmentShader:fs});
 const group=new T.Group();group.name='Shuto skyline';scene.add(group);
 const holder=[],cells=new Map();
 let shell,near;
 const A=[[],[],[],[],[],[],[]];
 A[6]=[[0,512],[512,512],[1024,512],[1536,512],[2048,768],[2816,512],[3328,256],[3584,256],[3840,256]].map(([x,w])=>rec(x,3328,w,256));
 function rec(x,y,w,h){return [(x+2)/4096,(y+2)/4096,(w-4)/4096,(h-4)/4096]}
 for(let i=0;i<32;i++){
   A[0][i]=[0,0,0,0];
   A[1][i]=rec(i%8*512,Math.floor(i/8)*512,512,512);
   A[2][i]=rec(i%4*1024,1024+Math.floor(i/4)*512,1024,512);
   A[3][i]=rec(i*128,2048,128,768);
   A[4][i]=rec((i%8)*512,2816+Math.floor(i/8)*128,512,128);
   A[5][i]=rec(i*512,3584,512,512);
 }
 function quad(arr,x,z,y,ux,uz,width,h,c,kind=0,i=0,n=1,v=1,depth=0){
   let reg=A[kind][i];
   arr.push(x,y,z,h,ux*width,uz*width,depth,0,reg[0],reg[1],reg[2],reg[3],
   c[0],c[1],c[2],kind>2?kind===6?5:kind===5?4:3:kind,n,v)
 }
 const dark=[.009,.012,.022],edge=[.024,.032,.047],mid=[.041,.055,.076],ash=[.075,.091,.121],bloom=[1.87,1.98,2.27],cream=[2.98,2.12,1.17],garnet=[2.6,.01,.002];
 const sides=[[1,0],[0,-1],[-1,0],[0,1]];
 function prism(arr,x,z,y,w,d,h,c){
   for(let k=0;k<4;k++){
    let [tx,tz]=sides[k],q=(k%2?w:d)/2;
    quad(arr,x-tz*q,z+tx*q,y,tx,tz,k%2?d:w,h,k===3?mid:c)
   }
 }
 function score(n){return [n,n,n]}
 function roof(x,z,w,d,h,kind,covered){
   quad(shell,x,z,h,1,0,w,0,edge,0,0,1,1,-d);
   let w1=w*rr(.38,.75),d1=d*rr(.3,.68),y=rr(1.6,5.4);
   if(kind<.78){
    let coat=pick([dark,edge,mid]);
    let ah=w>13&&r()<.47?rr(2.7,6):0;
    if(covered)return;
    w1=Math.min(w1,w-5.4);
    d1=Math.min(d1,d-5.4);
    prism(shell,x,z,h,w1,d1,y,coat);
    quad(shell,x,z,h+y,1,0,w1,0,mid,0,0,1,1,-d1);
    for(let k=0;k<4;k++){
      let [tx,tz]=sides[k],radius=(k%2?w1:d1)*.5;
      quad(near,x-tz*(radius+.02),z+tx*(radius+.02),h+.18,tx,tz,
        (k%2?d1:w1)-.25,y-.36,[.31,.34,.39],6,5,2);
    }
    if(ah){
      let Y=h+y;
      prism(shell,x,z,Y,.24,.24,ah,mid);prism(shell,x,z,Y+ah,.44,.44,.51,garnet)
    }
   }
 }
 const mainBrands=[0,1,2,3,4,5,6,7,8,9,10,13,14,15,17,18,19,20,21,22,23,24,25,27,28,30,31];
 const shopBrands=[0,3,4,5,8,9,13,16,17,18,19,22,24,25,27,28,29];
 const business=[10,11,21,24,26,29,30];
 const addresses=Array.from({length:32},()=>[]);
 function lease(x,z,brand,pool){
   // Leave some walking distance between branches of the same chain.
   let index=pool.indexOf(brand),best=brand,gap=-1;
   for(let k=0;k<=pool.length;k++){
    let candidate=k?pool[(index+k)%pool.length]:brand;
    let clearance=3500;
    for(const [a,b] of addresses[candidate]){
      let d=(x-a)**2+(z-b)**2;
      if(d<clearance)clearance=d;
    }
    if(clearance>gap){best=candidate;gap=clearance}
    if(gap>=3500)break;
   }
   addresses[best].push([x,z]);return best
 }
 function face(x,z,w,h,k,zone,n,arch,hue,tall,active){
   let [tx,tz]=sides[k],nx=-tz,nz=tx;
   const base=active?4.96:.01;
   const times=Math.max(2,Math.round(w/rr(2.25,3.65)))/4;
   const floors=Math.round((h-base)/3.34)/4;
   let density=zone===0?.98:zone===1?.59:zone===2?.35:.24;
   const startRoad=Math.abs(x)<20&&z>-112&&z<120;
   if(startRoad)density=1;
   quad(shell,x,z,base,tx,tz,w,h-base,hue,1,n,times,floors);
   function panel(arr,u,off,y,width,H,c,K=0,i=0,tiles=1){
     quad(arr,x+tx*u+nx*off,z+tz*u+nz*off,y,tx,tz,width,H,c,K,i,tiles)
   }
   function column(u,off,y,width,H,c){
     panel(near,u,off,y,width,H,c);
     for(let s of [-1,1])quad(near,x+tx*(u+s*width*.5)+nx*off*.5,z+tz*(u+s*width*.5)+nz*off*.5,y,-s*nx,-s*nz,off,H,dark)
   }
   function underside(u,off,y,width,depth,c){
     quad(near,x+tx*u+nx*off,z+tz*u+nz*off,y,tx,tz,width,0,c,0,0,1,1,depth)
   }
   if(!active)return;
   panel(shell,0,.064,h-.34,w,.38,edge);
   panel(shell,0,-.05,0,w,base,dark);
   if(arch<.28){
     let slots=Math.max(2,Math.round(w/3));
     for(let a=0;a<=slots;a++){
       let p=(a/slots-.5)*(w-.27);column(p,.36,base,.26,h-base,pick([ash,mid,mid]));
     }
   }else if(arch<.72){
     let step=3.34*(n>10?1:2);for(let j=base+.01;j<h-.4;j+=step){
       panel(near,0,.27,j,w,.22,arch<.53?ash:edge);
       panel(near,0,.26,j+.22,w,.15,dark)
     }
     for(let a of [-1,1])column(a*(w/2-.3),.22,base,.54,h-base,mid)
   }else{
     column(.38*w,.68,base,w*.14,h-base,edge);
     column(.343*w,.695,base,.057,h-base,ash);
     if(r()<.8)column(.413*w,.712,base,.069,h-base,[.13,.18,.25]);
   }
   if(n>8&&arch>.3){
     const p=-.37*w;
     column(p-.72,.48,4.98,.125,Math.min(38,h-5),mid);
     panel(near,p-.75,.496,4.98,.027,Math.min(38,h-5),ash);
     for(let j=0;j<Math.min(5,Math.floor((h-5)/3.34));j++){
       let y=5.31+j*3.34;
       column(p,.635,y,1.16,.83,edge);
       panel(near,p,.648,y+.025,1.13,.78,[.32,.39,.5],6,6);
       underside(p,.31,y,1.16,.63,dark)
     }
   }
   // Recessed shop bay, glazed entry, mullions, illuminated canopy and repeated storey columns.
   const i0=pick(zone===2?business:shopBrands);
   const num=w>16.8&&r()<.72?2:1;
   for(let b=0;b<num;b++){
     let L=w/num,M=((b+.5)/num-.5)*w,i=b?pick(mainBrands):i0;
     let room=[0,3,4,9,13,19,27].includes(i)?pick([1,3,7]):pick([0,2,4,5,6]);
     const addrX=x+tx*M,addrZ=z+tz*M;
     if(startRoad&&addrZ>28&&addrZ<70){
       if(x<0)i=addrZ<40?4:addrZ<54?9:addrZ<63?22:5;
       else i=addrZ<34?15:addrZ<56?25:3;
     }
     const centralMart=startRoad&&x>0&&addrZ>=34&&addrZ<56;
     i=lease(addrX,addrZ,i,centralMart?[25]:zone===2?business:shopBrands);
     let light=zone===3&&r()<.45?.119:rr(.34,1.16);
     if(startRoad)light=rr(.78,1.17);
     const dining=[0,3,4,5,9,13,19,27].includes(i);
     const display=dining?[1,3,7][room%3]:[0,2,4,5][room%4];
     let warmth=dining?[.69,.46,.36]:[.44,.60,.76];
     let shade=pick([dark,edge,mid]);
     const header=rr(1.13,1.48),power=light*rr(1.04,1.84);
     const pole=r()<.6?(r()<.5?-1:1):0;
     const lanterns=[1,3,7].includes(room)&&r()<.8;
     for(let a of [-1,1]){
       column(M+a*(L/2-.19),.42,.01,.36,4.93,shade);
       panel(near,M+a*(L/2-.29),.435,.41,.04,3.04,ash)
     }
     const service=arch*1.3-.3*b;
     if(!startRoad&&service>[1.21,.89,.41,.54][zone]){
       const garage=service>.96&&L>9;
       const office=!garage&&zone===2;
       const skin=garage?4:office?2+(n%2):n%2;
       let cnt=garage?1:Math.max(1,Math.floor(L/5));
       const lit=garage?[.77,.78,.86]:office?[.84,.85,.92]:[.18,.22,.28];
       panel(shell,M,.02,.04,L-.49,3.77,lit,6,skin,cnt);
       for(let k=1;k<cnt;k++)column(M+(k/cnt-.5)*L,.42,.01,.24,3.78,shade);
       panel(shell,M,.34,3.79,L-.18,1.2,mid);
       panel(near,M,.36,3.92,L-.41,.87,[.14,.16,.2],6,5,Math.round(L/2.6));
       underside(M,.19,3.78,L-.18,.37,dark);
       if(garage||office){
         column(M-L*.45,.46,1.86,1,1.06,dark);
         panel(shell,M-L*.45,.47,1.91,.9,.94,score(1.7),6,garage?7:8);
         panel(near,M,.39,3.74,L*.43,.035,bloom)
       }
       continue
     }
     panel(shell,M,.02,.05,L-.15,3.66,warmth.map(v=>v*light),2,display,L>14?2:1);
     let slices=Math.round(L/1.86);
     for(let s=1;s<slices;s++){
       let q=M+(s/slices-.5)*L;
       panel(near,q,.105,.07,.108,3.55,dark);
       panel(near,q-.037,.113,.09,.02,3.51,ash)
     }
     panel(near,M,.136,2.9,L,.118,dark);panel(near,M,.111,.06,L,.177,mid);
     panel(near,M,.12,.88,L,.12,[.085,.132,.155]);
     panel(shell,M,.63,3.55,L-.075,header,shade);
     panel(shell,M,.65,3.62,L-.28,header-.15,score(power),4,i);
     panel(near,M,.633,3.52+header,L,.24,mid);
     panel(near,M,.69,3.44,L,.154,dark);panel(near,M,.705,3.49,L*.92,.039,room%2?cream:bloom);
     underside(M,.35,3.44,L,.69,edge);
     if(pole){
       let p=M+pole*(L/2-.86);
       column(p,1.02,.17,.85,2.4,edge);
       panel(near,p,1.03,.27,.72,2.17,score(1.45),3,i)
     }
     if(dining&&lanterns){
       for(let a=0;a<Math.min(8,Math.floor(L*.7));a++){
         let p=M-L*.43+a*1.16;
         panel(near,p,.948,2.78,.37,.54,[2.12,.29,.052]);
         panel(near,p,.95,2.86,.34,.46,score(2.2),3,0);
         panel(near,p,.953,3.32,.08,.24,edge)
       }
     }
   }
   // A projecting sign case has two reading directions, a cap and two galvanized brackets.
   function blade(side,id,level,high,wide,lit){
     let u=side*(w/2-1.2),depth=wide+.58;
     for(let s of [-1,1]){
       let fx=x+tx*(u+s*.21)+nx*(.58+wide*.5),fz=z+tz*(u+s*.21)+nz*(.58+wide*.5);
       quad(shell,fx,fz,level,-s*nx,-s*nz,wide,high,edge);
       quad(shell,fx+s*tx*.017,fz+s*tz*.017,level+.088,-s*nx,-s*nz,wide-.11,high-.17,score(lit),3,id);
       for(let u0 of [.14,.84])quad(near,fx-nx*(wide*.5+.29),fz-nz*(wide*.5+.29),level+u0*high,-s*nx,-s*nz,.58,.14,ash)
     }
     panel(shell,u,depth,level,.42,high,dark);
     underside(u,.58+wide*.5,level,.42,wide,dark);
     panel(near,u,depth+.008,level+.12,.22,high-.25,score(lit*.41),3,id)
   }
   if(r()<density){
     let high=Math.min(h-5.8,rr(8.2,16.1)),wide=clip(high*.167,1.24,2.76);
     let id=zone===2?pick(business):pick(mainBrands);
     if(startRoad&&x>0&&z>36&&z<50)id=8;
     blade(-1,id,rr(5.22,5.76),high,wide,rr(1.5,3.06));
     if(r()<density*.43&&w>11&&h>22){
       let y=rr(6,10);blade(1,pick(mainBrands),y,Math.min(rr(7,12),h-y-.33),rr(1.14,2.12),rr(1.45,2.46))
     }
   }
   if(r()<density*.55&&w>10){
    let n1=Math.min(3,Math.max(0,Math.floor((h-12)/3))),b=1.8;
    for(let j=0;j<n1;j++){
      let q=w*rr(.46,.71),M=q*.5-w*.37;
      panel(shell,M,.78,5.26+j*3.41,q,b,edge);
      panel(shell,M,.802,5.38+j*3.41,q-.14,b-.21,score(rr(.82,1.89)),4,pick(mainBrands))
    }
   }
   const poster0=k===0&&Math.abs(z+15)<2&&x>14&&x<30;
   const poster1=k===0&&Math.abs(z+15)<2&&x< -14&&x>-30;
   if(poster0||poster1||r()<density*.23&&w>10){
     let id=poster0?0:poster1?3:ii(8);
     let L=Math.min(w*.81,h-8.7,rr(8.4,16.4)),H=L*rr(.88,1.19);
     if(startRoad&&id===0)id=z>0?1:6;
     if(poster0||poster1){L=Math.min(w*.91,h-8);H=L}
     let J=poster0||poster1?7.45:Math.max(7,Math.min(h-H-.91,rr(11,19)));
     let off=poster0||poster1?1.14:1.013;
     panel(shell,0,off,J,L,H,dark);panel(shell,0,off+.05,J+.14,L-.26,H-.28,score(rr(1.13,2.06)),5,id);
     panel(near,0,off+.08,J-.33,L+.1,.37,edge);
     for(let a of [-1,1])quad(near,x+tx*a*L*.5+nx*off*.5,z+tz*a*L*.5+nz*off*.5,J,-nx*a,-nz*a,off,H,edge)
   }else if(r()<density*.46&&h>15){
     let H=rr(7,15),L=H*.73,Y=h+.56;
     panel(shell,0,.02,Y,L,H,edge);
     panel(shell,0,.05,Y+.19,L-.28,H-.38,score(rr(1,1.81)),5,ii(8));
     for(let a of [-1,0,1])panel(near,L*.4*a,-.3,h,.21,H+.6,edge);
   }else if(r()<.24&&h>18){
     panel(shell,0,.44,h-3.66,w*.91,2.6,score(rr(.86,1.51)),4,zone===2?pick(business):pick(mainBrands))
   }
 }
 function block(I,J){
   let X=120*I+60,Z=120*J+60;
   let core=Math.hypot(X,Z),zone=core<232?0:core<366?1:X>155?2:3;
   let id=(Math.floor(I/2)+3)*6+Math.floor(J/2)+3;
   if(!cells.has(id))cells.set(id,{x:Math.floor(I/2)*240+120,z:Math.floor(J/2)*240+120,shell:[],near:[]});
   let tile=cells.get(id);shell=tile.shell;near=tile.near;
   let c0=rr(14,20),c1=rr(14,20),c2=rr(14,20),c3=rr(14,20);
   function land(x,z,w,d,edges){
     const coarse=shell.length,detail=near.length;
     let h=4.96+Math.floor(zone===0?rr(5,16):zone===2?rr(6,22):zone===1?rr(3,14):rr(2,10))*3.34;
     if(x>0&&x<52&&z<0&&z> -120)h=Math.min(35,h);
     if(Math.abs(x)<34&&z> -38&&z<1)h=31.68;
     if(Math.abs(x)<34&&z>0&&z<96)h=Math.max(26,h);
     let arch=r(),n=zone===2?ii(7):zone===3?8+ii(8):ii(16),amp=rr(.13,.33);
     let hue=[amp*.82,amp*.92,amp*1.24];
     for(let k=0;k<4;k++){
       let [tx,tz]=sides[k],a=(k%2?w:d)*.5;
       let c=k===0?.94:k===1?.61:k===2?.85:.74;
       face(x-tz*a,z+tx*a,k%2?d:w,h,k,zone,n,arch,hue.map(v=>v*c),false,edges.includes(k));
     }
     const nkey=Math.abs(Math.sin(x*45.34+z*53.17)*88327)%1;
     const station=x<0&&Math.abs(x)<31&&Math.abs(z+145)<6;
     roof(x,z,w,d,h,r(),station||nkey>=.44||nkey<.165);
     if(!(J===-2&&Math.abs(z+180)<d*.5+6.3)){
       const k=edges[0], [tx,tz]=sides[k], nx=-tz,nz=tx;
       const width=k%2?d:w,depth=k%2?w:d;
       if(!station&&nkey<.43&&width>9){
         const rim=(depth-2.6)*.5;
         const gx=x+nx*rim,gz=z+nz*rim;
         prism(near,gx,gz,h+.02,k%2?2.36:width-.8,k%2?width-.8:2.36,.4,dark);
         quad(near,gx,gz,h+.42,tx,tz,width-.8,0,[.023,.025,.028],0,0,1,1,-2.36);
         gardens.push({x:gx,z:gz,y:h+.42,yaw:k*Math.PI*.5,w:width-1.2,depth:2.36})
       }
       sites.push({x,z,h,w,d,k,edges,key:nkey,arch})
     }
     // Substitute shorter service lots alongside the elevated line. Retain
     // the random stream so unrelated neighbourhoods stay stable.
     if(J===-2&&Math.abs(z+180)<d*.5+6.3){
       shell.length=coarse;near.length=detail;
       for(let s of [-1,1]){
         let avail=s*(z+180)+d*.5-6.12;
         if(avail<.28)continue;
         let Zc=-180+s*(6.12+avail*.5),H=Math.min(h,12.7);
         prism(shell,x,Zc,0,w,avail,H,dark);
         sites.push({substation:true,x,z:-180+s*6.12,w,h:H,s});
         quad(shell,x,Zc,H,1,0,w,0,edge,0,0,1,1,-avail);
         if(avail<1.61)continue;
         for(let k of edges){
           const [tx,tz]=sides[k],Xc=x-tz*(w*.5+.047);
           quad(shell,Xc,Zc,.12,tx,tz,avail-.17,3.65,[.27,.32,.38],6,n%2,Math.max(1,Math.floor(avail/5)));
           quad(shell,Xc,Zc,4.32,tx,tz,avail-.19,H-4.58,[.13,.16,.23],1,12,Math.max(.25,Math.round(avail/3)/4),.5);
           quad(near,Xc,Zc,3.81,tx,tz,avail-.2,.31,mid)
         }
       }
     }
   }
   land(X+45-c0*.5,Z+45-c0*.5,c0,c0,[0,1]);land(X+45-c1*.5,Z-45+c1*.5,c1,c1,[1,2]);
   land(X-45+c2*.5,Z-45+c2*.5,c2,c2,[2,3]);land(X-45+c3*.5,Z+45-c3*.5,c3,c3,[3,0]);
   let list=[c0,c1,c2,c3];
   for(let k=0;k<4;k++){
     let p=-45+list[(k+3)%4]+.44,end=45-list[k]-.44;
     let [tx,tz]=sides[k],N=Math.max(2,Math.round((end-p)/rr(12.7,20.6)));
     while(N>0){
       let w=(end-p)/N*(N===1?1:rr(.78,1.2)),d=rr(11.7,17.3),q=(45-d*.5)-rr(0,1.29);
       land(X+tx*(p+w*.5)-tz*q,Z+tz*(p+w*.5)+tx*q,k%2?d:w-.37,k%2?w-.37:d,[k]);
       p+=w;N--
     }
   }
   if(X===60&&Z===-60)return;
   // Record the available buildable envelope for a Blender tower.
   if(J===-2)Z+=I%2===0?17.4:-17.4;
   sites.push({spire:true,x:X,z:Z,w:rr(24,37),d:J===-2?19.3:rr(24,34),
     h:zone===3?rr(52,96):zone===2?rr(89,188):rr(54,143),zone,key:r()});
 }
 function plaza(I){
   const X=120*I+60,Z=420;
   const tile=cells.get((Math.floor(I/2)+3)*6+4);
   shell=tile.shell;near=tile.near;
   const mats=[[.48,.026,.012],[.02,.12,.26],[.41,.16,.015],[.06,.23,.18]];
   function booth(k,u,l,awning,ad){
     const [tx,tz]=sides[k],nx=-tz,nz=tx;
     let x=X+tx*u+nx*41.66,z=Z+tz*u+nz*41.66;
     const canvas=mats[awning%4],a=k%2===1;
     function stripe(h,w,H,depth,col,K=0,idx=0,off=0){
       quad(shell,x+nx*depth+tx*off,z+nz*depth+tz*off,h,tx,tz,w,H,col,K,idx)
     }
     prism(shell,x,z,.07,a?5.78:l,a?l:5.78,3.33,edge);
     quad(shell,x,z,3.42,tx,tz,l+.38,0,canvas,0,0,1,1,-6.41);
     stripe(.25,l-.25,2.37,2.94,[.85,.62,.43],2,[3,7,2,1,4,6][awning%6]);
     stripe(.2,l-.01,.79,3.15,canvas.map(x=>x*.39));
     stripe(.98,l,.12,3.28,ash);
     stripe(2.54,l,.38,3.15,canvas);
     for(let m=0;m<10;m++)stripe(2.54,l/20,.38,3.166,[.5,.43,.32],0,0,l*(m/10-.475));
     for(let m=-3;m<=3;m++)stripe(.21,.053,.76,3.165,mid,0,0,m*l/8);
     stripe(2.92,l+.32,.46,3.26,canvas);
     stripe(3.33,l,.06,3.31,cream);
     stripe(2.64,Math.min(l*.81,4.43),.81,3.36,[1.84,1.49,1.12],4,ad);
     for(let s of [-1,1]){
       stripe(.06,.19,3.38,3.2,dark,0,0,s*(l*.5-.08));
       stripe(1.91,.33,.63,3.34,[2.93,.39,.14],0,0,s*l*.38);
       stripe(2.02,.29,.42,3.35,score(2),3,ad,s*l*.38)
       const sx=x+tx*s*(l*.5+.012),sz=z+tz*s*(l*.5+.012);
       quad(shell,sx,sz,.14,-s*nx,-s*nz,5.66,3.2,[.14,.18,.24],6,5,2);
       quad(shell,sx+tx*s*.024,sz+tz*s*.024,.31,-s*nx,-s*nz,2.55,2.8,[.66,.64,.59],5,(ad+k)%8);
       for(let h of [-1,1])quad(near,sx+tx*s*.028+nx*h*2.26,sz+tz*s*.028+nz*h*2.26,.24,-s*nx,-s*nz,.27,3.05,canvas)
     }
     quad(near,x-2.95*nx,z-2.95*nz,.25,-tx,-tz,l*.91,2.84,[.19,.21,.23],6,0,2)
   }
   quad(shell,X,Z,.112,1,0,90,0,[.043,.059,.086],0,0,1,1,-90);
   for(let s of [-1,1]){
     for(let a of [35,37.2,40]){
       quad(near,X+s*a,Z,.127,1,0,.16,0,ash,0,0,1,1,-90);
       quad(near,X,Z+s*a,.128,1,0,90,0,ash,0,0,1,1,-.16)
     }
   }
   if(I===-1){
    // Ticket kiosks, food stalls and a paved square under the wheel.
    for(let k=0;k<4;k++){
     for(let i=0;i<6;i++){
       let u=[-34,-25,-16,16,25,34][i];
       booth(k,u,7.68,i+k,[0,9,5,18,27,13][(i+k)%6])
     }
     let [tx,tz]=sides[k];
     for(let t of [-1,1]){
       let x=X+t*tx*10.69-tz*42,z=Z+t*tz*10.69+tx*42;
       prism(shell,x,z,.1,1.32,1.32,5.7,mid);
       prism(shell,x,z,5.8,1.52,1.52,.32,cream);
       quad(shell,x-tz*.69,z+tx*.69,.9,tx,tz,1.08,4.62,score(1.66),3,18)
     }
    }
   }else{
     // Low arcade keeps the wheel visible from the westbound intersection.
     for(let j=0;j<5;j++){
       let x=X-34+j*17,w=16.2,d=40;
       prism(shell,x,395,.1,w,d,9.7,edge);
       quad(shell,x,395,9.8,1,0,w,0,mid,0,0,1,1,-d);
       for(let s of [-1,1]){
         quad(shell,x,395+s*20.04,.2,s,0,w-.21,3.9,[.41,.55,.79],2,j%2?0:4,2);
         quad(shell,x,395+s*20.09,4.18,s,0,w-.26,5.47,[.13,.16,.19],1,j,1.5,.5);
         quad(shell,x,395+s*20.24,4.17,s,0,w-.8,1.59,score(1.04),4,[8,17,28,25,5][j]);
         quad(near,x,395+s*20.41,4.12,s,0,w,.11,j%2?cream:bloom)
       }
     }
     for(let k of [1,3]){
       let x=X+(k===1?42.16:-42.16);
       quad(shell,x,395,.16,0,k===1?-1:1,39.92,9.5,score(.19),1,7,3,.75);
       for(let i=0;i<3;i++)booth(k,(k===1?-1:1)*(4+i*13),11.43,i+k,[22,12,5][i])
     }
     for(let i=0;i<8;i++)booth(0,-35+i*10,8.29,i,[9,25,4,22,0,27,19,18][i]);
     for(let k=-1;k<=1;k++){
       let x=X+k*19;
       prism(shell,x,435,.14,14,13,2.5,steelPlinth);
       quad(shell,x,435,2.67,1,0,14.3,0,ash,0,0,1,1,-13.3);
       quad(near,x,441.6,1.82,1,0,13.6,.12,cream)
     }
   }
 }
 const steelPlinth=[.032,.046,.071];
 for(let i=-6;i<6;i++)for(let j=-6;j<6;j++)if((i!==0||j!==-3)&&!(Math.abs(i+.5)<1&&Math.abs(j+.5)<1)&&!(i===-3&&Math.abs(j+.5)<5)){
   if(j===3&&(i===-1||i===0)){
      let id=(Math.floor(i/2)+3)*6+4;
      const a=cells.get(id),coarse=a?.shell.length||0,detail=a?.near.length||0;
      const ns=sites.length,ng=gardens.length;block(i,j);sites.length=ns;gardens.length=ng;const batch=cells.get(id);
      batch.shell.length=coarse;batch.near.length=detail;plaza(i)
   }else block(i,j)
 }
 const wheel=observationWheel(scene,uniforms);

 function batches(list,X,Z,close){
   let geo=new T.InstancedBufferGeometry();
   geo.setAttribute('position',new T.Float32BufferAttribute([0,0,0,1,0,0,1,1,0,0,1,0],3));geo.setIndex([0,1,2,0,2,3]);
   let src=new T.InstancedInterleavedBuffer(new Float32Array(list),18);
   ['span','edge','tile','coat','rice'].forEach((name,i)=>geo.setAttribute(name,new T.InterleavedBufferAttribute(src,i===4?2:4,i*4)));
   geo.instanceCount=src.count;
   geo.boundingSphere=new T.Sphere(new T.Vector3(X,close?34:84,Z),close?174:190);
   let mesh=new T.Mesh(geo,mat);mesh.name=close?'Storefront detailing':'Architecture';
   mesh.matrixAutoUpdate=false;group.add(mesh);
   holder.push({mesh,X,Z,dist:close?296:563})
 }
 for(let tile of cells.values()){batches(tile.shell,tile.x,tile.z,false);batches(tile.near,tile.x,tile.z,true)}
 cells.clear();shell=near=null;
 return {group,update(dt,time,camera,wet){
   uniforms.wet.value=wet;uniforms.slowTime.value=time*.59;
   wheel.visible=(camera.position.x+60)**2+(camera.position.z-420)**2<470*470;
   for(let {mesh,X,Z,dist} of holder)mesh.visible=(X-camera.position.x)**2+(Z-camera.position.z)**2<dist*dist
 }}
};
