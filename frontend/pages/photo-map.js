/* photo-map.js —— NWEB 地图与搜索：照片地图（聚合点、筛选条、地图筛选面板、底部抽屉） 的页面代码。
   从 nweb.tpl.html 原样抽出（T-411 第一步，产物逐字节不变）；构建时 pages_inline.py 按模板里的 PAGE 占位（文件名#段名）原位换回。
   结构树：~/DigitaqAgent/kit-staging/handover/sdk-round-1206/NWEB-地图与搜索/结构树.md */
/*@@seg:map*/
/* ================= b76 (FI6, 2026-11-17): Immich photo map =================
   Contract: nweb-backend/docs/23 section 7 (GET /api/photos/map/markers; nearby = the timeline endpoints with ?bbox=W,S,E,N).
   Only with features.map. A Photos view ("map", reached from the Library page like Immich's Library -> map), full height of the page.
   - Points are clustered on a 64 px grid at the current zoom (recomputed on every move; only the visible part gets markers).
     A cluster = a round thumbnail of one of its photos + the count. Tap = "photos around here": a sheet with those photos by day
     (bbox of the cluster's points, the month list of the timeline endpoint, months outside the time range skipped), tap one = viewer;
     closing the viewer returns to the sheet. "Zoom in here" fits the map to the cluster.
   - Filters (Immich's map settings): favourites only, include partners' photos (with features.partners), time range
     (all / 30 days / 1 year / 3 years / custom dates). Time is a filter: the Stable marker endpoint gives no time per point.
   - Base map: the existing Leaflet map of docs/06 (gmap); the demo uses b52's schematic base map. Live without a map configured:
     a plain notice, nothing else. The Leaflet map lives in one node that is moved into the view on every draw (never rebuilt). */
IC.mzflt={{I:sliders-horizontal}};IC.mzpin={{I:map-pin}};IC.mzzoom={{I:zoom-in}};
var MZ={node:null,m:null,pts:null,q:{fav:false,range:"all",from:"",to:"",partners:true},key:"",busy:false,err:null,mk:[],near:null,ro:null,trunc:false,first:true};
function mzOn(){return phxImm()&&phxHas("map")}
/* ---- data ---- */
function mzRange(q){var now=Date.now(),D=864e5,a=null,b=null;if(q.range==="30d")a=now-30*D;else if(q.range==="1y")a=now-365*D;else if(q.range==="3y")a=now-3*365*D;
 else if(q.range==="custom"){var f=pplYmd(q.from),e=pplYmd(q.to);if(f)a=new Date(f[0],f[1]-1,f[2]).getTime();if(e)b=new Date(e[0],e[1]-1,e[2],23,59,59,999).getTime()}
 return{after:a,before:b}}
/* full ISO with seconds and this device's offset, e.g. 2026-01-01T00:00:00+09:00 (the backend rejects shortened forms; docs/23 change 11-17) */
function mzIso(ms){var d=new Date(ms),o=-d.getTimezoneOffset(),a=Math.abs(o);return d.getFullYear()+"-"+tlP2(d.getMonth()+1)+"-"+tlP2(d.getDate())+"T"+tlP2(d.getHours())+":"+tlP2(d.getMinutes())+":"+tlP2(d.getSeconds())+(o<0?"-":"+")+tlP2(Math.floor(a/60))+":"+tlP2(a%60)}
function mzQuery(){var q=MZ.q,r=mzRange(q),o={};if(q.fav)o.fav=1;if(r.after!=null)o.takenAfter=mzIso(r.after);if(r.before!=null)o.takenBefore=mzIso(r.before);if(phxHas("partners"))o.partners=q.partners?1:0;return o}
(function(){var X=API.photosx,t0=X.timeline,b0=X.bucket;
 X.mapMarkers=function(q){return API.live?areq("GET","/api/photos/map/markers"+phxQS(q)):phxLater(220,function(){return MZD.markers(q)})};
 X.timeline=function(q){if(q&&q.bbox&&!API.live)return phxLater(120,function(){return MZD.tl(q)});return t0.apply(X,arguments)};
 X.bucket=function(key,q){if(q&&q.bbox&&!API.live)return phxLater(140,function(){return MZD.bucket(key,q)});return b0.apply(X,arguments)}})();
function mzLoad(){var q=mzQuery(),k=JSON.stringify(q);if(MZ.busy===k)return;MZ.busy=k;MZ.err=null;mzStatus();
 API.photosx.mapMarkers(q).then(function(r){if(MZ.busy!==k)return;MZ.busy=false;MZ.key=k;MZ.trunc=!!(r&&r.truncated);MZ.owners=r&&Array.isArray(r.owners)?r.owners:null;MZ.own=null;
  MZ.pts=(r&&r.items||[]).filter(function(p){return p&&isFinite(p.lat)&&isFinite(p.lng)&&Math.abs(p.lat)<=90&&Math.abs(p.lng)<=180}).map(function(p){return{id:p.id,lat:+p.lat,lng:+p.lng,city:p.city||null,o:p.ownerId!=null&&p.ownerId!==""?String(p.ownerId):null,wx:(+p.lng+180)/360,wy:pmMy(+p.lat)}});
  if(MZ.m&&MZ.first&&MZ.pts.length){MZ.first=false;mzFit(MZ.pts,false)}mzMarks();mzStatus()},
  function(e){if(MZ.busy!==k)return;MZ.busy=false;lmerr(e);MZ.err=e;mzStatus()})}
