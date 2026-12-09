/* ================= b41 v4 (T-344 v2, 12-02): quick clip — drag to select, release to snap =================
   No length presets. Opening the clip gives the 10 s that just played; drag the two yellow ends (any length, the strip widens at its edges),
   release: the server looks only at the picture and sound next to both ends (cut points: shot change, black/white, sound start/end) and
   each end settles on the nearest one within 3 s; a yellow tag says what it settled on. Publishing never waits for it. A re-dragged end that was
   snapped stays where it is put (no pulling back).
   Placement: landscape full screen, iPad / computer windows (#watch.th or html.wide-watch) = one glass row on the bottom of the picture
   [close | strip | write | publish] with a small status chip next to the close button; phone / Duo / iPad portrait = under the picture:
   bar [close | status | publish] and the adjust area (overview, strip with step buttons, readings, loop, write) always open.
   "Write something": landscape = panel from the right; portrait = bottom half-sheet (detent: half, grab to full, sits on the keyboard).
   Kept: empty name = start time, always one post, publish never waits (capsule), the post-link fix. */
IC.vxcut={{I:scissors}};IC.vxmag={{I:magnet}};IC.vcprev={{I:chevron-left}};IC.vcnext={{I:chevron-right}};IC.vcadj={{I:sliders-horizontal}};IC.vcpen={{I:pencil}};IC.vcclap={{I:clapperboard}};IC.vcmusic={{I:music}};IC.vcaudio={{I:audio-lines}};
var VC={on:false,a:0,b:0,w0:0,w1:1,act:"b",loop:false,busy:false,f:null,item:null,ret:0,was:false,undo:null,adj:true,MAX:1800,MIN:1,SNAPR:3,ZONE:6,snapping:false,tags:null,zones:null,pin:{},aTok:0,snapMs:null,drag:null};
function vcD(){return vid.duration>0&&isFinite(vid.duration)?vid.duration:0}
function vcT2(s){s=Math.max(0,Math.round((s||0)*100)/100);var w=Math.floor(s+1e-6);return vxT(w)+"."+("0"+Math.round((s-w)*100)).slice(-2)}
function vcFps(){var d=LVD[VC.item]||{},f=+(d.fps||d.frameRate||0);return f>1&&f<241?f:30}
function vcSecs(s){return t("vx.clip.secs",{d:(Math.round(s*10)/10).toFixed(1)})}
/* default: the 10 s that just played (end = play head); near the start of the video: from 0 */
function vcDefault(D,t0){var b=t0>=10?t0:Math.min(D,Math.max(t0,10)),a=Math.max(0,b-10);if(b-a<VC.MIN){a=0;b=Math.min(D,10)}return[Math.round(a*100)/100,Math.round(b*100)/100]}
/* the strip shows a window around the range: the range takes about 55 % of it, at least 12 s, never more than the video */
function vcFit(){var D=vcD()||1,L=VC.b-VC.a,W=Math.min(D,Math.max(12,L/.55)),c=(VC.a+VC.b)/2,w0=Math.max(0,Math.min(D-W,c-W/2));VC.w0=w0;VC.w1=w0+W}
function vcOv(){return $("watch").classList.contains("th")||R.classList.contains("wide-watch")}
function vcStart(pre){if(VC.on||!V.cur||!vxActs().clip)return;var D=vcD();if(D<VC.MIN+.5){toast(t("vx.clip.tooShort"));return}
 var w=$("watch");VC.ret=vid.currentTime||0;VC.was=!vid.paused;if(!vid.paused)vid.pause();
 var r=pre||vcDefault(D,VC.ret);VC.a=r[0];VC.b=r[1];VC.act="b";VC.on=true;VC.item=V.cur;VC.busy=false;VC.loop=false;VC.undo=null;VC.adj=true;VC.touched=!!pre;VC.cuts=[];VC.cutsFor="";VC.snapping=false;VC.tags=null;VC.zones=null;VC.pin={};VC.aTok++;VC.snapMs=null;VC.drag=null;
 if(!VC.f||VC.f.item!==VC.item||VC.f.st!=="form")VC.f={st:"form",item:VC.item,name:"",text:"",tags:"",vis:vxVisDef(),job:null,busy:false,msg:"",tx:false};
 w.classList.add("vcon");w.classList.remove("q");$("vqm").hidden=true;vcFit();
 var p=document.createElement("section");p.id="vcp";p.setAttribute("aria-label",t("vx.clip.sheet"));VC.p=p;vcPlace(true);vcPanel();
 vcLoop(true);
 setTimeout(function(){var h=p.querySelector("#vcpub");if(h)try{h.focus({preventScroll:true})}catch(_){}},60)}
/* where the panel lives: on the picture (overlay) or under it */
function vcPlace(force){var p=VC.p;if(!p)return;var ov=vcOv();if(!force&&p.isConnected&&p.classList.contains("ov")===ov)return;
 var wr=p.classList.contains("wr");p.className="vcp "+(ov?"ov":"bl")+(wr?" wr":"");var ch=$("vcchip");
 if(ov){$("vhost").appendChild(p);var c=getComputedStyle(document.querySelector("#vhost .vctl"));p.style.left=c.left;p.style.right=c.right;p.style.bottom=c.bottom;
  if(!ch){ch=document.createElement("div");ch.id="vcchip";ch.className="vcchip glass cap on-photo";ch.setAttribute("role","status");ch.setAttribute("aria-live","polite");$("vhost").appendChild(ch)}}
 else{p.style.left=p.style.right=p.style.bottom="";var d=$("wdet");d.parentNode.insertBefore(p,d);if(ch)ch.remove()}
 if(!force&&VC.on)vcPanel()}
/* cut points the server found next to an end are kept here (the strip draws them as thin marks; a dragged end is magnetic to them) */
function vcCutsAdd(L){var have={};(VC.cuts||[]).forEach(function(c){have[c.t+"|"+c.kind]=1});VC.cuts=(VC.cuts||[]).concat((L||[]).filter(function(c){return!have[c.t+"|"+c.kind]}).map(function(c){return{t:c.t,kind:c.kind}})).sort(function(x,y){return x.t-y.t})}
/* magnet: a dragged end near a cut (10 px) sits on it; it lets go after another 18 px — "press a bit harder" to pass a cut */
function vcMag(k,v,pps){var C=VC.cuts||[],f=1/vcFps(),g=VC.g||{};var tgt=null;C.forEach(function(c){var at=k==="b"?Math.max(0,c.t-f):c.t,d=Math.abs(at-v)*pps;if(d<=(g.held===at?18:10)&&(!tgt||d<Math.abs(tgt-v)*pps))tgt=at});
 if(tgt!=null&&g.held!==tgt){g.held=tgt;try{navigator.vibrate&&navigator.vibrate(8)}catch(_){}var m=$("vccuts");if(m){var e=m.querySelector('[data-t="'+(k==="b"?Math.round((tgt+f)*1000)/1000:tgt)+'"]');[].forEach.call(m.children,function(x){x.classList.toggle("hit",x===e)})}}
 if(tgt==null){g.held=null}return tgt!=null?tgt:v}
function vcKb(){var p=$("vcp"),vv=window.visualViewport;if(!p||!vv)return;var h=Math.max(0,Math.round(innerHeight-vv.height-vv.offsetTop));p.style.setProperty("--vckb",(h>60?h:0)+"px");p.classList.toggle("kb",h>60)}
/* landscape: while the right-hand panel is open the glass row stops short of it, so close / write stay reachable */
function vcOvFit(){var p=$("vcp");if(!p||!p.classList.contains("ov"))return;var x=$("vctx"),g=p.querySelector(".vcg");if(!g)return;g.style.marginRight="0";if(!p.classList.contains("wr")||!x||x.hidden)return;var a=x.getBoundingClientRect(),b=p.getBoundingClientRect();g.style.marginRight=Math.max(0,Math.round(b.right-a.left+10))+"px"}
if(window.visualViewport){visualViewport.addEventListener("resize",function(){if(VC.on)vcKb()});visualViewport.addEventListener("scroll",function(){if(VC.on)vcKb()})}
function vcEnd(keep){if(!VC.on)return;VC.on=false;VC.aTok++;VC.snapping=false;var ch=$("vcchip");if(ch)ch.remove();VC.loop=false;VC.g=null;if(!vid.paused)vid.pause();var w=$("watch");w.classList.remove("vcon");var p=$("vcp");if(p)p.remove();VC.p=null;
 if(!keep){try{vid.currentTime=VC.ret}catch(_){}if(VC.was)vid.play().catch(noop)}warm()}
/* ---- the panel ---- */
function vcVisM(j){return segm({id:"vcvism",aria:t("posts.vis.title"),cls:"vcvism",opts:SXVIS.map(function(x,i){return{k:{"data-vcvis":i},ic:[IC.lock,IC.users,IC.globe][i],t:t(x),on:i===j,dis:i===2&&CFG.posts.disallowPublicVisibility}})})}
function vcPubB(F,id){var n=t("posts.publish")+" \u00B7 "+t(SXVIS[F.vis]);return'<button type="button" class="vcpub"'+(id?' id="'+id+'"':"")+' data-vc="pub" aria-label="'+imesc(n)+'" title="'+imesc(n)+'">'+IC.send+"<span>"+t("posts.publish")+"</span></button>"}
function vcStripH(){return'<div class="vcs" id="vcs"><div class="vcst" id="vcst"></div><div class="vccuts" id="vccuts" aria-hidden="true"></div><i class="vcdim a" id="vcdima"></i><i class="vcdim b" id="vcdimb"></i><div class="vczones" id="vczones" aria-hidden="true"></div><div class="vcsel" id="vcsel"></div>'+
 '<i class="vch a" id="vcha" role="slider" tabindex="0" aria-label="'+t("vx.clip.start")+'"></i><i class="vch b vchb" id="vchb" role="slider" tabindex="0" aria-label="'+t("vx.clip.end")+'"></i><i class="vcpl" id="vcpl"></i><div class="vctags" id="vctags" aria-hidden="true"></div><span class="vcbub" id="vcbub" hidden></span></div>'}