/* ---- view ---- */
function mzNode(){if(MZ.node)return MZ.node;var d=document.createElement("div");d.className="mzw";d.id="mzw";d.setAttribute("data-c","VStack");d.setAttribute("data-spacing","0");
 /* T-411：M2 筛选条＝HStack；M3 地图＝Map 容器（[data-map-host] 放 Leaflet，Overlay 槽叠图例 tl／缩放 tr／状态 c）；尺寸、位置全由素材库容器给 */
 d.innerHTML='<div class="mzbar" data-c="HStack" data-justify="leading"><button class="glass cap txt press" data-mzflt="1" aria-haspopup="dialog" data-icon>'+IC.mzflt+"<span>"+t("mz.filters")+'</span></button><span class="mzsum" id="mzsum" aria-live="polite"></span></div>'+
  '<div class="mzmap" id="mzmap" data-c="Map"><div class="mzm" id="mzm" data-map-host role="application" aria-label="'+mdesc(t("photos.view.map"))+'"></div>'+
  '<div data-c="Overlay" data-align="fill"><div data-slot="tl" class="mzlg" id="mzlg" hidden></div><div data-slot="tr" class="mzzm" id="mzzm"><button type="button" class="round mzzb press" data-mzz="in" aria-label="'+mdesc(t("geo.zoomIn"))+'" title="'+mdesc(t("geo.zoomIn"))+'">+</button><button type="button" class="round mzzb press" data-mzz="out" aria-label="'+mdesc(t("geo.zoomOut"))+'" title="'+mdesc(t("geo.zoomOut"))+'">\u2212</button></div><div data-slot="c"><div class="mzst" id="mzst" hidden></div></div></div></div>'; /* T-293 返修 ⑤：张数只写在标题下的 .mzsum 一处，底部不放悬浮面板（8.5 第 4 条） */
 return MZ.node=d}
function mzRender(el){var d=mzNode();el.innerHTML="";el.appendChild(d);
 if(!MZ.m&&!MZ.mbusy){MZ.mbusy=true;var mel=d.querySelector(".mzm");
  gmap(mel,{lat:35.68,lng:139.76,zoom:5,zoomBtns:false}).then(function(m){MZ.mbusy=false;if(!m)return;MZ.m=m;m.setMinZoom(2);if(!API.live||m._cf&&m._cf.tileProvider==="demo")pmBigLayer(m);
    m.on("moveend",mzMarks);m.on("zoomend",mzZoomUi);m.getContainer().querySelectorAll(".leaflet-bottom").forEach(function(lb){lb.setAttribute("data-map-lift","")});mzZoomUi();if(MZ.pts&&MZ.pts.length&&MZ.first){MZ.first=false;mzFit(MZ.pts,false)}mzMarks();setTimeout(function(){if(MZ.m===m)m.invalidateSize()},300)},
   function(e){MZ.mbusy=false;MZ.off=e&&e.code||"map_off";mzStatus()})}
 else if(MZ.m){if(GMAPS.indexOf(MZ.m)<0)GMAPS.push(MZ.m);setTimeout(function(){if(MZ.m){MZ.m.invalidateSize();mzMarks()}},0)}
 if(MZ.key!==JSON.stringify(mzQuery())&&!MZ.busy)mzLoad();else mzStatus();
}
/* T-411：地图尺寸由 Map 容器量（--dq-map-w／--dq-map-h），变了派发 dqmapsize；这里只通知 Leaflet 重算（它的 resize 事件再重画热力层） */
document.addEventListener("dqmapsize",function(e){if(e.target&&e.target.id==="mzmap"&&MZ.m)MZ.m.invalidateSize()});
function mzZoomUi(){var m=MZ.m,b=document.querySelectorAll("#mzzm [data-mzz]");if(!m||!b.length)return;b[0].disabled=m.getZoom()>=m.getMaxZoom();b[1].disabled=m.getZoom()<=m.getMinZoom()}
function mzStatus(){var s=$("mzst"),sm=$("mzsum");if(!s)return;var msg="",cls="";
 if(MZ.off){msg=t(MZ.off==="map_unsupported"?"mz.unsupported":"mz.off");cls="off"}
 else if(MZ.err){msg=errText(MZ.err)+' <button class="glass cap txt press" data-mzretry="1">'+t("common.retry")+"</button>";cls="err"}
 else if(MZ.pts&&!MZ.pts.length&&!MZ.busy)msg=t(mzFiltered()?"mz.noneF":"mz.none");
 s.hidden=!msg;s.className="mzst "+cls;s.innerHTML=msg;
 if(sm)sm.textContent=MZ.busy?t("common.loading"):MZ.pts?t("mz.countN",{n:MZ.pts.length})+(mzFiltered()?" · "+mzFDesc():"")+(MZ.trunc?" · "+t("mz.trunc"):""):""}
function mzFiltered(){var q=MZ.q;return q.fav||q.range!=="all"||phxHas("partners")&&!q.partners}
function mzFDesc(){var q=MZ.q,a=[];if(q.fav)a.push(t("mz.f.fav"));if(q.range!=="all")a.push(q.range==="custom"?[q.from,q.to].filter(Boolean).join(" – "):t("mz.r."+q.range));if(phxHas("partners")&&!q.partners)a.push(t("mz.f.mineOnly"));return a.join(" · ")}
function mzFit(P,anim){var m=MZ.m;if(!m||!P.length)return;var sz=m.getSize(),F=pmFit(P,sz.x||320,sz.y||320,{big:1,px:.12,py:.12,minPad:40,zmax:15,zmin:2});   /* b52's fit: antimeridian-aware (Japan + Hawaii is one Pacific view) */
 m.setView([F.clat,F.clng],F.z,{animate:!!anim&&!gsRM()})}