function vcPanel(){var p=$("vcp"),F=VC.f;if(!p||!F)return;var ov=p.classList.contains("ov");vcRead();p.classList.toggle("wr",!!F.tx);
 p.innerHTML=
  '<div class="vcg'+(ov?" glass cap on-photo":"")+'">'+
  '<div class="vcadj" id="vcadj">'+
   '<div class="vcov" id="vcov" aria-hidden="true"><i class="vcovw" id="vcovw"></i><i class="vcovr" id="vcovr"></i><i class="vcovp" id="vcovp"></i></div>'+
   '<div class="vcrow">'+dqBtn({icon:IC.vcprev,label:t("vx.clip.prevF"),expanded:"never",cls:"vcfb",attrs:'data-vc="fb"'})+vcStripH()+dqBtn({icon:IC.vcnext,label:t("vx.clip.nextF"),expanded:"never",cls:"vcff",attrs:'data-vc="ff"'})+"</div>"+
   '<div class="vctimes"><button type="button" class="vctm a" data-vc="ja"><small>'+t("vx.clip.start")+'</small><b id="vcta"></b></button><span class="vcplen" id="vcplen"></span><button type="button" class="vctm b" data-vc="jb"><small>'+t("vx.clip.end")+'</small><b id="vctb"></b></button></div>'+
   '<div class="dqbg vcacts">'+dqBtn({icon:VC.loop?IC.pause:IC.play,label:t(VC.loop?"vx.clip.stop":"vx.clip.preview"),priority:1,cls:"vclp",attrs:'data-vc="loop" id="vcloop" aria-pressed="'+VC.loop+'"'})+'<span class="grow"></span>'+
    dqBtn({icon:IC.vcpen,label:t("vx.clip.write"),priority:3,cls:"vcwr",attrs:'data-vc="write" aria-expanded="'+!!F.tx+'"'})+"</div>"+
   '<div class="vcmsg" id="vcmsg" role="status" aria-live="polite"></div></div>'+
  '<div class="vcbar'+(ov?"":" glass cap")+'" role="toolbar" aria-label="'+t("vx.clip.sheet")+'">'+
   dqBtn({icon:IC.x,label:t("vx.clip.cancel"),expanded:"never",attrs:'data-vc="x"'})+
   '<div class="vcstat" id="vcstat" role="status" aria-live="polite"></div>'+vcPubB(F,"vcpub")+"</div></div>"+
  '<div class="vctx'+(ov?"":" vcsheet")+'" id="vctx" role="dialog" aria-label="'+t("vx.clip.post")+'"'+(F.tx?"":" hidden")+'>'+
   (ov?"":'<div class="vcgrab" id="vcgrab" role="slider" tabindex="0" aria-label="'+t("vx.clip.grab")+'"><i></i></div>')+
   '<div class="vctxh">'+dqBtn({icon:IC.x,label:t("common.done"),expanded:"never",attrs:'data-vc="write"'})+"<b>"+t("vx.clip.post")+"</b>"+vcPubB(F,"vcpub2")+"</div>"+
   '<div class="vctxb">'+
   '<div class="vslink vcfirst" aria-label="'+t("vx.clip.first")+'">'+IC.link2+'<span id="vcfirst"></span></div>'+
   '<div class="grp"><label class="li sxin"><span class="sxt">'+t("vx.clip.name")+'</span><input id="vc-name" maxlength="80" value="'+imesc(F.name)+'" autocomplete="off" enterkeyhint="done"></label></div>'+
   '<textarea id="vc-text" class="vxta" placeholder="'+t("vx.clip.textPh")+'" aria-label="'+t("posts.content")+'">'+imesc(F.text)+"</textarea>"+
   '<div class="grp"><label class="li sxin"><span class="sxt">'+t("vx.clip.tags")+'</span><input id="vc-tags" value="'+imesc(F.tags)+'" placeholder="'+t("vx.clip.tagsPh")+'" autocomplete="off" autocapitalize="off"></label></div>'+
   '<div class="vcwho"><span>'+t("vx.clip.who")+"</span>"+vcVisM(F.vis)+"</div>"+
   '<p class="vcnote">'+t("vx.clip.note2",{posts:imesc(svc("posts"))})+"</p></div></div>"+
  '<div class="gn err vcerr" id="vcerr" role="alert">'+imesc(F.msg||"")+"</div>";
 /* one glass layer: buttons inside the glass bar / the glass row are plain tinted faces */
 [].forEach.call(p.querySelectorAll(".dqbf.glass"),function(e){e.classList.remove("glass")});
 dqbFit(p);glassUp();vcKb();vcHint();vcDraw();vcFirst();vcOvFit()}
/* status line: hint -> live range -> aligning -> aligned (text and spinner; the same words in the bar and in the chip on the picture) */
function vcStatHtml(){var d=vcSecs(VC.b-VC.a),r=vxT1(VC.a)+" \u2013 "+vxT1(VC.b)+" \u00B7 "+d;
 if(VC.snapping)return'<i class="dq-spin" aria-hidden="true"></i><span>'+t("vx.clip.aligning")+"</span>";
 if(VC.drag)return"<span>"+r+"</span>";
 if(VC.sn==="done")return IC.vcclap+"<span>"+t("vx.clip.aligned",{d:d})+"</span>";
 if(VC.sn==="none")return"<span>"+t("vx.clip.alignNone",{d:d})+"</span>";
 return"<span>"+(VC.touched?r:t("vx.clip.drag"))+"</span>"}
function vcStat(){var e=$("vcchip")||$("vcstat");if(!e)return;var h=vcStatHtml();if(e._h!==h){e._h=h;e.innerHTML=h}e.classList.toggle("busy",!!VC.snapping)}
var VCK={scene:"vcclap",black:"vcclap",white:"vcclap",sound_start:"vcmusic",sound_end:"vcmusic"};
/* what sits on the strip: analysis zones next to both ends (while aligning), the time bubble on the dragged end, the yellow tags after a snap */
function vcDecor(){var W=VC.w1-VC.w0||1,x=function(v){return Math.max(0,Math.min(100,(v-VC.w0)/W*100))};
 var z=$("vczones");if(z){var zk=VC.zones?VC.zones.map(function(v){return x(v-VC.ZONE).toFixed(1)+"-"+x(v+VC.ZONE).toFixed(1)}).join("|"):"";if(z.dataset.k!==zk){z.dataset.k=zk;z.innerHTML=(VC.zones||[]).map(function(v){var a=x(v-VC.ZONE),b=x(v+VC.ZONE);return'<i style="left:'+a+'%;width:'+(b-a)+'%"></i>'}).join("")}}
 var tg=$("vctags");if(tg){var T=VC.tags||{},tk=["a","b"].map(function(k){return T[k]?k+T[k].kind+x(VC[k]).toFixed(1):""}).join("|");if(tg.dataset.k!==tk){tg.dataset.k=tk;tg.innerHTML=["a","b"].map(function(k){var g=T[k];return g?'<span class="vcstag '+(k==="a"?"s":"e")+(T.a&&T.b&&x(VC.b)-x(VC.a)<(k==="b"?46:14)?" ico":"")+'" style="left:'+x(VC[k])+'%">'+IC[VCK[g.kind]||"vcclap"]+"<em>"+t("vx.clip.k."+g.kind)+"</em></span>":""}).join("")}}
 var bb=$("vcbub"),dk=VC.drag&&VC.drag.k;if(bb){if(dk==="a"||dk==="b"){bb.hidden=false;bb.style.left=x(VC[dk])+"%";bb.textContent=vxT1(VC[dk])}else bb.hidden=true}}
function vcHint(m,undo){var e=$("vcmsg");if(!e)return;var ov=VC.p&&VC.p.classList.contains("ov");if(ov&&m)toast(m);e.classList.toggle("has",!!m);e.innerHTML="<span>"+imesc(m||t("vx.clip.hint"))+"</span>"+(undo?'<button type="button" class="vxlink" data-vc="undo">'+t("vx.clip.undo")+"</button>":"")}
function vcFirst(){var e=$("vcfirst"),n=$("vc-name");if(n)n.placeholder=vxT(VC.a);if(e)e.textContent=vxTitle(VC.item)+" - "+vcName()}
function vcDraw(){if(!VC.on)return;vcDecor();vcStat();var D=vcD()||1,s=$("vcs");if(!s)return;var W=VC.w1-VC.w0||1,x=function(v){return Math.max(0,Math.min(100,(v-VC.w0)/W*100))},pa=x(VC.a),pb=x(VC.b),pt=x(vid.currentTime||0);
 $("vcha").style.left=pa+"%";$("vchb").style.left=pb+"%";var sel=$("vcsel");sel.style.left=pa+"%";sel.style.width=(pb-pa)+"%";$("vcdima").style.width=pa+"%";$("vcdimb").style.left=pb+"%";
 var pl=$("vcpl"),tc=vid.currentTime||0;pl.style.left=pt+"%";pl.hidden=tc<VC.w0||tc>VC.w1;
 [["vcha",VC.a,"a"],["vchb",VC.b,"b"]].forEach(function(z){var e=$(z[0]);e.setAttribute("aria-valuemin",0);e.setAttribute("aria-valuemax",Math.round(D));e.setAttribute("aria-valuenow",Math.round(z[1]*100)/100);e.setAttribute("aria-valuetext",vcT2(z[1]));e.classList.toggle("on",VC.act===z[2])});
 [].forEach.call(document.querySelectorAll("#vcp .vctm"),function(b){b.classList.toggle("on",b.classList.contains(VC.act))});
 $("vcta").textContent=vcT2(VC.a);$("vctb").textContent=vcT2(VC.b);$("vcplen").textContent=vcSecs(VC.b-VC.a);;
 $("vcovw").style.left=VC.w0/D*100+"%";$("vcovw").style.width=(VC.w1-VC.w0)/D*100+"%";$("vcovr").style.left=VC.a/D*100+"%";$("vcovr").style.width=Math.max(.4,(VC.b-VC.a)/D*100)+"%";$("vcovp").style.left=tc/D*100+"%";
 var cm=$("vccuts");if(cm){var key=VC.w0+"|"+VC.w1+"|"+(VC.cuts||[]).length;if(cm.dataset.k!==key){cm.dataset.k=key;cm.innerHTML=(VC.cuts||[]).filter(function(c){return c.t>=VC.w0&&c.t<=VC.w1}).map(function(c){return'<i data-t="'+c.t+'" style="left:'+((c.t-VC.w0)/W*100).toFixed(2)+'%"></i>'}).join("")}}
 if(!$("vcadj").hidden){vcTicks();var Wp=$("vcst").clientWidth||1;[].forEach.call($("vcst").querySelectorAll("span"),function(sp){var px=parseFloat(sp.style.left);sp.hidden=Math.abs(px-pa/100*Wp)<34||Math.abs(px-pb/100*Wp)<34})}vcFirst()}
/* ruler: ticks every step, a time label every 5 steps */
function vcTicks(){var st=$("vcst");if(!st)return;var Wpx=st.clientWidth||1,W=VC.w1-VC.w0,pps=Wpx/W,k=(W+"|"+VC.w0+"|"+Wpx);if(st.dataset.k===k)return;st.dataset.k=k;
 var s=[.5,1,2,5,10,15,30,60,120,300,600].filter(function(v){return v*pps>=9})[0]||900,big=s*5,h="";
 for(var v=Math.ceil(VC.w0/s)*s;v<=VC.w1+1e-6;v+=s){var px=(v-VC.w0)*pps,m=Math.abs(v/big-Math.round(v/big))<1e-6;h+='<i class="'+(m?"m":"")+'" style="left:'+px.toFixed(1)+'px"></i>'+(m&&px>14&&px<Wpx-14?'<span style="left:'+px.toFixed(1)+'px">'+vxT(v)+"</span>":"")}
 st.innerHTML=h}