/* ---- b87 (MN1, 2026-11-17): "places I've been" map, one colour per account; replaces b76's thumbnail clusters and the "photos around here" sheet ----
   Product decision (a map like the Immich app, colours per account, a drawer with the count and the photos by month) and a later follow-up:
   not a heat map's glow but "filled in with photos" - painted where the photos are, the land and coastlines still clearly visible.
   - Drawing: one canvas in Leaflet's overlay pane, 25 % larger than the map on every side, redrawn on every moveend / resize. Every photo paints a
     solid disc of HZM (600) metres radius at its spot, converted to pixels for the zoom, at least 2.5 px (a lone photo is a small dot), at most
     12-14 px (zoomed in, spots separate). No blur, so nothing bleeds over the coast at country level. All accounts' discs go opaque onto one
     layer (the account with the most photos last, so on top; no darker or muddy overlaps), laid on the map at 70 % opacity. Points are binned into cells of 0.6 r first
     (50,000 points = at most one disc per cell). During a zoom animation the canvas is scaled like Leaflet's image overlay.
   - Whose photo: marker.ownerId (+ the response's optional owners:[{id,name}]); without ownerId every point is one colour (see MN1-DELIVERY: the
     backend has to add it).
   - Tap a painted spot: zoom in two levels there (street level: open the drawer). The drawer: count of the points in view (from the markers, instant);
     opened, it lists the photos in the visible box through the timeline endpoints with ?bbox= (docs/23 section 7), months outside the time
     filter skipped; a box wider / taller than 90 degrees or across the date line is not asked for ("zoom in"). */
IC.mzup={{I:chevron-up}};
/* one solid colour per account (mine warm, partners blue / green / purple / teal / pink) */
var HZW="255,122,0",HZC=["30,110,245","16,160,90","130,70,225","0,150,170","225,50,130"],HZA=.7,HZM=22000,HZK={};
/* T-009: land outlines for the fill. /assets/land.bin = Natural Earth 10m land + minor islands + lakes (public domain, simplified, vendor/land/build_land.py),
   gzip, loaded the first time the map draws. Rings are kept in Mercator world units (0..1) with their boxes; mzMarks clips the account layer to land (even-odd) and cuts the lakes out. */