function vcSet(k,v,keepWin){var D=vcD();v=Math.round(Math.max(0,Math.min(D,v))*100)/100;
 if(k==="a")VC.a=Math.max(Math.min(v,VC.b-VC.MIN),VC.b-VC.MAX,0);else if(k==="b")VC.b=Math.min(Math.max(v,VC.a+VC.MIN),VC.a+VC.MAX,D);
 if(k==="a"||k==="b"){VC.act=k}if(VC.loop)vcLoop(false);try{vid.currentTime=k==="p"?v:k==="a"?VC.a+.5/vcFps():VC[k]}catch(_){}if(!keepWin&&(VC.a<VC.w0||VC.b>VC.w1))vcFit();vcDraw()}
function vcTouch(){VC.touched=true}
function vcLoop(on){VC.loop=on;var b=$("vcloop");if(b){var lab=t(on?"vx.clip.stop":"vx.clip.preview");b.querySelector(".dqbi").innerHTML=on?IC.pause:IC.play;b.querySelector(".dqbt").textContent=lab;b.setAttribute("aria-label",lab);b.title=lab;b.setAttribute("aria-pressed",on)}
 if(on){var c=vid.currentTime||0;if(c<VC.a||c>=VC.b-.05)try{vid.currentTime=VC.a+1/vcFps()}catch(_){}vid.play().catch(noop)}else if(!vid.paused)vid.pause()}
vid.addEventListener("timeupdate",function(){if(!VC.on)return;if(VC.loop&&vid.currentTime>=VC.b-.03){try{vid.currentTime=VC.a+1/vcFps()}catch(_){}}vcDraw()});
vid.addEventListener("pause",function(){if(VC.on&&VC.loop&&!VC.seek)vcLoop(false)});
function vcStep(dir){var k=VC.act,f=1/vcFps();vcSet(k,VC[k]+dir*f,true)}
/* pointer on the strip: an end when the press is on / next to one (22 px), else the play head; on the whole-video line: move the range.
   Dragging an end to the strip's edge widens the strip (the whole video is reachable); releasing an end starts the alignment. */
function vcDown(e){var s=$("vcs"),D=vcD();if(!s||!D)return;var r=s.getBoundingClientRect(),W=VC.w1-VC.w0,px=e.clientX-r.left,tm=VC.w0+px/r.width*W,
 da=Math.abs(px-(VC.a-VC.w0)/W*r.width),db=Math.abs(px-(VC.b-VC.w0)/W*r.width),cl=e.target.classList,k=cl.contains("vch")?(cl.contains("a")?"a":"b"):Math.min(da,db)<=22?(da<db?"a":"b"):tm>VC.a&&tm<VC.b?"m":"p";
 if(VC.loop)vcLoop(false);VC.aTok++;VC.snapping=false;VC.zones=null;VC.sn=null;
 if(k==="a"||k==="b"){if(VC.tags&&VC.tags[k]){VC.pin[k]=true;delete VC.tags[k]}else VC.pin[k]=false}else if(k==="m"){VC.pin={};VC.tags=null}
 var x0=e.clientX,cx=e.clientX,off=k==="a"||k==="b"?VC[k]-tm:0,L0=VC.b-VC.a,a0=VC.a,W0=W,pan=null;VC.g={k:k};VC.drag=k==="p"?null:{k:k};s.classList.add("drag");
 if(k==="p")vcSet("p",tm,true);else if(k!=="m"){VC.act=k;vcDraw()}
 var go=function(){if(k==="m"){var d=(cx-x0)/r.width*W0,a=Math.max(0,Math.min(D-L0,a0+d));VC.a=Math.round(a*100)/100;VC.b=Math.round((a+L0)*100)/100;try{vid.currentTime=VC.a}catch(_){}vcDraw()}
  else{var w=VC.w1-VC.w0,t1=VC.w0+(cx-r.left)/r.width*w+off;if(k==="p")vcSet("p",t1,true);else vcSet(k,vcMag(k,t1,r.width/w),true)}};
 var mv=function(ev){cx=ev.clientX;go();if(k==="a"||k==="b"){var edge=cx>r.right-26?1:cx<r.left+26?-1:0;if(edge&&!pan)pan=setInterval(function(){var w=VC.w1-VC.w0,d=w*.04;if(cx>r.right-26){VC.w1=Math.min(D,VC.w1+d)}else if(cx<r.left+26){VC.w0=Math.max(0,VC.w0-d)}else return;go();vcDraw()},50);else if(!edge&&pan){clearInterval(pan);pan=null}}};
 var up=function(){removeEventListener("pointermove",mv);removeEventListener("pointerup",up);removeEventListener("pointercancel",up);if(pan)clearInterval(pan);VC.g=null;VC.drag=null;vcTouch();s.classList.remove("drag");[].forEach.call(document.querySelectorAll("#vccuts .hit"),function(x){x.classList.remove("hit")});
  var o0=VC.w0,o1=VC.w1;vcFit();if(o0!==VC.w0||o1!==VC.w1){s.classList.add("vcsl");setTimeout(function(){s.classList.remove("vcsl")},300)}vcDraw();if(k!=="p")vcAlign()};
 addEventListener("pointermove",mv);addEventListener("pointerup",up);addEventListener("pointercancel",up)}