var HL={rings:null,lakes:null,crings:null,clakes:null,busy:false,off:false};
function hzLand(){if(HL.rings||HL.busy||HL.off)return;HL.busy=true;
 fetch(asset("assets/land.bin")).then(function(r){if(!r.ok)throw 0;return new Response(r.body.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer()}).then(function(ab){
  var b=new Uint8Array(ab),o=2,X=0,Y=0;function vi(){var v=0,m=1,c;do{c=b[o++];v+=(c&127)*m;m*=128}while(c&128);return v}
  function u32(){var v=b[o]|b[o+1]<<8|b[o+2]<<16|b[o+3]*16777216;o+=4;return v}
  function set(){var n=u32(),L=[];X=Y=0;for(var i=0;i<n;i++){var k=vi(),x=new Float64Array(k),y=new Float64Array(k),a=1,c=1,e=0,d=0;
    for(var j=0;j<k;j++){var dx=vi(),dy=vi();X+=dx&1?-(dx+1)/2:dx/2;Y+=dy&1?-(dy+1)/2:dy/2;x[j]=X/1e4/360;y[j]=pmMy(Y/1e4-90);
     if(j===0){a=c=x[0];e=d=y[0]}else{if(x[j]<a)a=x[j];if(x[j]>c)c=x[j];if(y[j]<e)e=y[j];if(y[j]>d)d=y[j]}}
    L.push({x:x,y:y,b:[a,e,c,d]})}return L}
  HL.rings=set();HL.lakes=set();HL.crings=set();HL.clakes=set();HL.busy=false;if(MZ.m)mzMarks()},function(){HL.busy=false;HL.off=true})}
/* the land (or lakes) of the visible window as one path, in canvas pixels (x0,y0 = world pixel of the canvas corner); points closer than .8 px to the last one are skipped */
function hzPath(L,Wd,x0,y0,CW,CH,sc){var P=new Path2D(),n=0;
 for(var i=0;i<L.length;i++){var R=L[i],b=R.b;
  for(var k=-1;k<=1;k++){var ax=(b[0]+k)*Wd-x0,cx=(b[2]+k)*Wd-x0,ay=b[1]*Wd-y0,cy=b[3]*Wd-y0;if(cx<0||ax>CW||cy<0||ay>CH)continue;
   var px=0,py=0,xs=R.x,ys=R.y,m=xs.length;
   for(var j=0;j<m;j++){var X=((xs[j]+k)*Wd-x0)*sc,Y=(ys[j]*Wd-y0)*sc;
    if(j===0){P.moveTo(X,Y);px=X;py=Y}else if(Math.abs(X-px)+Math.abs(Y-py)>=.8*sc||j===m-1){P.lineTo(X,Y);px=X;py=Y}}
   P.closePath();n++}}
 return n?P:null}
function hzSwatch(c){return"rgb("+c+")"}
/* accounts in the loaded points (legend: me first, then the partners in the owners order) */
function hzOwners(){var P=MZ.pts||[];if(MZ.own&&MZ.own.P===P)return MZ.own;var me=PHX.me(),cnt={},ids=[],named={};
 (MZ.owners||[]).forEach(function(o){if(o&&o.id!=null)named[String(o.id)]=o});
 P.forEach(function(p){var k=p.o==null?"":p.o;if(!(k in cnt)){cnt[k]=0;ids.push(k)}cnt[k]++});
 var one=ids.length<=1||ids.every(function(k){return k===""||k===me}),O=[];
 if(one)O=[{id:"*",me:true,name:t("mz.own.me"),pal:HZW,n:P.length}];
 else{var order=(MZ.owners||[]).map(function(o){return String(o.id)}).filter(function(k){return k in cnt});ids.filter(function(k){return k!==""&&order.indexOf(k)<0}).sort().forEach(function(k){order.push(k)});
  var pi=0;order.forEach(function(k){if(k===me)return;var o=named[k];O.push({id:k,me:false,name:o&&o.name||t("mz.own.partnerN",{n:pi+1}),pal:HZC[pi%HZC.length],n:cnt[k]});pi++});
  if(me in cnt||""in cnt)O.push({id:me,me:true,name:t("mz.own.me"),pal:HZW,n:(cnt[me]||0)+(cnt[""]||0)});
}
 var ix={};O.forEach(function(o,i){ix[o.id]=i});return MZ.own={P:P,O:O,ix:ix,one:one,me:me}}
function hzEnsure(m){if(m._hz)return m._hz;var c=document.createElement("canvas");c.className="mzhz"+(m._zoomAnimated?" leaflet-zoom-animated":"");c.setAttribute("data-map-layer","");c.setAttribute("aria-hidden","true");m.getPanes().overlayPane.appendChild(c);
 var H=m._hz={c:c,b:null,gray:document.createElement("canvas")};
 m.on("zoomanim",function(e){if(!H.b)return;LF.DomUtil.setTransform(c,m._latLngBoundsToNewLayerBounds(H.b,e.zoom,e.center).min,m.getZoomScale(e.zoom))});
 m.on("resize",function(){if(H.rz)return;H.rz=requestAnimationFrame(function(){H.rz=0;mzMarks()})});m.on("click",hzTap);return H}
/* x of a point on the world copy nearest the centre (views across the date line keep their points) */
function hzX(p,c0,Wd){var dl=p.lng-c0;return(p.wx+(dl>180?-1:dl<-180?1:0))*Wd}
function mzMarks(){var m=MZ.m;if(!m||!MZ.node||!MZ.node.isConnected)return;var T0=performance.now(),H=hzEnsure(m),sz=m.getSize(),w=sz.x,h=sz.y;if(!w||!h)return;
 var px=w*.25,py=h*.25,CW=w+2*px,CH=h+2*py,dpr=Math.min(2,window.devicePixelRatio||1),sc=CW*CH*dpr*dpr>4e6?Math.sqrt(4e6/(CW*CH)):dpr,c=H.c,cw=Math.ceil(CW*sc),ch=Math.ceil(CH*sc);
 if(c.width!==cw||c.height!==ch){c.width=cw;c.height=ch}
 LF.DomUtil.setPosition(c,m.containerPointToLayerPoint([-px,-py]));H.b=LF.latLngBounds(m.containerPointToLatLng([-px,-py]),m.containerPointToLatLng([w+px,h+py]));
 var z=m.getZoom(),Wd=256*Math.pow(2,z),pb=m.getPixelBounds(),x0=pb.min.x-px,y0=pb.min.y-py,c0=m.getCenter(),P=MZ.pts||[],
  /* every photo paints a disc of HZM (22 km) radius around its spot, in pixels for the zoom: never under 16-20 px (at country level a spot is still a patch,
     not a dot) and never over 48-64 px (zoomed in, the spots separate instead of swelling); the discs are then cut to the land outline (below), so what stays is
     the part of the area that is land: the coast shows */
  mpp=40075016.686*Math.cos(c0.lat*Math.PI/180)/Wd,wd=lpwide(),r=Math.max(wd?20:16,Math.min(wd?64:48,HZM/mpp)),G=Math.max(1,r*.5),gc=Math.ceil(CW/G),gr=Math.ceil(CH/G),
  OW=hzOwners(),O=OW.O,A=O.map(function(){return new Uint8Array(gc*gr)}),vis=O.map(function(){return 0}),tot=0,used=O.map(function(){return 0}),vb=[999,99,-999,-99];
 for(var i=0;i<P.length;i++){var p=P[i],X=hzX(p,c0.lng,Wd)-x0,Y=p.wy*Wd-y0;if(X<0||Y<0||X>=CW||Y>=CH)continue;var oi=OW.one?0:OW.ix[p.o==null||p.o===""?OW.me:p.o];if(oi==null)oi=O.length-1;
  A[oi][((Y/G)|0)*gc+((X/G)|0)]=1;used[oi]=1;if(X>=px&&X<px+w&&Y>=py&&Y<py+h){vis[oi]++;tot++;var L1=(X+x0)/Wd*360-180;if(p.lat<vb[1])vb[1]=p.lat;if(p.lat>vb[3])vb[3]=p.lat;if(L1<vb[0])vb[0]=L1;if(L1>vb[2])vb[2]=L1}}
 var g=c.getContext("2d"),gy=H.gray;if(gy.width!==cw||gy.height!==ch){gy.width=cw;gy.height=ch}var gx=gy.getContext("2d");g.clearRect(0,0,cw,ch);gx.clearRect(0,0,cw,ch);
 /* solid discs, all accounts on one opaque layer, then the layer at HZA opacity (no darker / muddy overlaps);
    the account with the most photos last (on top); where several accounts were at the same spot the later ones are drawn smaller (66 %, 32 %), so every colour shows (a ring/core), and an account alone somewhere shows in full size */
 var ord=O.map(function(o,i){return i}).sort(function(a,b){return O[a].n-O[b].n});
 ord.forEach(function(oi,pi){if(!used[oi])return;var a=A[oi];gx.fillStyle="rgb("+O[oi].pal+")";gx.beginPath();
  for(var j=0;j<a.length;j++){if(!a[j])continue;var k=0;for(var q=0;q<pi;q++)if(A[ord[q]][j])k++;var rr=r*sc*(1-.34*k),cx=((j%gc)+.5)*G*sc,cy=(((j/gc)|0)+.5)*G*sc;gx.moveTo(cx+rr,cy);gx.arc(cx,cy,rr,0,6.2832)}
  gx.fill()});
 /* cut to land and lakes; a spot that the coarse outline puts in the water keeps a 3 px dot, so a photo in view is always painted */
 hzLand();var lo=Wd<24000,lp=HL.rings&&hzPath(lo?HL.crings:HL.rings,Wd,x0,y0,CW,CH,sc);
 if(lp){gx.globalCompositeOperation="destination-in";gx.fill(lp,"evenodd");var lk=hzPath(lo?HL.clakes:HL.lakes,Wd,x0,y0,CW,CH,sc);if(lk){gx.globalCompositeOperation="destination-out";gx.fill(lk,"evenodd")}gx.globalCompositeOperation="source-over";
  O.map(function(o,i){return i}).sort(function(a,b){return O[a].n-O[b].n}).forEach(function(oi){if(!used[oi])return;var a=A[oi];gx.fillStyle="rgb("+O[oi].pal+")";gx.beginPath();
   for(var j=0;j<a.length;j++){if(!a[j])continue;var cx=((j%gc)+.5)*G*sc,cy=(((j/gc)|0)+.5)*G*sc;gx.moveTo(cx+3*sc,cy);gx.arc(cx,cy,3*sc,0,6.2832)}gx.fill()})}
 g.globalAlpha=HZA;g.drawImage(gy,0,0);g.globalAlpha=1;
 MZ.vb=tot?vb:null;MZ.hz={ms:Math.round(performance.now()-T0),r:Math.round(r*10)/10,mpp:mpp,pts:P.length,vis:tot,byOwner:O.map(function(o,i){return{id:o.id,name:o.name,n:vis[i]}}),sc:sc,cw:cw,ch:ch};
 hzLegend(OW);mzDrCount(tot);mzDrSync()}
function hzLegend(OW){var el=$("mzlg");if(!el)return;if(OW.one||OW.O.length<2){el.hidden=true;el.innerHTML="";return}
 el.hidden=false;el.innerHTML=OW.O.slice().sort(function(a,b){return(b.me?1:0)-(a.me?1:0)}).map(function(o){return'<span class="mzlgi"><i style="background:'+hzSwatch(o.pal)+'"></i>'+imesc(o.name)+"</span>"}).join("")}
/* tap a painted spot: closer (street level: the drawer opens) */
function hzTap(e){var m=MZ.m;if(!m||!MZ.pts)return;var cp=e.containerPoint,z=m.getZoom(),Wd=256*Math.pow(2,z),pb=m.getPixelBounds(),c0=m.getCenter().lng,R2=Math.pow(Math.max(22,MZ.hz?MZ.hz.r:0),2),n=0,P=MZ.pts;
 for(var i=0;i<P.length;i++){var dx=hzX(P[i],c0,Wd)-pb.min.x-cp.x,dy=P[i].wy*Wd-pb.min.y-cp.y;if(dx*dx+dy*dy<=R2){n++;break}}
 if(!n)return;if(z<15)m.setView(e.latlng,Math.min(16,z+2),{animate:!gsRM()});else mzDrOpen(true)}
/* ---- the bottom drawer ---- */
MZ.dr={open:false,key:"",bbox:null,keys:null,items:[],busy:false,err:null,done:false,big:false,n:0,gen:0};
function mzDrHtml(){return'<div class="mzdr" id="mzdr"><button type="button" class="mzdh" id="mzdh" data-mzdt="1" aria-expanded="false" aria-controls="mzl"><i class="mzgrip" aria-hidden="true"></i><b id="mzdn">'+t("common.loading")+'</b><span class="mzdc" aria-hidden="true">'+IC.mzup+'</span></button><div class="mzl" id="mzl" hidden></div></div>'}
function mzDrCount(n){MZ.dr.n=n;var b=$("mzdn");if(b)b.textContent=MZ.pts?n?t("mz.dr.n",{n:n}):t("mz.dr.none"):t("common.loading")}
function mzDrReset(){var D=MZ.dr;D.key="";D.keys=null;D.items=[];D.busy=false;D.err=null;D.done=false;D.big=false;D.gen++}
function mzDrOpen(on){var D=MZ.dr,w=MZ.node;D.open=!!on;if(!w)return;w.classList.toggle("mzdo",D.open);var hb=$("mzdh"),l=$("mzl");if(hb)hb.setAttribute("aria-expanded",D.open);if(l)l.hidden=!D.open;
 if(D.open){mzDrSync(true);mzDrPaint()}}
function mzDrBbox(){var m=MZ.m;if(!m)return null;var b=m.getBounds(),W=b.getWest(),E=b.getEast(),S0=Math.max(-85.05,b.getSouth()),N=Math.min(85.05,b.getNorth());
 if(E-W>90||N-S0>90){var v=MZ.vb;if(!v)return null;var dx=Math.max(.0005,(v[2]-v[0])*.01),dy=Math.max(.0005,(v[3]-v[1])*.01);W=v[0]-dx;E=v[2]+dx;S0=Math.max(-85.05,v[1]-dy);N=Math.min(85.05,v[3]+dy);if(E-W>90||N-S0>90)return null}
 var k=Math.round((W+E)/2/360);W-=360*k;E-=360*k;if(W<-180||E>180)return null;var f=function(v){return Math.round(v*1e5)/1e5};return[f(W),f(S0),f(E),f(N)].join(",")}
function mzDrQ(){var q=MZ.q,o={bbox:MZ.dr.bbox};if(q.fav)o.fav=1;if(phxHas("partners"))o.partners=q.partners?1:0;return o}
function mzDrSync(now){var D=MZ.dr;if(!D.open||!MZ.m)return;clearTimeout(D.tm);if(!now){D.tm=setTimeout(function(){mzDrSync(true)},350);return}
 var bb=mzDrBbox(),qk=MZ.key+"|"+bb;if(qk===D.key)return;mzDrReset();D.key=qk;D.bbox=bb;if(!bb){D.big=true;mzDrPaint();return}if(!MZ.pts||!D.n){D.done=true;mzDrPaint();return}
 var g=D.gen;mzDrPaint();API.photosx.timeline(mzDrQ()).then(function(r){if(D.gen!==g)return;var rg=mzRange(MZ.q),a=rg.after!=null?new Date(rg.after).toISOString().slice(0,7):null,b=rg.before!=null?new Date(rg.before).toISOString().slice(0,7):null;
   D.keys=(r&&r.buckets||[]).filter(function(x){var mk=String(x.key).slice(0,7);return!(a&&mk<a||b&&mk>b)}).map(function(x){return x.key});mzDrMore()},function(e){if(D.gen!==g)return;D.err=e;lmerr(e);mzDrPaint()})}
function mzDrMore(){var D=MZ.dr;if(!D.open||D.busy||!D.keys)return;if(!D.keys.length){D.done=true;mzDrPaint();return}D.busy=true;var k=D.keys.shift(),rg=mzRange(MZ.q),g=D.gen;
 API.photosx.bucket(k,mzDrQ()).then(function(r){if(D.gen!==g)return;D.busy=false;var L=(r&&r.items||[]).filter(function(x){var ms=Date.parse(x.takenAt);return!(rg.after!=null&&ms<rg.after||rg.before!=null&&ms>rg.before)}).map(lmput);
   D.items=D.items.concat(L);if(!D.keys.length)D.done=true;mzDrPaint();if(D.keys.length&&D.items.length<60)mzDrMore()},
  function(e){if(D.gen!==g)return;D.busy=false;D.err=e;lmerr(e);mzDrPaint()})}
function mzMon(it){var d=tlDay(it);return d.slice(0,7)}
function mzDrPaint(){var D=MZ.dr,l=$("mzl");if(!l||!D.open)return;
 if(D.big){l.innerHTML='<div class="empty mzde">'+IC.mzzoom+"<b>"+t("mz.dr.big")+"</b></div>";return}
 if(D.err&&!D.items.length){l.innerHTML='<div class="empty mzde">'+IC.cloud+"<b>"+t(D.err.code==="feature_unavailable"?"mz.nearOff":"err.loadFail")+"</b><span>"+(D.err.code==="feature_unavailable"?"":errText(D.err))+"</span></div>";return}
 if(D.done&&!D.items.length){l.innerHTML='<div class="empty mzde">'+IC.mzpin+"<b>"+t(D.n?"mz.nearNone":"mz.dr.none")+"</b></div>";return}
 var h="",mo=null;D.items.forEach(function(it,i){var k=mzMon(it);if(k!==mo){if(mo!==null)h+="</div>";mo=k;h+='<h3 class="mzd">'+imesc(fdate(Date.UTC(+k.slice(0,4),+k.slice(5,7)-1,15),{year:"numeric",month:"long",timeZone:"UTC"}))+'</h3><div class="mzg">'}
  h+='<button type="button" class="mzc'+(it.kind==="video"?" v":"")+'" data-mzi="'+i+'" aria-label="'+mdesc(tlDayLabel(tlDay(it)))+'" style="background-color:'+(tlAvg(it.thumbhash)||"")+'">'+(it.thumb?'<img alt="" loading="lazy" decoding="async" draggable="false" src="'+mdesc(it.thumb)+'">':"")+(it.kind==="video"&&it.duration!=null?vdur(it.duration):"")+"</button>"});
 if(mo!==null)h+="</div>";if(!D.done)h+='<div class="pmore">'+SPIN+"</div>";var st=l.scrollTop;l.innerHTML=h;l.scrollTop=st}
function mzView(i){var D=MZ.dr;if(!D.items[i])return;PV.lv={items:D.items.slice(),L:null};viewer(i,lvidx(D.items.length))}
function mzNearClose(){}   /* b76's sheet is gone; its Esc / button handlers still name this */
(function(){var s0=mzStatus;mzStatus=function(){s0();var d=$("mzdr");if(d)d.hidden=!!MZ.off}})();   /* no map on this server: no drawer either */
document.addEventListener("click",function(e){var b=e.target.closest&&e.target.closest("[data-mzdt]");if(!b)return;e.stopPropagation();mzDrOpen(!MZ.dr.open)},true);
/* T-411：抽屉列表按月续载的「近底」判断随抽屉 UI 一起在 T-293 返修里下掉（地图去底部面板），这里不再有滚动监听／量高 */
addEventListener("keydown",function(e){if(e.key==="Escape"&&MZ.dr.open&&$("mzdr")&&!$("pv")&&!$("pxpw")&&!$("upw")){e.stopPropagation();mzDrOpen(false)}},true);
PHX.on("change",function(){MZ.own=null;MZ.owners=null;MZ.hz=null;mzDrReset();MZ.dr.open=false});
/* ---- filters (Immich's map settings) ---- */
function mzFilters(){var q=MZ.q,R2=["all","30d","1y","3y","custom"],ch=function(id,on,lab){return'<label class="mzfr"><input type="checkbox" id="'+id+'"'+(on?" checked":"")+"><span>"+lab+"</span></label>"};
 pxSheet(t("mz.filters"),'<form class="pxf mzf" id="mzf" novalidate>'+ch("mzffav",q.fav,t("mz.f.fav"))+(phxHas("partners")?ch("mzfpar",q.partners,t("mz.f.partners")):"")+
  '<fieldset class="mzfs"><legend>'+t("mz.f.range")+"</legend>"+R2.map(function(r){return'<label class="mzfr"><input type="radio" name="mzfrg" value="'+r+'"'+(q.range===r?" checked":"")+"><span>"+t("mz.r."+r)+"</span></label>"}).join("")+
  '<div class="mzfc" id="mzfc"'+(q.range==="custom"?"":" hidden")+'><label class="pxfl"><span>'+t("mz.f.from")+'</span><input type="date" id="mzffrom" value="'+mdesc(q.from)+'"></label><label class="pxfl"><span>'+t("mz.f.to")+'</span><input type="date" id="mzfto" value="'+mdesc(q.to)+'"></label></div></fieldset>'+
  '<div class="lge lgfail" id="mzfe" role="alert"></div><button class="lgb" type="submit" id="mzfgo">'+t("mz.f.apply")+"</button></form>")}
function mzFiltersGo(){var f=$("mzf");if(!f)return;var rg=(f.querySelector('input[name="mzfrg"]:checked')||{}).value||"all",fr=$("mzffrom").value,to=$("mzfto").value;
 if(rg==="custom"){if(!fr&&!to){$("mzfe").textContent=t("mz.f.need");return}if(fr&&to&&fr>to){$("mzfe").textContent=t("mz.f.order");return}}
 MZ.q={fav:$("mzffav").checked,range:rg,from:rg==="custom"?fr:"",to:rg==="custom"?to:"",partners:$("mzfpar")?$("mzfpar").checked:true};pxShClose();MZ.near=null;mzDrReset();MZ.first=true;mzLoad()}
/* ---- wiring ---- */
PHX.view("map",{render:function(el){mzRender(el)}});
PHX.libRow({key:"map",feat:"map",icon:IC.pplmap,label:function(){return t("photos.view.map")},act:function(){var j=phxK("map");if(j<0)return;S.g=0;S.k[0]=j;menu(false);draw();$("view").scrollTop=0}});
PHX.on("change",function(){if(MZ.m){var m=MZ.m;MZ.m=null;pmKill(m)}if(MZ.node){MZ.node.remove();MZ.node=null}MZ.pts=null;MZ.key="";MZ.busy=false;MZ.err=null;MZ.off=null;MZ.mk=[];MZ.near=null;MZ.first=true});
(function(){var g1=gmTheme;gmTheme=function(){g1();if(MZ.m&&MZ.node&&MZ.node.isConnected&&(!API.live||MZ.m._cf&&MZ.m._cf.tileProvider==="demo"))pmBigLayer(MZ.m)}})();
document.addEventListener("click",function(e){var b=e.target.closest&&e.target.closest("button");if(!b)return;
 if(b.dataset.mzflt){e.stopPropagation();mzFilters();return}
 if(b.dataset.mzz){e.stopPropagation();if(MZ.m){if(b.dataset.mzz==="in")MZ.m.zoomIn();else MZ.m.zoomOut()}return}
 if(b.dataset.mzretry){e.stopPropagation();MZ.err=null;MZ.key="";mzLoad();return}
 if(b.dataset.mzx){e.stopPropagation();mzNearClose(true);return}
 if(b.dataset.mzzoom){e.stopPropagation();var N=MZ.near;mzNearClose(true);if(N)mzFit(N.c.p,true);return}
 if(b.dataset.mzi!=null&&b.closest("#mzdr")){e.stopPropagation();mzView(+b.dataset.mzi)}},true);
document.addEventListener("change",function(e){if(e.target&&e.target.name==="mzfrg"){var c=$("mzfc");if(c)c.hidden=e.target.value!=="custom"}});
document.addEventListener("submit",function(e){if(e.target.id!=="mzf")return;e.preventDefault();mzFiltersGo()});
document.addEventListener("keydown",function(e){if(e.key==="Escape"&&$("mzsw")&&!$("pv")&&!$("pxpw")){e.stopPropagation();mzNearClose(true)}},true);
/* ---- demo backend: points = the demo people's geotagged photos + a seeded set around eight cities (2016-2026; 30 % a partner's) ---- */
var MZD=(function(){var S0=null,IT={};
 function init(){if(S0)return S0;var r=tlRnd(7600),L=[];PPLD.all().forEach(function(x){if(x.lat!=null)L.push(x)});
  var W=[900,250,300,350,200,200,90,60],n=0,NX=+((location.search.match(/[?&]mzn=(\d+)/)||[])[1]||0);if(NX>3211)W=W.map(function(v){return Math.round(v*(NX-861)/2350)});MZC.forEach(function(C,ci){for(var k=0;k<W[ci];k++){var h=tlHash(7600+ci,k),sp=ci<2?.18:.07,la=C[1]+(r()-.5)*sp*(r()<.6?.25:1),lo=C[2]+(r()-.5)*sp*1.3*(r()<.6?.25:1),
    y=2016+h%11,mo=1+(h>>>4)%12,d=1+(h>>>8)%28;if(y===2026&&mo>10){mo=10}var c=tlHsl((h>>>3)%360,.4,.5),rgb="rgb("+c[0]+","+c[1]+","+c[2]+")",ra=[1.333,.75,1.5,1][h%4],
    id="b7600"+("0"+ci.toString(16)).slice(-2)+"0-0000-4000-8000-"+("000000000000"+(n++).toString(16)).slice(-12),
    svg='<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120"><rect width="120" height="120" fill="'+rgb+'"/><path d="M0 120L50 60L120 120z" fill="rgba(255,255,255,.18)"/><text x="6" y="16" font-family="sans-serif" font-size="11" fill="rgba(255,255,255,.85)">'+C[0]+"</text></svg>",
    it={id:id,kind:h%19===0?"video":"photo",ratio:ra,w:Math.round(ra*1000),h:1000,takenAt:new Date(Date.UTC(y,mo-1,d,3+(h>>>12)%12,(h>>>16)%60)).toISOString(),tzOffsetHours:ci===6?1:ci===7?-10:9,
     thumb:"data:image/svg+xml,"+encodeURIComponent(svg),thumbhash:tlDemoHash(c),read:h%3===0,fav:h%17===0,mine:h%10>=3,stack:null,city:C[0],lat:Math.round(la*1e5)/1e5,lng:Math.round(lo*1e5)/1e5};
   if(it.kind==="video")it.duration=4+h%60;IT[id]=it;L.push(it)}});
  L.sort(function(a,b){return Date.parse(b.takenAt)-Date.parse(a.takenAt)});return S0=L}
 function flt(q){var a=q.takenAfter?Date.parse(q.takenAfter):null,b=q.takenBefore?Date.parse(q.takenBefore):null,bb=q.bbox?String(q.bbox).split(",").map(Number):null,par=!(q.partners==="0"||q.partners===0);
  return init().filter(function(x){var ms=Date.parse(x.takenAt);return(!q.fav||x.fav&&x.mine!==false)&&(par||x.mine!==false)&&(a==null||ms>=a)&&(b==null||ms<=b)&&(!bb||x.lng>=bb[0]&&x.lat>=bb[1]&&x.lng<=bb[2]&&x.lat<=bb[3])})}
 return{markers:function(q){var L=flt(q||{}),me=PHX.me(),md=(location.search.match(/[?&]mzown=([a-z]+)/)||[])[1]||"",O={};var items=L.map(function(x){var o=x.mine===false&&md!=="me"?(parseInt(x.id.slice(-1),16)%3?"demo-partner-aki":"demo-partner-ren"):me,r={id:x.id,lat:x.lat,lng:x.lng,city:x.city,state:null,country:null};O[o]=1;if(md!=="none")r.ownerId=o;return r}),res={items:items,total:L.length,truncated:false};if(md!=="none"&&md!=="noname")res.owners=[{id:me,name:meU()?meU().dn:"",mine:true},{id:"demo-partner-aki",name:"Aki",mine:false},{id:"demo-partner-ren",name:"Ren",mine:false}].filter(function(o){return O[o.id]});return res},
  tl:function(q){var bb=String(q.bbox).split(",").map(Number),e;if(bb.length!==4||bb.some(isNaN)||bb[0]>bb[2]||bb[1]>bb[3]||bb[2]-bb[0]>90||bb[3]-bb[1]>90){e=aerr(400,"bad_request");e.field="bbox";throw e}
   var M={},o=[];flt(q).forEach(function(x){var k=tlDay(x).slice(0,7)+"-01";if(!M[k]){M[k]={key:k,count:0};o.push(M[k])}M[k].count++});return{buckets:o,total:o.reduce(function(s,b){return s+b.count},0)}},
  bucket:function(key,q){return{key:key,items:flt(q).filter(function(x){return tlDay(x).slice(0,7)+"-01"===key})}},
  item:function(id){if(!/^b7600/.test(id))return null;init();return IT[id]||null}}})();
(function(){var i0=pxIt;pxIt=function(id){return i0(id)||MZD.item(id)}})();