/* alignment (T-344 v2): after an end is let go the server looks only at the picture and sound ±ZONE s around each end (cached per video) and each end settles
   on the nearest cut within SNAPR s: shot change / black / white (picture), sound start for a start, sound end for an end. Publishing never waits. */
function vcAlign(){var id=VC.item,D=vcD(),ends=["a","b"].filter(function(k){return!VC.pin[k]});if(!VC.on||!id||!ends.length)return;
 var tok=++VC.aTok,t0=performance.now();VC.snapping=true;VC.sn=null;VC.zones=ends.map(function(k){return VC[k]});vcDraw();
 var fin=function(L){if(!VC.on||VC.item!==id||tok!==VC.aTok)return;var f=1/vcFps(),any=false,tags=VC.tags||{},srv=0,fresh=false;
  L.forEach(function(o){vcCutsAdd(o.r.cuts);srv=Math.max(srv,o.r.elapsedMs||0);if(o.r.cached===false)fresh=true;var best=null,bd=1e9;
   (o.r.cuts||[]).forEach(function(c){if(o.k==="a"&&c.kind==="sound_end"||o.k==="b"&&c.kind==="sound_start")return;var at=o.k==="b"&&c.kind==="scene"?Math.max(0,c.t-f):c.t,d=Math.abs(at-o.v);
    if(d<=VC.SNAPR&&d<bd&&(o.k==="a"?at<VC.b-VC.MIN:at>VC.a+VC.MIN)){bd=d;best={t:at,kind:c.kind}}});
   if(best){VC[o.k]=Math.round(best.t*1000)/1000;tags[o.k]={kind:best.kind};any=true}});
  VC.snapping=false;VC.zones=null;VC.tags=tags;VC.sn=any?"done":"none";VC.snapMs=Math.round(performance.now()-t0);VC.snapSrv=srv;VC.snapFresh=fresh;window.__vcSnapMs=VC.snapMs;
  if(VC.p){VC.p.dataset.snapMs=VC.snapMs}
  if(any){vcFit();var sv=$("vcs");if(sv){sv.classList.add("vcsl");setTimeout(function(){sv.classList.remove("vcsl")},320)}try{vid.currentTime=VC.a}catch(_){}}
  vcDraw();vcLoop(true)};
 Promise.all(ends.map(function(k){var v=VC[k];return VXA.cuts(id,Math.max(0,v-VC.ZONE),Math.min(D,v+VC.ZONE)).then(function(r){return{k:k,v:v,r:r||{}}},function(){return{k:k,v:v,r:{}}})})).then(fin)}
/* the bottom card (portrait "write something"): half the screen by default; the grab handle pulls it up to full height (under the top bar) and back */
document.addEventListener("pointerdown",function(e){var g=e.target.closest&&e.target.closest("#vcgrab");if(!g||!VC.on)return;var X=$("vctx");if(!X)return;e.preventDefault();var y0=e.clientY,h0=X.getBoundingClientRect().height,H=innerHeight,full=X.classList.contains("full"),top=function(){return(parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--st"))||0)+64},mx=H-top(),mn=Math.min(mx,Math.round(H*.5)),moved=false;
 X.style.transition="none";
 var mv=function(ev){var d=y0-ev.clientY;if(Math.abs(d)>3)moved=true;X.style.height=Math.max(Math.min(mn,200),Math.min(mx,h0+d))+"px"},up=function(ev){removeEventListener("pointermove",mv);removeEventListener("pointerup",up);removeEventListener("pointercancel",up);var d=y0-ev.clientY,h=h0+d;X.style.transition="";X.style.height="";
  X.classList.toggle("full",moved?(d>24?true:d<-24?false:h>(mn+mx)/2):!full)};
 addEventListener("pointermove",mv);addEventListener("pointerup",up);addEventListener("pointercancel",up)},true);
function vcOvDown(e){var o=$("vcov"),D=vcD();if(!o||!D)return;var r=o.getBoundingClientRect(),L=VC.b-VC.a;if(VC.loop)vcLoop(false);
 var go=function(cx){var c=(cx-r.left)/r.width*D,a=Math.max(0,Math.min(D-L,c-L/2));VC.a=Math.round(a*100)/100;VC.b=Math.round((a+L)*100)/100;VC.act="a";vcFit();try{vid.currentTime=VC.a}catch(_){}vcDraw()};
 go(e.clientX);var mv=function(ev){go(ev.clientX)},up=function(){removeEventListener("pointermove",mv);removeEventListener("pointerup",up);removeEventListener("pointercancel",up)};
 addEventListener("pointermove",mv);addEventListener("pointerup",up);addEventListener("pointercancel",up)}
document.addEventListener("pointerdown",function(e){if(!VC.on||e.button>0||!e.target.closest)return;var s=e.target.closest("#vcs"),o=e.target.closest("#vcov");if(!s&&!o)return;e.preventDefault();if(s)vcDown(e);else vcOvDown(e)},true);
/* ---- form, publish, the job capsule ---- */
function vcTags(s){var L=[];String(s||"").split(/[\s,，、]+/).forEach(function(x){x=x.replace(/^#+/,"").trim();if(x&&L.indexOf(x)<0)L.push(x)});return L}
function vcName(){var F=VC.f;return(F&&F.name||"").trim()||vxT(VC.a)}
function vcRead(){var F=VC.f;if(!F||F.st!=="form")return;var a=$("vc-name"),b=$("vc-text"),c=$("vc-tags");if(a)F.name=a.value;if(b)F.text=b.value;if(c)F.tags=c.value}
function vcMsg(m){if(VC.f)VC.f.msg=m||"";var e=$("vcerr");if(e)e.textContent=m||"";if(m&&VC.p&&VC.p.classList.contains("ov"))toast(m)}
function vcPub(){var F=VC.f;if(!F||F.busy||F.st!=="form"||!VC.on)return;vcRead();var nm=F.name.trim(),tags=vcTags(F.tags);
 if(VC.b-VC.a<VC.MIN){vcMsg(t("vx.clip.tooShort"));return}if(VC.b-VC.a>VC.MAX){vcMsg(t("vx.clip.tooLong"));return}
 if(nm.length>80||/[\/\\:*?"<>|\n]/.test(nm)){vcMsg(t("err.c.bad_name"));return}if(tags.length>20){vcMsg(t("vx.clip.tagsMax"));return}
 F.busy=true;vcMsg("");[].forEach.call(document.querySelectorAll("#vcp .vcpub"),function(b){b.disabled=true});F.a=VC.a;F.b=VC.b;F.label=vcName();
 VXA.clip(F.item,{startSec:VC.a,endSec:VC.b,name:nm,content:F.text.trim(),tags:tags,visibility:VISK[F.vis]}).then(function(job){F.busy=false;F.st="job";F.job=job;vcEnd();vcFollow(F)},
  function(er){F.busy=false;[].forEach.call(document.querySelectorAll("#vcp .vcpub"),function(x){x.disabled=false});vcMsg(vxErr(er))})}
function vcCapHtml(F){var j=F.job||{},st=j.status||"queued",n=imesc(F.label||"");
 if(st==="done")return IC.vxok+"<span>"+t("vx.job.cap")+"</span>";
 if(st==="failed"||st==="canceled")return IC.vxwarn+"<span>"+t(st==="canceled"?"vx.job.canceled":"vx.clip.jobFail")+"</span>";
 var p=st==="running"&&j.progress!=null?Math.round(j.progress*100):null;return'<i class="vcring'+(p==null?" ind":"")+'" style="--p:'+(p==null?30:p)+'%"></i><span>'+t("vx.clip.jobCap",{n:n})+(p==null?"":" "+p+"%")+"</span>"}
function vcFollow(F){var cap=vxCapsule(vcCapHtml(F),{cls:"vcjob",act:function(){var j=F.job||{},pid=j.status==="done"&&j.result&&j.result.postId;if(pid){cap.close();post(pid)}else vcOpenJob(F)}});F.cap=cap;cap.el.setAttribute("aria-live","polite");
 vxJob(F.job,function(j){F.job=j;var shown=VC.f===F&&vcShown();if(shown)vcSheet();if(F.cap&&F.cap.el.isConnected){F.cap.el.innerHTML=vcCapHtml(F);F.cap.el.classList.toggle("vcdone",j.status==="done");F.cap.el.classList.toggle("vcfail",/failed|canceled/.test(j.status))}
  if(!vxJobEnd(j))return;
  if(j.status==="done"){var pid=j.result&&j.result.postId;vxPostIn(pid);if(F.cap){var c=F.cap;setTimeout(function(){c.close()},6000)}}})}
function vcOpenJob(F){VC.f=F;OV.f=vcSheet;vcSheet()}
/* the job sheet (from the capsule): progress / done / failed — the same contract states as before */
function vcSheet(){var F=VC.f;if(!F||F.st==="form")return;var j=F.job,h,st=j?j.status:"queued",act=/^(queued|running|importing)$/.test(st),f=st==="running"?j.progress||0:null,R0=j&&j.result||{};
 if(act)h='<div class="vcsum">'+IC.vxcut+"<span><b>"+imesc(vxTitle(F.item)+" - "+(F.label||""))+"</b><small>"+t("vx.trim.range",{a:vxT1(F.a),b:vxT1(F.b),d:vxT1(F.b-F.a)})+"</small></span></div>"+
  '<div class="vuprog">'+vuBar(f,t("vx.clip.sheet"))+'<div class="vupl"><b>'+(f==null?"":Math.round(f*100)+"%")+"</b><span>"+t(st==="queued"?"vx.job.queued":st==="importing"?"vx.job.importing":j.mode==="copy"?"vx.job.runningCopy":"vx.job.running")+'</span></div></div><div class="vxnote">'+IC.vxok+"<span>"+t("vx.job.closeNote",{posts:imesc(svc("posts"))})+"</span></div>"+
  (st!=="importing"?'<div class="grp"><button type="button" class="li sxb red" data-vc="jcancel">'+t("vx.job.cancel")+"</button></div>":"");
 else if(st==="done")h='<div class="vxdone">'+IC.vxok+"<b>"+t("vx.job.done",{posts:imesc(svc("posts"))})+"</b>"+(R0.fileName?"<small>"+imesc(R0.fileName)+"</small>":"")+"</div>"+
  (R0.mode==="copy"?'<div class="vxnote" id="vccopy">'+IC.vxwarn+"<span>"+t("vx.job.copyNote",{a:vcT2(R0.actualStartSec),b:vcT2(R0.actualEndSec)})+"</span></div>":"")+'<div class="grp"><button type="button" class="li sxb prim" data-vc="view">'+t("vx.job.view")+"</button></div>";
 else h='<div class="vxnote err" role="alert">'+IC.vxwarn+"<span>"+(st==="canceled"?t("vx.job.canceled"):t("vx.job.failed",{msg:imesc(vxErr(j.error||{code:"internal"}))}))+'</span></div><div class="grp"><button type="button" class="li sxb prim" data-vc="retry">'+t("vx.job.retry")+"</button></div>";
 vxSheet("vcs",t("vx.clip.sheet"),' data-vcst="'+st+'"','<header><button data-vxx="1" style="color:inherit">'+t("common.close")+"</button><b>"+t("vx.clip.sheet")+'</b><span class="vxhsp"></span></header>'+h+'<div class="gn err" id="vcerr" role="alert">'+imesc(F.msg||"")+"</div>")}
function vcShown(){return!!$("ov").querySelector(".sheet.vcs")}
function vcClose(){shut()}
document.addEventListener("click",function(e){if(!e.target.closest)return;var tg=e.target;
 if(tg.dataset&&tg.dataset.vxx&&vcShown()){vcClose();return}
 var b=tg.closest("button");if(!b)return;
 if(b.dataset.w==="clip"){vcStart();return}
 if(VC.on&&b.dataset.w==="th"){setTimeout(function(){vcPlace()},80);return}
 if(VC.on&&b.dataset.w&&/^(back|close|split|pip|restore)$/.test(b.dataset.w)){vcEnd(true);return}
 if(b.dataset.vcvis!=null&&VC.on&&VC.f&&!b.dataset.segm){return}
 if(b.dataset.vcvis!=null&&VC.on&&VC.f){vcRead();VC.f.vis=+b.dataset.vcvis;[].forEach.call(document.querySelectorAll("#vcp [data-vcvis]"),function(x){var on=x===b;x.setAttribute("aria-checked",on);x.setAttribute("aria-selected",on)});[].forEach.call(document.querySelectorAll("#vcp .vcpub"),function(pb){var n=t("posts.publish")+" · "+t(SXVIS[VC.f.vis]);pb.setAttribute("aria-label",n);pb.title=n});return}
 var a=b.dataset.vc;if(!a)return;e.stopPropagation();var F=VC.f;
if(a==="x"){vcEnd();return}
  if(a==="write"){vcRead();F.tx=!F.tx;var X=$("vctx");if(X)X.hidden=!F.tx;[].forEach.call(document.querySelectorAll('#vcp [data-vc="write"]'),function(y){y.setAttribute("aria-expanded",F.tx)});VC.p.classList.toggle("wr",!!F.tx);if(X)X.classList.remove("full");vcOvFit();if(F.tx){var n=$("vc-name");if(n&&VC.p.classList.contains("ov"))setTimeout(function(){try{n.focus()}catch(_){}},50)}return}if(a==="ja"||a==="jb"){VC.act=a==="ja"?"a":"b";if(VC.loop)vcLoop(false);try{vid.currentTime=VC[VC.act]}catch(_){}vcDraw();return}
 if(a==="loop"){vcLoop(!VC.loop);return}if(a==="fb"||a==="ff"){vcStep(a==="fb"?-1:1);vcTouch();return}
  if(a==="pub"){vcPub();return}if(!F)return;
 if(a==="jcancel"&&F.job){VXA.jobCancel(F.job.id).then(function(j){vxJobIn(j);if(VC.f===F){F.job=j;if(vcShown())vcSheet()}},function(er){vcMsg(vxErr(er))});return}
 if(a==="view"){var pid=F.job&&F.job.result&&F.job.result.postId;if(F.cap)F.cap.close();shut();if(pid)post(pid);return}
 if(a==="retry"){var j=F.job;if(j&&j.status==="failed"&&j.error&&j.error.code==="emby_import_timeout"){VXA.jobRetry(j.id).then(function(x){F.job=x;VX.jobs[x.id]=x;vxJob(x,VX.jobCb[x.id]||function(y){F.job=y;if(VC.f===F&&vcShown())vcSheet();if(y.status==="done")vxPostIn(y.result&&y.result.postId)});if(vcShown())vcSheet()},function(er){vcMsg(vxErr(er))});return}
  /* any other failure: back to the panel with the same range, name and text */
  if(F.cap)F.cap.close();shut();F.st="form";F.job=null;F.msg="";VC.f=F;if(V.cur===F.item&&R.classList.contains("watching"))vcStart([F.a,F.b]);return}});
document.addEventListener("input",function(e){if(!VC.on)return;if(e.target.id==="vc-name"){vcRead();vcFirst()}else if(e.target.id==="vc-text"||e.target.id==="vc-tags")vcRead()});
document.addEventListener("keydown",function(e){var tg=e.target;if(!VC.on||!tg.classList||!tg.classList.contains("vch"))return;var k=tg.classList.contains("a")?"a":"b",f=1/vcFps(),d=0;
 if(e.key==="ArrowLeft"||e.key==="ArrowDown")d=-1;else if(e.key==="ArrowRight"||e.key==="ArrowUp")d=1;else if(e.key==="Home"){e.preventDefault();vcSet(k,k==="a"?0:VC.a+VC.MIN);return}else if(e.key==="End"){e.preventDefault();vcSet(k,k==="b"?vcD():VC.b-VC.MIN);return}else return;
 e.preventDefault();e.stopPropagation();vcSet(k,VC[k]+d*(e.shiftKey?1:f))},true);
document.addEventListener("keydown",function(e){if(e.key!=="Escape"||!VC.on||$("ov").firstElementChild)return;var tg=e.target;if(tg&&(tg.tagName==="INPUT"||tg.tagName==="TEXTAREA"))return;e.stopPropagation();e.preventDefault();vcEnd()},true);
addEventListener("resize",function(){if(VC.on){vcPlace();var st=$("vcst");if(st)st.dataset.k="";vcDraw()}});
