/*@@seg:j01*/
/* ================= 看视频、播放队列、迷你窗、画中画 =================
   版式照原型（nweb-preview）：上面是贴边的播放器，返回和右上角一组按钮压在画面上，时间小胶囊在控制条上方；
   下面依次是标题行（右边收藏）、出品方一行、简介、三格数据、影片信息（可折叠的字段表）、章节横条、继续观看。
   播放器是一直在的同一个 <video>，完整页和迷你窗只换样式，所以退出不中断。
   队列规则（Demo）：默认只播这一个，不显示队列；正在播的时候再点别的视频，才把它排到「下一个」，这时才出现队列。
   每个视频记住看到哪里（以后接 Emby 的播放位置），队列里切回去从那里接着播。 */
var vid=$("vid"),V={q:[],cur:null,pos:{m0:12.6,"e0-0-2":18,m3:4.5},seen:{"e0-0-0":1,"e0-0-1":1},tap:null,acc:0,qt:null,bt:null,qual:"auto",D:30},
    QUAL=["auto","orig","1080p","720p","480p"],/*@data*/CHAP=[["开场",0],["相遇",.2],["转折",.45],["高潮",.7],["尾声",.9]];/*@end*/   /* 画质存代码，显示用 qlab()；章节名来自片源（用户内容），不翻译 */
function qlab(q){if(API.live)return lqlab(q);return q==="auto"?t("video.q.auto"):q==="orig"?t("video.q.orig"):q}
function fmt(t){t=Math.max(0,Math.floor(t||0));return Math.floor(t/60)+":"+("0"+t%60).slice(-2)}
function prog(id){return V.seen[id]?1:Math.min(1,(V.pos[id]||0)/V.D)}
function vsave(){if(!V.cur||!vid.duration)return;if(vid.ended||vid.currentTime>vid.duration-1){V.pos[V.cur]=0;V.seen[V.cur]=1}else if(vid.currentTime>0)V.pos[V.cur]=vid.currentTime}
function vload(id){EpisodeAutoplay.begin(id);if(API.live){lvload(id);return}vsave();V.cur=id;var it=vitem(id),at=V.pos[id]||0;if(natVideoOn()){natPlay(id,{u:asset("sample.mp4"),hls:false},at,{title:it.title||(it.x&&it.x.t)||"",poster:""});wdraw();return}vid.style.filter="hue-rotate("+(it.ci*47)+"deg)";
 var go=function(){try{vid.currentTime=at}catch(_){}var p=vid.play();p&&p.catch(function(){})};if(vid.readyState>=1)go();else vid.addEventListener("loadedmetadata",go,{once:true});
 if(at>1)toast(t("video.resumeFrom",{t:fmt(at)}));wdraw()}
function qfor(id){if(API.live)return lqfor(id);var it=vitem(id);if(!it.ser)return[id];var E=eps(it.ser,it.sea);return E.slice(E.indexOf(id))}      /* 电影只有自己；剧集的一集后面跟着这一季剩下的集 */
function wdraw(){if(API.live){lwdraw();return}var it=vitem(V.cur),x=it.x,mov=it.mov,fav=!!S.fav[V.cur],
  rel=MOV.filter(function(m){return m.id!==V.cur&&V.q.indexOf(m.id)<0&&!S.gone[m.id]&&vact(m.id)}).slice(0,5),
  rows=it.clip?[[t("photos.f.name"),imesc(x.name)],[t("photos.f.duration"),fsec(x.sec)],[t("photos.f.res"),x.w+" × "+x.h],[t("photos.f.fps"),t("photos.f.fpsV",{n:x.fps})],[t("photos.f.codec"),x.codec+" · AAC"],[t("photos.f.bytes"),funit(x.mb,"megabyte")],[t("photos.f.taken"),fdate(x.at,{dateStyle:"long",timeStyle:"short"})],[t("photos.f.path"),imesc(x.path)]]   /* 普通视频、家庭视频：文件信息 */
  :mov?[[t("video.f.title"),x.t],[t("video.f.orig"),x.o],[t("video.f.year"),x.y],[t("video.f.tagline"),x.tag],[t("video.f.genre"),fjoin(x.g)],[t("video.f.runtime"),funit(x.min,"minute","long")],[t("video.f.rating"),x.rate],[t("video.f.score"),x.cr+" / 10"],[t("video.f.studio"),x.st],[t("video.f.director"),x.dir],[t("video.f.country"),fregion(x.co)],[t("video.f.file"),"MKV · HEVC 10-bit · 3840×2160 · Dolby Vision"],[t("video.f.audio"),flang("ja")+" · AAC 5.1"],[t("video.f.subs"),flist([flang("zh-Hans"),flang("ja")])]]
        :[[t("video.f.show"),x.t],[t("video.f.season"),it.sea+1],[t("video.f.episode"),it.ep+1],[t("video.f.title"),it.title],[t("video.f.year"),x.y],[t("video.f.genre"),fjoin(x.g)],[t("video.f.runtime"),it.dur],[t("video.f.studio"),x.st],[t("video.f.file"),"MKV · H.264 · 1920×1080"],[t("video.f.audio"),flang("ja")+" · AAC "+t("video.stereo")],[t("video.f.subs"),flang("zh-Hans")]],
  relH=!rel.length?"":'<h2 class="relh">'+t("video.continue")+'</h2><div class="rell">'+rel.map(function(m){return'<div class="rc" data-rel="'+m.id+'"><i class="'+c(+m.id.slice(1)*2)+'"></i><div><b>'+m.t+"</b><small>"+m.y+"</small></div></div>"}).join("")+"</div>";
 var nb=it.clip?0:[5,2,4,0,3,6,1,4,3][it.ci%9];                                  /* 示例：每部片子的剧照张数不同，有的不到 3 张 */
 V.nb=nb;V.sci=it.ci;
 var two=function(n){return(n<9?"0":"")+(n+1)},ttl=mov||it.clip?it.title:'<span>'+x.t+" S"+two(it.sea)+" E"+two(it.ep)+": </span>"+it.title;   /* 剧集：剧名 S01 E01: 当集标题（当集标题加粗） */
 $("wdet").className=S.info?"info":"";
 $("wdet").innerHTML='<header class="wh"><div class="wtr"><button class="wti" data-w="info" title="'+mdesc(it.title)+'" aria-label="'+t("video.details")+'"><h1>'+ttl+"</h1></button>"+
   '<div class="wbt" data-fga="wbt"><button data-act1="share" aria-label="'+t("common.share")+'">'+IC.share+'</button><button data-act1="dl" aria-label="'+t("common.download")+'">'+IC.dl+'</button><button class="hb" data-favp="'+V.cur+'" aria-pressed="'+fav+'" aria-label="'+t("common.favorite")+'">'+IC.heart+'</button><button class="xb" data-w="info" aria-label="'+t("video.hideDetails")+'">'+IC.x+"</button></div></div></header>"+
  '<div class="db">'+(it.clip?'<div class="cd"><p>'+it.by+" · "+it.sub+"</p></div>":'<div class="cd"><p>'+it.desc+"</p></div>")+
  (it.clip?"":'<section class="chs"><h2>'+t("video.chapters")+'</h2><div class="cht" id="cht">'+CHAP.map(function(ch,j){return'<button class="ch" data-ch="'+ch[1]+'"><i class="'+c(it.ci+j)+'"></i><time>'+fmt(ch[1]*V.D)+"</time><span>"+ch[0]+"</span></button>"}).join("")+"</div></section>")+
  (nb>=3?'<section class="chs stl"><h2>'+t("video.stills")+'</h2><div class="cht">'+Array.apply(null,Array(nb)).map(function(_,j){return'<i class="'+c(it.ci*3+j*2+1)+'" data-st="'+j+'" role="button" tabindex="0" aria-label="'+t("video.stillN",{n:j+1})+'"></i>'}).join("")+"</div></section>":"")+   /* 剧照（Emby 的 Backdrop）：传回 3 张以上才显示这一条 */
  '<section class="vd" id="vd"><h2>'+t("video.details")+'</h2><dl>'+rows.map(function(r){return"<dt>"+r[0]+"</dt><dd>"+r[1]+"</dd>"}).join("")+"</dl></section></div>"+
  '<div class="rel">'+(rcsimbox(V.cur,0)||relH)+"</div>";
 $("wrec").innerHTML=(V.q.length>1?'<section class="qbox" aria-label="'+t("video.queue")+'"><h2>'+t("video.queue")+'<small>'+(V.q.indexOf(V.cur)+1)+" / "+V.q.length+'</small></h2><div class="qlist" id="qbl">'+qrows()+"</div></section>":"")+(rcsimbox(V.cur,1)||relH);   /* 横屏：队列有两条以上时，右侧先显示播放队列，再是继续观看 */
 var on=document.querySelector("#qbl .qr.on");if(on)DQLayout.reveal($("qbl"),on);
 var many=V.q.length>1;$("vqb").hidden=!many;$("vqn").textContent=many?V.q.length:"";$("watch").classList.toggle("oneq",!many);
 $("pipq").innerHTML='<header><span>'+t("video.queue")+'</span><button data-w="restore" aria-label="'+t("video.restore")+'">'+IC.max+'</button><button data-w="close" aria-label="'+t("video.closePlayer")+'">'+IC.x+'</button><button data-w="pipmin" aria-label="'+t("video.collapse")+'">'+IC.left+"</button></header>"+qrows();
 if($("watch").classList.contains("ml"))$("mlist").innerHTML=qrows();
 wsync();glassUp();episodePageDraw()}
function qrows(){if(API.live)return lqrows();return V.q.map(function(id){var it=vitem(id),on=id===V.cur;return'<div class="qr'+(on?" on":"")+'" data-qgo="'+id+'"><i class="'+c(it.ci)+'"><u style="width:'+Math.round(prog(id)*100)+'%"></u></i><div><b>'+it.title+"</b><small>"+(on?t("video.nowPlaying"):V.pos[id]>1?t("video.watchedTo",{t:fmt(V.pos[id])}):it.sub)+"</small></div>"+(on?"":'<button data-qrm="'+id+'" aria-label="'+t("video.removeQ")+'">'+IC.x+"</button>")+"</div>"}).join("")}
function qsheet(){OV.f=qsheet;ov('<div class="sheetwrap" data-shut="1"><section class="glass sheet" role="dialog" aria-modal="true" aria-label="'+t("video.queue")+'"><header><b>'+t("video.queue")+'</b><button data-shut="1">'+t("common.done")+'</button></header><div class="qlist">'+qrows()+"</div></section></div>")}
function wsync(){var ic=vid.paused?IC.play:IC.pause;$("vpp").innerHTML=ic;$("mpp").innerHTML=ic;$("vmute").innerHTML=vid.muted?IC.mute:IC.vol;$("vqual").textContent=qlab(V.qual)}
function warm(){clearTimeout(V.qt);V.qt=setTimeout(function(){if(R.classList.contains("watching")&&$("vqm").hidden)$("watch").classList.add("q")},2800)}   /* 2.8 秒没操作：控件自动收起，暂停时也一样 */
function playing(){if(b109on())return!!V.cur&&NWPL.st.playing&&(R.classList.contains("watching")||R.classList.contains("mini"));return!!V.cur&&!vid.paused&&!vid.ended&&(R.classList.contains("watching")||R.classList.contains("mini"))}
function watch(id){
 episodeBeforeOpen();
 if(id===V.cur&&(R.classList.contains("watching")||R.classList.contains("mini"))){if(R.classList.contains("mini"))wfull();return}
 if(playing()){                                                    /* 正在播：不打断，排到下一个，队列这时才出现 */
  var i=V.q.indexOf(id);if(i>=0)V.q.splice(i,1);V.q.splice(V.q.indexOf(V.cur)+1,0,id);toast(t("video.queuedNext"));wdraw();return}
 V.q=qfor(id);wfull();vload(id)}
function wfull(){if(b109on())setTimeout(NWPL.inline,0);pipOut();if(PIP.st===1){PIP.st=0;clearTimeout(PIP.t)}R.classList.remove("pipwait");if(R.classList.contains("dock"))mdock(false);R.classList.remove("mini");R.classList.add("watching");var w=$("watch");w.hidden=false;w.classList.remove("q","ml","osd");warm();window.dqTone&&dqTone()}
function pipOut(){try{if(document.pictureInPictureElement)document.exitPictureInPicture();else if(vid.webkitPresentationMode==="picture-in-picture")vid.webkitSetPresentationMode("inline")}catch(_){}}
/* 画中画（产品决定）：只有一个「进入画中画」的动作——先在这次点击 / 手势的调用栈里同步向系统要画中画，
   系统不给（接口不存在、同步抛错、Promise 被拒、WebKit 调用后 0.7 秒内没进入）就留在应用内迷你播放器。等结果时迷你窗先隐身（pipwait），
   两头不会同时出现，也不会都没有。系统画中画期间 <video> 留在文档里（缩成 1px、透明，不 display:none、不移出 DOM，否则会退出画中画）。
   iOS「添加到主屏幕」的独立模式里系统画中画不可用：那里 webkitSupportsPresentationMode('picture-in-picture') 在元数据加载后返回 false，直接不试。
   退出系统画中画：播放会话还在、没播完 → 转成应用内迷你播放器（保持播放 / 暂停和进度）；用户此时正在播放页 → 留在页内。看图页里的视频不参与。 */
var PIP={st:0,t:0};   /* st：0 没有、1 正在向系统要、2 系统画中画中 */
function pipStd(){return typeof vid.requestPictureInPicture==="function"&&document.pictureInPictureEnabled===true}
function pipCan(){var v=vid;if(!v||v.readyState<1||v.disablePictureInPicture)return false;if(!pipStd()&&typeof v.webkitSetPresentationMode!=="function")return false;
 if(typeof v.webkitSupportsPresentationMode==="function"&&!v.webkitSupportsPresentationMode("picture-in-picture"))return false;return true}
function pipFail(){if(PIP.st!==1)return;PIP.st=0;clearTimeout(PIP.t);R.classList.remove("pipwait");if(R.classList.contains("mini"))mplace()}
function pipIn(){var v=vid;if(PIP.st===2)return true;if(!pipCan())return false;PIP.st=1;R.classList.add("pipwait");clearTimeout(PIP.t);
 if(pipStd()){try{var p=v.requestPictureInPicture();PIP.t=setTimeout(pipFail,3000);if(p&&p.then)p.then(null,pipFail);return true}catch(_){}}
 if(typeof v.webkitSetPresentationMode==="function"){try{v.webkitSetPresentationMode("picture-in-picture");PIP.t=setTimeout(function(){if(v.webkitPresentationMode!=="picture-in-picture")pipFail()},700);return true}catch(_){}}
 pipFail();return false}
function pipOn(){clearTimeout(PIP.t);PIP.st=2;R.classList.remove("pipwait");R.classList.add("syspip");$("pipq").hidden=false;glassUp()}
function pipOff(){var was=PIP.st;PIP.st=0;clearTimeout(PIP.t);R.classList.remove("syspip","pipwait");$("pipq").hidden=true;if(was!==2||!V.cur)return;
 if(R.classList.contains("watching"))return;
 if(vid.ended&&V.q.indexOf(V.cur)>=V.q.length-1){wstop();return}
 if(!R.classList.contains("mini")){R.classList.add("mini");$("watch").hidden=false}mplace();mosd(true)}
function wmini(nopip){if(b109on()){nopip=true;NWPL.mode("mini")}var w=$("watch");w.classList.remove("q","th","rot","ml","osd");$("vqm").hidden=true;R.classList.remove("watching");R.classList.add("mini");mplace();if(!nopip)pipIn();draw(true)}   /* 在这次手势里直接向系统要画中画；不给就留在页面里的迷你窗 */
function wstop(){EpisodeAutoplay.begin(null);episodeChange++;episodeTracks=null;episodeChangingSource=false;
 if(episodeHistory){episodeHistory=false;episodeReturnURL=null;episodeClosing=true;history.back()}
 episodePage=null;EpisodeRail.setContext(null);R.classList.remove("natpl");NWPL.close();pb112cancel();asbOff();vb4rcclr();vb4leaveCur();if(API.live){if(!vid.ended)lvrep(false,true,true);clearInterval(LVR.iv)}vsave();vid.pause();if(API.live)vattach(vid,null);pipOut();PIP.st=0;clearTimeout(PIP.t);R.classList.remove("pipwait");if(R.classList.contains("dock"))mdock(false);R.classList.remove("mini","watching","syspip");$("watch").hidden=true;$("pipq").hidden=true;V.cur=null;V.q=[];draw(true)}
function wstep(d){var n=V.q.indexOf(V.cur)+d;if(n<0||n>=V.q.length)return false;vload(V.q[n]);return true}
function bub(t,left){var b=$("vbub");b.innerHTML=(left?IC.rw:IC.ff)+"<span>"+t+"</span>";b.hidden=false;b.className="glass cap vbub on-photo "+(left?"l":"r");glassUp();clearTimeout(V.bt);V.bt=setTimeout(function(){b.hidden=true;V.acc=0},850)}
function skip(left,quiet){var n=left?10:15;vid.currentTime=Math.max(0,Math.min(vid.duration||V.D,vid.currentTime+(left?-n:n)));if(quiet)return;V.acc=(V.acc||0)+n;bub(funit(V.acc,"second"),left)}   /* 后退 10 秒、前进 15 秒；玻璃提示只在点画面空白处时出现 */
function vmenu(kind){var m=$("vqm");if(!kind||(!m.hidden&&m.dataset.kind===kind)){m.hidden=true;return}m.dataset.kind=kind;
 if(API.live&&kind==="subs")asbMenu(m);else if(API.live&&kind==="qual")lvmenu(m);else if(API.live)m.innerHTML=mrow('role="menuitem" data-w="pip"',IC.pip,t("video.pip"));else m.innerHTML=kind==="qual"?QUAL.map(function(q){return mrow('role="menuitemradio" data-q="'+q+'" aria-checked="'+(q===V.qual)+'"',"",qlab(q))}).join(""):mrow('role="menuitem" data-w="pip"',IC.pip,t("video.pip"))+mrow('role="menuitem" data-act1="dl"',IC.dl,t("common.download"))+mrow('role="menuitem" data-act1="share"',IC.share,t("common.share"));
 if(API.live&&kind==="more"&&vuCanManage(V.cur))m.innerHTML+="<hr>"+mrow('role="menuitem" data-vmanage="edit"',IC.pen,t("vx.manage.edit"))+mrow('role="menuitem" class="red" data-vmanage="delete"',IC.trash,t("common.delete"));
 m.className="glass menu vmenu on-photo "+kind;m.hidden=false;glassUp()}
var VPORT=matchMedia("(orientation:portrait)"),VTALL=matchMedia("(max-aspect-ratio:16/18)");   /* 竖屏、够高（宽高比小于 16:18）：媒体查询给，不自己量窗口 */
/* 全屏（视频模块和看图页里的视频共用）：竖着拿时不做竖屏全屏。真机交给系统的全屏播放器；预览里把画面转成横屏 */
function fsToggle(w,v){var tall=VPORT.matches;
 if(w.classList.contains("th"))w.classList.remove("th","rot");
 else if(!document.getElementById("episodeRail")&&tall&&self===top&&"ontouchstart" in window&&v&&v.webkitEnterFullscreen&&!document.documentElement.requestFullscreen){try{v.webkitEnterFullscreen()}catch(_){}}
 else{w.classList.add("th");w.classList.toggle("rot",tall)}}
function wact(a){var w=$("watch");
 if(a==="pp"){if(vid.paused){var p=vid.play();p&&p.catch(function(){})}else vid.pause()}
 else if(a==="back"){if(playing())wmini();else wstop()}            /* 退出：正在播就转成迷你窗继续播，否则直接关 */
 else if(a==="th")fsToggle(w,vid);
 else if(a==="rw")skip(true,true);else if(a==="ff")skip(false,true);else if(a==="split"){wmini(true);mdock(true);mosd(true);return}
 else if(a==="mlist"){mlist(!w.classList.contains("ml"));return}
 else if(a==="dock")mdock(!R.classList.contains("dock"));
 else if(a==="mute"){vid.muted=!vid.muted;wsync()}
 else if(a==="qual"){vmenu("qual");return}else if(a==="subs"){vmenu("subs");return}else if(a==="more"){vmenu("more");return}
 else if(a==="pip"){vmenu();if(R.classList.contains("watching"))wmini();else pipIn()}   /* 和返回同一条链：先系统画中画，不行就应用内迷你播放器 */
 else if(a==="queue")qsheet();
 else if(a==="info"){if(R.classList.contains("wide-watch"))$("vd").scrollIntoView({behavior:"smooth",block:"start"});else{S.info=!S.info;$("wdet").className=S.info?"info":"";if(S.info)$("wdet").scrollTo({top:0,behavior:"smooth"})}}       /* 点标题：展开或收起影片信息 */
 else if(a==="prev")wstep(-1);else if(a==="next")wstep(1);
 else if(a==="restore")wfull();else if(a==="close")wstop();
 else if(a==="pipmin")$("pipq").classList.toggle("min");
 if(a!=="qual"&&a!=="more")$("vqm").hidden=true;warm();if(R.classList.contains("mini")&&a!=="restore"&&a!=="close")mosd(true)}
vid.addEventListener("play",function(){wsync();warm()});vid.addEventListener("pause",function(){wsync();$("watch").classList.remove("q");warm()});
vid.addEventListener("loadedmetadata",function(){V.D=vid.duration||30});
vid.addEventListener("timeupdate",function(){if(window.TP&&(TP.dragging||TP.keying))return;var f=vid.duration?vid.currentTime/vid.duration:0;DQLayout.fill($("vseek"),f);$("vtime").textContent=fmt(vid.currentTime)+" / "+fmt(vid.duration);DQLayout.fill($("mseek"),f);$("mt1").textContent=fmt(vid.currentTime);$("mt2").textContent="−"+fmt((vid.duration||V.D)-vid.currentTime);
 var ct=$("cht");if(ct&&API.live&&V.chap){var nw=0,ctm=vid.currentTime;V.chap.forEach(function(sx,j){if(ctm>=sx)nw=j});[].forEach.call(ct.children,function(el,j){el.classList.toggle("now",j===nw)})}else if(ct){var now=0;CHAP.forEach(function(ch,j){if(f>=ch[1])now=j});[].forEach.call(ct.children,function(el,j){el.classList.toggle("now",j===now)})}});
vid.addEventListener("ended",function(){vsave();if(EpisodeAutoplay.end()){wsync();return}if(episodePage&&episodePage.type==="boxset"){wsync();return}if(!wstep(1))wsync()});                                    /* 播完：队列里还有就接下一个 */
vid.addEventListener("enterpictureinpicture",pipOn);vid.addEventListener("leavepictureinpicture",pipOff);
vid.addEventListener("webkitpresentationmodechanged",function(){if(vid.webkitPresentationMode==="picture-in-picture")pipOn();else if(PIP.st===2)pipOff()});
(function(){var g=null,host=$("vhost"),w=$("watch");
 function rot(){return w.classList.contains("rot")}
 function bind(seek){seek.addEventListener("pointerdown",function(e){e.stopPropagation();var mv=function(ev){var r=seek.getBoundingClientRect(),f=rot()?(ev.clientY-r.top)/r.height:(ev.clientX-r.left)/r.width;if(vid.duration)vid.currentTime=Math.max(0,Math.min(1,f))*vid.duration};mv(e);
  var up=function(){removeEventListener("pointermove",mv);removeEventListener("pointerup",up)};addEventListener("pointermove",mv);addEventListener("pointerup",up);warm();if(R.classList.contains("mini"))mosd(true)})}
 /* b117: deferred preview binding */
 host.addEventListener("pointerdown",function vhDown(e){if(e.target.closest("button,.vbar,.vgrp,.vmenu,.mbar"))return;var mini=R.classList.contains("mini");
  g={x:e.clientX,y:e.clientY,moved:false,m:null,mini:mini,ox:M.x,oy:M.y,lx:e.clientX,ly:e.clientY,lt:e.timeStamp,vx:0,vy:0};if(mini&&!R.classList.contains("dock"))w.classList.add("drag");else if(mini);else host.style.transition="none"});
 addEventListener("pointermove",function vhMove(e){if(!g)return;var dx=e.clientX-g.x,dy=e.clientY-g.y;if(Math.abs(dx)>10||Math.abs(dy)>10)g.moved=true;
  if(g.mini){var dt=Math.max(1,e.timeStamp-g.lt);g.vx=.6*g.vx+.4*(e.clientX-g.lx)/dt;g.vy=.6*g.vy+.4*(e.clientY-g.ly)/dt;g.lx=e.clientX;g.ly=e.clientY;g.lt=e.timeStamp;   /* 迷你窗：跟手拖，记下松手前的速度 */
   if(g.moved&&!R.classList.contains("dock")){M.x=g.ox+dx;M.y=g.oy+dy;mset()}return}
  if(rot())return;
  if(!g.m&&Math.max(Math.abs(dx),Math.abs(dy))>=18)g.m=Math.abs(dy)>Math.abs(dx)*1.8&&dy>0?"down":"x";
  if(g.m==="down"&&R.classList.contains("watching"))host.style.transform="translateY("+Math.min(dy*.8,260)+"px) scale("+(1-Math.min(dy/innerHeight*.3,.15))+")"});
 function end(e){if(!g)return;var dx=e.clientX-g.x,dy=e.clientY-g.y,k=g,H=innerHeight;g=null;
  if(k.mini){w.classList.remove("drag");
   if(!k.moved||R.classList.contains("dock")){mosd(!w.classList.contains("osd"));return}                                               /* 迷你窗：点一下显示或收起上面的控件 */
   var c=mcorners(),still=e.timeStamp-k.lt>80,px=M.x+(still?0:k.vx*240),py=M.y+(still?0:k.vy*240);         /* 松手：顺着惯性再滑一段，吸到最近的角 */
   w.classList.remove("ml");mplace((py<(c.y0+c.y1)/2?"t":"b")+(px<(c.x0+c.x1)/2?"l":"r"));return}
  host.style.transition="transform 180ms ease-out";host.style.transform="";
  if(!k.moved){if(!$("vqm").hidden){vmenu();return}var r=host.getBoundingClientRect(),left=rot()?e.clientY<r.top+r.height/2:e.clientX<r.left+r.width/2,now=Date.now();
   if(V.tap&&V.tap.left===left&&now-V.tap.t<=320){clearTimeout(V.tap.timer);skip(left);V.tap={left:left,t:now,timer:0}}   /* 空白处同一侧连点：左边退 10 秒、右边进 15 秒，连点累加，这时才出现玻璃提示 */
   else{var tm=setTimeout(function(){w.classList.toggle("q");V.tap=null;warm()},320);V.tap={left:left,t:now,timer:tm}}      /* 单击（等 320 毫秒确认没有第二下）：收起或显示控件 */
   return}
  if(rot()){var t=dx;dx=dy;dy=-t}
  if(k.m==="down"&&dy>=Math.max(80,Math.min(140,H*.2))&&dy>Math.abs(dx)*1.8){wact("back");return}
  if(Math.abs(dx)>55&&Math.abs(dx)>Math.abs(dy)*1.4)wstep(dx<0?1:-1)}                                      /* 横滑：队列的上一个、下一个（队列只有一个时不动） */
 addEventListener("pointerup",end);addEventListener("pointercancel",end);
 document.addEventListener("dqresize",function(){mtall();if(w.classList.contains("th"))w.classList.toggle("rot",VPORT.matches);var pv=$("pv");if(pv&&pv.classList.contains("th"))pv.classList.toggle("rot",VPORT.matches);if(R.classList.contains("mini"))mplace()})})();
/* ---- 页面里的迷你窗：四个角吸附、上面的控件、往下展开的播放列表 ---- */
var M={c:"br",x:0,y:0,t:0};
function mcorners(){var rl=R.classList.contains("rail"),p=$("mprobe").getBoundingClientRect(),W=$("watch").offsetWidth,H=$("vhost").offsetHeight,bot=R.classList.contains("topbar")||rl?16:90;p={left:p.left,top:p.top,bottom:p.bottom,right:p.right-(rl?84:0)};
 return{x0:p.left+16,x1:p.right-W-16,y0:p.top+72,y1:p.bottom-bot-H,H:H,pb:p.bottom}}
function mdock(on){R.classList.toggle("dock",on);$("mdk").setAttribute("aria-pressed",on);if(!on)mplace();if(window.dqUpd)dqUpd();document.dispatchEvent(new CustomEvent("dqresize"))}   /* 固定在上方 / 放回浮窗 */
function mtall(){var ok=VTALL.matches;R.classList.toggle("tallok",ok);if(!ok&&R.classList.contains("dock"))mdock(false)}
function mset(){var w=$("watch");w.style.setProperty("--mx",M.x+"px");w.style.setProperty("--my",M.y+"px")}
function mplace(c){if(c)M.c=c;if(R.classList.contains("dock"))return;var k=mcorners();M.x=M.c[1]==="l"?k.x0:k.x1;M.y=M.c[0]==="t"?k.y0:k.y1;
 if($("watch").classList.contains("ml")){var over=M.y+k.H+8+$("mlist").offsetHeight-(k.pb-8);if(over>0)M.y-=over}   /* 列表展开后放不下：整体往上让 */
 mset()}
function mosd(on){var w=$("watch");w.classList.toggle("osd",on);clearTimeout(M.t);if(on){glassUp();if(!w.classList.contains("ml"))M.t=setTimeout(function(){w.classList.remove("osd")},2800)}}
function mlist(on){var w=$("watch");w.classList.toggle("ml",on);if(on){$("mlist").innerHTML=qrows();glassUp()}mplace();mosd(on||w.classList.contains("osd"))}
mtall();
[].forEach.call(document.querySelectorAll(".nb"),function(b){b.innerHTML=b.dataset.w==="rw"?IC.rw:IC.ff});
/* ---- 剧照放大 ---- */
var SV={i:0};
function stile(j){if(API.live&&V.stl)return'<i class="pimg"><img alt="" src="'+mdesc(lvurl(V.stl[j],1280))+'"></i>';return'<i class="'+c(V.sci*3+j*2+1)+'"></i>'}
function stills(i){SV.i=i;OV.f=function(){stills(SV.i)};ov('<section class="sv" id="sv" aria-label="'+t("video.stills")+'"><div class="svc" id="svc"><div class="svl" id="svu"></div><div class="svl" id="svs"></div></div>'+
  '<div class="svt"><button class="glass round press" data-shut="1" aria-label="'+t("common.close")+'">'+IC.x+'</button><span class="grow"></span><span class="glass cap txt" id="svn"></span></div><div class="tb" id="svtb" data-placement="bottom" data-covers="tabbar" aria-label="'+t("photos.strip")+'"></div></section>');
 tbmake($("svtb"),Array.apply(null,Array(V.nb)).map(function(_,j){return API.live&&V.stl?["pimg",16/9,false,lvurl(V.stl[j],160)]:[c(V.sci*3+j*2+1),16/9]}),function(i){SV.i=i;svdraw()});svdraw()}
function svdraw(){$("svs").innerHTML=stile(SV.i);$("svs").style.cssText="animation:none";$("svu").innerHTML="";$("svn").textContent=(SV.i+1)+" / "+V.nb;tbgo($("svtb"),SV.i);window.dqTone&&dqTone()}
function svturn(d,from){var W=innerWidth,sh=$("svs");if(SV.i+d<0||SV.i+d>=V.nb){sh.style.transition="transform 180ms ease-out";sh.style.transform="none";return}var ms=Math.max(120,Math.min(300,300*(W-Math.abs(from||0))/W)),t=SV.i+d;$("svu").innerHTML=stile(t);
 sh.style.transition="transform "+ms+"ms cubic-bezier(.2,.7,.2,1)";sh.style.transform="translateX("+(-d*W)+"px)";setTimeout(function(){SV.i=t;if($("sv"))svdraw()},ms+20)}
(function(){var g=null;
 function nxt(d){return SV.i+d}function send(d){var j=SV.i+d;return j<0||j>=V.nb}
 document.addEventListener("pointerdown",function svDown(e){if(!e.target.closest("#svc"))return;g={x:e.clientX,y:e.clientY,m:null,moved:false,on:e.target.tagName==="I"};$("svs").style.transition="none";$("svs").style.animation="none"});
 document.addEventListener("pointermove",function svMove(e){if(!g||!$("sv"))return;var dx=e.clientX-g.x,dy=e.clientY-g.y,W=innerWidth;if(Math.abs(dx)>10||Math.abs(dy)>10)g.moved=true;
  if(!g.m){if(Math.max(Math.abs(dx),Math.abs(dy))<18)return;g.m=Math.abs(dx)>=Math.abs(dy)*.75?"h":dy>0?"down":"x"}
  if(g.m==="h"){var d=dx<0?1:-1;if(d!==g.dir){g.dir=d;$("svu").innerHTML=send(d)?"":stile(nxt(d))}$("svs").style.transform="translateX("+(send(d)?dx*.25:Math.max(-W,Math.min(W,dx)))+"px)"}
  else if(g.m==="down")$("svs").style.transform="translateY("+Math.min(dy*.8,260)+"px) scale("+(1-Math.min(dy/innerHeight*.3,.15))+")"});
 document.addEventListener("pointerup",function svUp(e){if(!g||!$("sv")){g=null;return}var dx=e.clientX-g.x,dy=e.clientY-g.y,k=g,W=innerWidth,sh=$("svs");g=null;
  if(!k.moved){if(!k.on){shut();return}                                                  /* 点剧照以外的空白处：关闭；点剧照左右各 30%：上一张、下一张 */
   var r=sh.firstChild.getBoundingClientRect(),f=(e.clientX-r.left)/r.width;if(f<.3){if(SV.i>0)svturn(-1)}else if(f>.7){if(SV.i<V.nb-1)svturn(1)}return}
  if(k.m==="h"&&Math.abs(dx)>55){svturn(k.dir,dx);return}
  if(k.m==="down"&&dy>=Math.max(80,Math.min(140,innerHeight*.2))){shut();return}
  sh.style.transition="transform 180ms ease-out";sh.style.transform="none"});
 document.addEventListener("keydown",function(e){if(!$("sv"))return;if(e.key==="Escape")shut();else if(e.key==="ArrowRight"||e.key==="ArrowLeft")svturn(e.key==="ArrowRight"?1:-1)})})();
/*@@seg:j02*/
/* ---- 播放页 ---- */
function lqfor(id){for(var k in LVS){var SS=LVS[k].seasons;for(var i=0;i<SS.length;i++){var E=SS[i].episodes.map(function(e){return e.id}),j=E.indexOf(id);if(j>=0)return E.slice(j)}}return[id]}   /* 一集：后面跟着这一季剩下的集 */
function lvload(id){pb112cancel();if(V.cur&&V.cur!==id){vb4leaveCur();if(vid.ended)lvrep(false,true);else lvrep(false,true,true)}vsave();V.cur=id;V.chap=null;V.stl=null;V.aud=null;V.sub=null;var d=LVD[id];
 if(!d){var run=PB112RUN;vattach(vid,null);lwdraw();API.videos.item(id).then(function(r){delete LVE[id];LVD[id]=r;lmput(r);if(V.cur===id&&PB112RUN===run)lvstart(id)},function(e){if(PB112RUN===run){lmerr(e);if(e&&(e.code==="media_forbidden"||e.code==="media_not_found")){LVE[id]=e.code;lwdraw()}else toast(errText(e))}});return}
 lvstart(id)}
function lvstart(id){var d=LVD[id];V.chap=(d.chapters||[]).map(function(c0){return c0.startSec||0});V.stl=d.backdrops&&d.backdrops.length>=3?d.backdrops:null;V.nb=V.stl?V.stl.length:0;
 [].forEach.call(vid.querySelectorAll("track"),function(x){x.remove()});
 ((d.media&&d.media.subtitles)||[]).forEach(function(s){var tr=document.createElement("track");tr.kind="subtitles";tr.src=s.url;tr.label=s.title||s.lang||"#"+s.index;if(s.lang)tr.srclang=String(s.lang).slice(0,2);tr.dataset.idx=s.index;vid.appendChild(tr)});
 V.sub=asbPref(d);
 if(episodeTracks&&episodeTracks.id===id){V.aud=episodeTracks.audio;V.sub=episodeTracks.sub}
 asbBtn();lvsrc(d,meU()&&!d.played&&d.positionSec>1?d.positionSec:0,true);lwdraw()}
/*@@seg:j03*/
function lwdraw(){var d=LVD[V.cur],x=LMI[V.cur]||{};if(!d){$("wdet").innerHTML=LVE[V.cur]?'<div class="empty">'+IC.cloud+"<b>"+t(LVE[V.cur]==="media_forbidden"?"cse.permission":"video.notFound")+"</b></div>":lmwait();$("wrec").innerHTML="";wsync();glassUp();return}
 var ep=d.kind==="episode",two=function(n){return(n<10?"0":"")+n},ttl=ep&&d.seriesName?"<span>"+imesc(d.seriesName)+(d.season!=null?" S"+two(d.season)+" E"+two(d.episode):"")+": </span>"+imesc(d.title):imesc(d.title),m=d.media||{},
  rows=[[t("video.f.title"),imesc(d.title)]];
 if(ep&&d.seriesName)rows.push([t("video.f.show"),imesc(d.seriesName)]);if(ep&&d.season!=null)rows.push([t("video.f.season"),d.season]);if(ep&&d.episode!=null)rows.push([t("video.f.episode"),d.episode]);
 if(d.year)rows.push([t("video.f.year"),d.year]);if(d.durationSec)rows.push([t("video.f.runtime"),fsec(Math.round(d.durationSec))]);
 var fl=[m.container&&String(m.container).toUpperCase(),m.videoCodec&&String(m.videoCodec).toUpperCase(),m.w&&m.h?m.w+"×"+m.h:null].filter(Boolean);if(fl.length)rows.push([t("video.f.file"),imesc(fl.join(" · "))]);
 if(m.bitrate)rows.push([t("photos.f.bitrate"),funit(m.bitrate/1e6,"megabit-per-second")]);
 if(m.audio&&m.audio.length)rows.push([t("video.f.audio"),imesc(fjoin(m.audio.map(function(a){return[a.lang?flang(a.lang):a.title,a.codec&&String(a.codec).toUpperCase()].filter(Boolean).join(" ")})))]);
 if(m.subtitles&&m.subtitles.length)rows.push([t("video.f.subs"),imesc(fjoin(m.subtitles.map(function(s){return s.lang?flang(s.lang):s.title||"#"+s.index})))]);
 $("wdet").className=S.info?"info":"";
 $("wdet").innerHTML='<header class="wh"><div class="wtr"><button class="wti" data-w="info" title="'+mdesc(d.title)+'" aria-label="'+t("video.details")+'"><h1>'+ttl+"</h1></button>"+
   '<div class="wbt">'+vowbt(d)+(vuCanManage(V.cur)?'<button data-vmanage="menu" aria-label="'+t("common.more")+'">'+IC.dots+'</button>':"")+(meU()?'<button data-lvplayed="1" aria-pressed="'+!!d.played+'" aria-label="'+t("video.markWatched")+'" title="'+t("video.markWatched")+'">'+IC.okc+'</button><button class="hb" data-favp="'+mdesc(V.cur)+'" aria-pressed="'+!!d.fav+'" aria-label="'+t("common.favorite")+'">'+IC.heart+"</button>":"")+'<button class="xb" data-w="info" aria-label="'+t("video.hideDetails")+'">'+IC.x+"</button></div></div></header>"+
  '<div class="db">'+(d.overview?'<div class="cd"><p>'+imesc(d.overview)+"</p></div>":"")+
  (d.chapters&&d.chapters.length?'<section class="chs"><h2>'+t("video.chapters")+'</h2><div class="cht" id="cht">'+d.chapters.map(function(ch){return'<button class="ch" data-chs="'+(ch.startSec||0)+'"><i class="lz">'+(ch.image?'<img alt="" src="'+mdesc(lvurl(ch.image,160))+'">':"")+"</i><time>"+fmt(ch.startSec)+"</time><span>"+imesc(ch.name||"")+"</span></button>"}).join("")+"</div></section>":"")+
  (V.stl?'<section class="chs stl"><h2>'+t("video.stills")+'</h2><div class="cht">'+V.stl.map(function(u,j){return'<i class="lz" data-st="'+j+'" role="button" tabindex="0" aria-label="'+t("video.stillN",{n:j+1})+'"><img alt="" src="'+mdesc(lvurl(u,320))+'"></i>'}).join("")+"</div></section>":"")+
  '<section class="vd" id="vd"><h2>'+t("video.details")+"</h2><dl>"+rows.map(function(r){return"<dt>"+r[0]+"</dt><dd>"+r[1]+"</dd>"}).join("")+'<dt id="pb112label" hidden></dt><dd id="pb112info" hidden></dd></dl></section></div>'+'<div class="rel">'+rcsimbox(V.cur,0)+"</div>";
 pb112info();$("wrec").innerHTML=V.q.length>1?'<section class="qbox" aria-label="'+t("video.queue")+'"><h2>'+t("video.queue")+"<small>"+(V.q.indexOf(V.cur)+1)+" / "+V.q.length+'</small></h2><div class="qlist" id="qbl">'+lqrows()+"</div></section>":"";$("wrec").insertAdjacentHTML("beforeend",rcsimbox(V.cur,1));lzfill($("wdet"));lzfill($("wrec"));
 var many=V.q.length>1;$("vqb").hidden=!many;$("vqn").textContent=many?V.q.length:"";$("watch").classList.toggle("oneq",!many);
 $("pipq").innerHTML='<header><span>'+t("video.queue")+'</span><button data-w="restore" aria-label="'+t("video.restore")+'">'+IC.max+'</button><button data-w="close" aria-label="'+t("video.closePlayer")+'">'+IC.x+'</button><button data-w="pipmin" aria-label="'+t("video.collapse")+'">'+IC.left+"</button></header>"+lqrows();
 if($("watch").classList.contains("ml"))$("mlist").innerHTML=lqrows();void x;
 wsync();glassUp();episodePageDraw()}
function lqrows(){return V.q.map(function(id){var x=LVD[id]||LMI[id]||{title:"…"},on=id===V.cur;return'<div class="qr'+(on?" on":"")+'" data-qgo="'+mdesc(id)+'"><i class="lz">'+(x.thumb?'<img alt="" src="'+mdesc(lvurl(x.thumb,140))+'">':"")+lvprog(x)+"</i><div><b>"+imesc(x.title)+"</b><small>"+(on?t("video.nowPlaying"):meU()&&x.positionSec>1?t("video.watchedTo",{t:fmt(x.positionSec)}):lvsub(x))+"</small></div>"+(on?"":'<button data-qrm="'+mdesc(id)+'" aria-label="'+t("video.removeQ")+'">'+IC.x+"</button>")+"</div>"}).join("")}
/*@@seg:j04*/
// Older servers and offline playback can still read the existing per-member device preference.
var episodeSettingRemote = false;
function episodeDemoPreference() {
    try { return localStorage.getItem("nweb-demo-next:" + ME_ID) !== "off"; }
    catch (_) { return true; }
}
function episodeSavePreference(value) {
    var member = meU(), previous = S.set.auto;
    S.set.auto = value;
    document.dispatchEvent(new Event("episodepreferencechange"));
    if (!member) return;
    if (!API.live) {
        try { localStorage.setItem("nweb-demo-next:" + member.id, value ? "on" : "off"); } catch (_) {}
        return;
    }
    API.prefs.save();
    if (!episodeSettingRemote) return;
    API.settings.put({"video.autoplay_next": value}).catch(function () {
        if (!meU() || meU().id !== member.id || S.set.auto !== value) return;
        S.set.auto = previous;
        API.prefs.save();
        document.dispatchEvent(new Event("episodepreferencechange"));
        if ($("sx")) sxdraw(0);
        var quick = document.querySelector('[data-sw="auto"]');
        if (quick) quick.setAttribute("aria-checked", String(previous));
    });
}

/* Episode and collection cards share the page rail and the fullscreen picker. */
var EpisodeRail = (function () {
    var context = null, selectedSeason = null, picker = null, opener = null;
    var nextControl, pickerControl;
    function ready() { return !!context && context.itemId === V.cur; }
    function nextItem() { return ready() ? context.next : null; }
    function seasonLabel(season) {
        if (season.index === 0) return t("video.specials");
        return season.index == null ? season.label : t("video.season", {n:season.index});
    }
    function card(item, collection) {
        var current = item.id === V.cur;
        var number = !collection && item.episode != null ? t("video.ep", {e:item.episode}) : "";
        var progress = Math.round(Math.min(1, Math.max(0, item.progress || 0)) * 100);
        var art = item.thumb ? '<img loading="lazy" alt="" src="'+mdesc(item.thumb)+'">' :
            '<span class="dq-ep-placeholder '+(item.ci == null ? '' : c(item.ci))+'"></span>';
        var status = item.played ? '<span class="dq-ep-check" aria-label="'+mdesc(t("video.flt.watched"))+'">'+IC.chk+'</span>' :
            progress ? '<span class="dq-ep-progress" style="--dq-progress:'+progress+'%"></span>' : '';
        return '<button type="button" data-dq-episode="'+mdesc(item.id)+'" class="dq-ep-card dq-ep-card-button'+
            (collection ? ' is-collection' : '')+(current ? ' is-current' : '')+'"'+(current ? ' aria-current="true"' : '')+'>'+
            '<span class="dq-ep-art">'+art+status+(number ? '<span class="dq-ep-number">'+imesc(number)+'</span>' : '')+
            (current ? '<span class="dq-ep-playing">'+imesc(t("video.nowPlaying"))+'</span>' : '')+'</span>'+
            '<span class="dq-ep-copy"><strong class="dq-ep-title">'+imesc(item.title)+'</strong>'+
            '<span class="dq-ep-meta">'+(item.durationSec ? fmt(item.durationSec) : '')+'</span></span></button>';
    }
    function paint(target, full) {
        var seasons = context.seasons, collection = context.type === "boxset";
        var season = seasons.find(function (s) { return s.id === selectedSeason; }) || seasons[0];
        var heading;
        if (!collection && seasons.length > 1) {
            heading = '<label class="dq-ep-season"><select data-dq-season aria-label="'+mdesc(t("video.f.season"))+'">'+
                seasons.map(function (s) { return '<option value="'+mdesc(s.id)+'"'+(s === season ? ' selected' : '')+'>'+imesc(seasonLabel(s))+'</option>'; }).join("")+'</select></label>';
        } else heading = '<h2>'+imesc(t(collection ? "video.collectionRail" : "video.currentSeason"))+'</h2>';
        target.innerHTML = '<header class="dq-ep-header">'+heading+(full ? '<div class="dq-ep-actions"><button data-dq-close aria-label="'+mdesc(t("common.close"))+'">'+IC.x+'</button></div>' : '')+'</header>'+
            '<div class="dq-ep-list" data-dq-list aria-label="'+mdesc(t("video.episodes.title"))+'">'+
            (season.episodes || []).map(function (item) { return card(item, collection); }).join("")+'</div>';
        var row = target.querySelector(".dq-ep-list"), current = row.querySelector('[aria-current]');
        if (current) requestAnimationFrame(function () {
            if (row.isConnected) DQLayout.center(row, current);   /* 选集卡轨道：当前集居中，由底座按容器取位（不量 offsetLeft／clientWidth） */
        });
    }
    function bind(target) {
        target.addEventListener("change", function (e) {
            if (!e.target.matches("[data-dq-season]")) return;
            selectedSeason = e.target.value;
            refresh();
            episodeLoadSeason(selectedSeason);
        });
        target.addEventListener("click", function (e) {
            var button = e.target.closest("button");
            if (!button) return;
            if (button.hasAttribute("data-dq-close")) { close(); return; }
            if (button.hasAttribute("data-dq-episode")) {
                if (picker) close();
                if (button.dataset.dqEpisode !== V.cur) switchEpisode(button.dataset.dqEpisode);
            }
        });
        target.addEventListener("keydown", function (e) {
            var button = e.target.closest("[data-dq-episode]");
            if (!button || (e.key !== "ArrowLeft" && e.key !== "ArrowRight")) return;
            e.preventDefault(); e.stopPropagation();
            var sibling = e.key === "ArrowLeft" ? button.previousElementSibling : button.nextElementSibling;
            if (sibling) { sibling.focus({preventScroll:true}); sibling.scrollIntoView({block:"nearest", inline:"nearest"}); }
        });
    }
    function close() {
        if (!picker) return;
        picker.remove(); picker = null;
        if (opener && opener.isConnected && !opener.hidden) opener.focus({preventScroll:true});
        opener = null;
    }
    function open() {
        if (!ready() || !context.seasons.length || picker) return;
        opener = document.activeElement;
        picker = document.createElement("div"); picker.className = "dq-ep-fullscreen";
        picker.innerHTML = '<div class="dq-ep-full-backdrop"></div><section class="glass sheet dq-ep-full-panel" role="dialog" aria-modal="true" aria-label="'+mdesc(t("video.episodes.title"))+'"><div class="dq-ep-full-content"></div></section>';
        $("vhost").appendChild(picker);
        var content = picker.querySelector(".dq-ep-full-content");
        bind(content); paint(content, true);
        picker.addEventListener("pointerdown", function (e) { e.stopPropagation(); });
        picker.addEventListener("click", function (e) { if (e.target.matches(".dq-ep-full-backdrop")) close(); });
        picker.addEventListener("keydown", function (e) { if (e.key === "Escape") { e.preventDefault();e.stopPropagation();close(); } });
        requestAnimationFrame(function () { if (picker) { picker.classList.add("is-open"); picker.querySelector("[data-dq-close]").focus({preventScroll:true}); } });
    }
    function controls(show) {
        if (show && !pickerControl) {
            var group = document.querySelector("#vhost .vgrp");
            nextControl = document.createElement("button");
            nextControl.type = "button"; nextControl.setAttribute("data-dq-ep-next-host","");
            nextControl.innerHTML = {{I:skip-forward}};
            nextControl.onclick = function () { var item = nextItem(); if (item) switchEpisode(item.id); };
            pickerControl = document.createElement("button");
            pickerControl.type = "button"; pickerControl.setAttribute("data-dq-picker","");
            pickerControl.innerHTML = {{I:list-video}}; pickerControl.onclick = open;
            group.prepend(nextControl, pickerControl);
        }
        if (!pickerControl) return;
        pickerControl.hidden = !show; nextControl.hidden = !show || !nextItem();
        pickerControl.setAttribute("aria-label", t("video.episodes.title"));
        nextControl.setAttribute("aria-label", t("video.autoplay.nextTitle"));
    }
    function refresh() {
        var show = ready() && context.seasons.length > 0, section = $("episodeRail");
        controls(show);
        if (!show) { if (section) section.remove(); close(); return; }
        if (!section) {
            section = document.createElement("section"); section.id = "episodeRail";
            section.className = "dq-ep-shell"; section.setAttribute("data-dq-episodes","");
            var body = $("wdet").querySelector(".db");
            $("wdet").insertBefore(section, body);
            bind(section);
        }
        paint(section, false);
        if (picker) paint(picker.querySelector(".dq-ep-full-content"), true);
    }
    function setContext(next) {
        var changed = context !== next;
        context = next;
        if (changed) selectedSeason = next && next.currentSeasonId;
        refresh();
        if (changed && next) {
            document.dispatchEvent(new Event("episodecontextchange"));
            if (NWPL.st.on && NWEB_NATIVE.caps.player.episodeControls) {
                natCall("player.episodes", {id:V.cur, canSelect:!!next.seasons.length, canPlayNext:!!nextItem()}).catch(noop);
            }
        }
    }
    NWPL.on("intent", function (p) {
        if (!ready() || (p.id != null && String(p.id) !== String(V.cur))) return;
        if (p.action === "next" && nextItem()) switchEpisode(nextItem().id);
        if (p.action === "episodes") open();
    });
    return {pickerOpen:function () { return !!picker; }, setContext:setContext, refresh:refresh, ready:ready, nextItem:nextItem, openFullscreen:open, closeFullscreen:close};
})();

// Each watch item owns its requests. A late season or BoxSet response cannot repaint a newer item.
var episodePage = null;

function episodeCard(item, collection) {
    return Object.assign({}, item, {
        number: item.episode,
        thumb: lvurl(collection ? item.poster || item.thumb : item.thumb || item.poster, 320)
    });
}

function episodeDemoPage(id) {
    var context = {itemId:id, currentId:id, type:"video", seasons:[], next:null};
    if (!/^e\d+-\d+-\d+$/.test(id)) return context;
    var item = vitem(id);
    context.type = "series";
    context.seasons = item.x.seas.map(function (_, seasonIndex) {
        return {id:String(seasonIndex + 1), index:seasonIndex + 1, episodes:
            eps(item.ser, seasonIndex).filter(function (eid) { return !S.gone[eid]; }).map(function (eid) {
                var e = vitem(eid);
                return {id:eid, kind:"episode", title:e.title, season:seasonIndex + 1, episode:e.ep + 1,
                    number:e.ep + 1, durationSec:(item.ser === "s1" ? 14 + e.ep * 3 % 6 : 42 + e.ep * 5 % 7) * 60,
                    progress:prog(eid), played:!!V.seen[eid], ci:e.ci};
            })};
    });
    context.currentSeasonId = String(item.sea + 1);
    var items = context.seasons.flatMap(function (season) {return season.episodes;});
    context.next = items[items.findIndex(function (episode) {return episode.id === id;}) + 1] || null;
    return context;
}

function episodeReadSeason(season) {
    if (season.episodes) return Promise.resolve();
    if (!season.loading) {
        season.loading = API.videos.seasonEpisodes(season.id).then(function (result) {
            season.episodes = result.items.map(function (episode) { return episodeCard(episode, false); });
        }).finally(function () { delete season.loading; });
    }
    return season.loading;
}

function episodeLoadSeason(id) {
    var state = episodePage;
    if (!state || !state.seasons) return;
    var season = state.seasons.find(function (s) { return String(s.id) === String(id); });
    if (!season || season.episodes) return;
    episodeReadSeason(season).then(function () {
        if (episodePage === state) EpisodeRail.setContext(state);
    }, function (error) { if (episodePage === state) toast(errText(error)); });
}

async function episodeReadPage(state, item) {
    if (item.kind === "movie") {
        var box = await API.videos.collection(item.id);
        if (box.collection && box.items.length) {
            state.type = "boxset";
            state.seasons = [{id:box.collection.id, label:box.collection.title,
                episodes:box.items.map(function (movie) { return episodeCard(movie, true); })}];
        }
    } else if (item.kind === "episode") {
        var results = await Promise.all([API.videos.seasons(item.seriesId), API.videos.nextEpisode(item.id)]);
        state.type = "series";
        state.seasons = results[0].seasons.map(function (s) {
            return {id:s.id, index:s.index, label:s.name, isSpecial:s.index === 0};
        });
        var season = state.seasons.find(function (s) {
            return item.seasonId != null ? String(s.id) === String(item.seasonId) : s.index === item.season;
        });
        if (season) {
            state.currentSeasonId = season.id;
            await episodeReadSeason(season);
        }
        state.next = results[1].item ? episodeCard(results[1].item, false) : null;
    }
    if (episodePage === state && V.cur === state.itemId) EpisodeRail.setContext(state);
}

function episodePageDraw() {
    if (!V.cur || !window.EpisodeRail) return;
    if (episodePage && episodePage.itemId === V.cur) { EpisodeRail.refresh(); return; }
    EpisodeRail.setContext(null);
    if (!API.live) {
        episodePage = episodeDemoPage(V.cur);
        EpisodeRail.setContext(episodePage);
        return;
    }
    var item = LVD[V.cur];
    if (!item) { episodePage = null; return; }
    var state = {itemId:V.cur, currentId:V.cur, type:item.kind, seasons:[], next:null};
    episodePage = state;
    episodeReadPage(state, item).catch(function (error) {
        // A frozen older backend has no rail endpoints. Its normal watch page remains usable.
        if (episodePage === state && error.status !== 404) toast(errText(error));
    });
}

var episodeReturnURL = null, episodeHistory = false, episodeClosing = false, episodeChange = 0, episodeNativeRequest = null;
var episodeTracks = null, episodeChangingSource = false;
function episodeHistoryEntry() {
    if (episodeHistory || !episodeReturnURL) return;
    // The app normally replaces its current URL. Restore the originating page in that slot first.
    var playerURL = location.href;
    history.replaceState(history.state, "", episodeReturnURL);
    history.pushState(null, "", playerURL);
    episodeHistory = true;
}
function episodeBeforeOpen() {
    if (!V.cur || (!R.classList.contains("watching") && !R.classList.contains("mini"))) {
        episodeReturnURL = rread().includes("~watch") ? null : location.href;
    }
}
function episodeTrackChoice(oldTracks, index, choices, audio) {
    var previous = oldTracks.find(function (s) {return s.index === index;});
    if (!previous && audio) previous = oldTracks.find(function (s) {return s.isDefault;});
    if (!audio && index == null && oldTracks.length) return null;
    function language(track) {
        var tag = String(track && track.lang || "").trim().replace(/_/g, "-").toLowerCase();
        if (!tag || tag === "und") return "";
        try { return new Intl.Locale(tag).baseName; } catch (_) { return tag; }
    }
    var preferred = language(previous);
    var matched = preferred && (choices.find(function (s) {return language(s) === preferred;}) ||
        choices.find(function (s) {return language(s).split("-")[0] === preferred.split("-")[0];}));
    var track = matched || choices.find(function (s) {return s.isDefault;});
    return !track || (audio && track.isDefault) ? null : track.index;
}
async function switchEpisode(id) {
    var from = V.cur, native = NWPL.st.on;
    if (!id || id === from || !from || episodeNativeRequest) return false;
    if (native && !NWEB_NATIVE.caps.player.replace) { toast(t("video.episodeShellUpdate")); return false; }
    var request = ++episodeChange;
    try {
        var detail = API.live && (LVD[id] || await API.videos.item(id));
        if (V.cur !== from || request !== episodeChange) return false;
        if (detail) { LVD[id] = detail; lmput(detail); }
        var before = (LVD[from] || {}).media || {}, after = (detail || {}).media || {};
        var audio = episodeTrackChoice(before.audio || [], V.aud, after.audio || [], true);
        var sub = episodeTrackChoice(before.subtitles || [], V.sub, after.subtitles || [], false);
        if (native) {
            var src = detail ? lvpick(detail.playback, after, V.qual, audio) : {u:asset("sample.mp4")};
            if (src && detail) src = await natNegotiate(id, detail, src, detail.played ? 0 : detail.positionSec || 0, audio, sub);
            if (V.cur !== from || request !== episodeChange) return false;
            if (!src) { toast(t("video.err.play")); return false; }
            var pl = {id:id, url:natAbs(src.u), title:detail ? detail.title : vitem(id).title,
                startAt:detail && !detail.played ? detail.positionSec || 0 : 0,
                poster:detail ? natAbs(detail.poster || detail.thumb || "") : "", headers:{}, autoplay:true,
                mode:NWPL.st.mode, pip:NWPL.st.pip, volume:NWPL.st.volume, muted:NWPL.st.muted,
                audioIndex:audio, quality:V.qual, subtitle:asbNat(id, sub), subtitles:asbNatList(id), subtitleSelected:sub==null?-1:sub};
            b109hint(pl, audio);
            episodeNativeRequest = pl;
            await NWPL.replace(pl);
            if (request !== episodeChange || V.cur !== from) return false;
            NAT.vid = id; NAT.last = pl;
        }
        episodeHistoryEntry();
        V.q = qfor(id);
        episodeTracks = {id:id, audio:audio, sub:sub};
        episodeChangingSource = true;
        vload(id);
        rsync();
        return true;
    } catch (error) {
        if (request === episodeChange) toast(error.code ? errText(error) : t("video.err.play"));
        return false;
    } finally {
        if (request === episodeChange) { episodeTracks = null; episodeChangingSource = false; }
        if (native) episodeNativeRequest = null;
    }
}
addEventListener("popstate", function () {
    if (!episodeHistory && !episodeClosing) return;
    var stop = episodeHistory;
    episodeClosing = false; episodeHistory = false; episodeReturnURL = null;
    if (stop) wstop();
    var route = rread();
    if (route.length) rapply(route);
    draw(true);
});

// An offer belongs to exactly one item. Seeking back, closing, or selecting another item retires it.
var EpisodeAutoplay = (function () {
    var current = null, target = null, panel = null, mode = "", timer = 0, deadline = 0;
    var dismissed = false, pendingEnd = false, autoCount = 0, advancing = false;
    function clear() {
        clearTimeout(timer); timer = 0;
        if (panel) panel.remove();
        panel = null; mode = ""; target = null;
    }
    function begin(id) {
        clear(); current = id; pendingEnd = false; dismissed = false;
        if (!id) autoCount = 0;
    }
    function hidden() {
        return document.hidden || !!document.pictureInPictureElement || PIP.st === 2 ||
            vid.webkitPresentationMode === "picture-in-picture" || (NWPL.st.on && NWPL.st.pip);
    }
    function addPanel() {
        panel = document.createElement("section"); panel.id = "b114card"; panel.className = "b114card";
        if (NWPL.st.on) $("vhost").after(panel);
        else $("vhost").appendChild(panel);
        panel.addEventListener("pointerdown", function (e) { e.stopPropagation(); });
        panel.addEventListener("click", function (e) {
            var b = e.target.closest("[data-b114]");
            if (!b) return;
            if (b.dataset.b114 === "play" || b.dataset.b114 === "continue") {
                autoCount = 0; advance(false);
            } else {
                dismissed = true; clear();
                if (NWPL.st.on) {
                    NWPL.cmd("seek", LVD[V.cur] && LVD[V.cur].durationSec || V.D); NWPL.cmd("pause");
                } else if (Number.isFinite(vid.duration)) {
                    vid.pause(); vid.currentTime = vid.duration;
                }
            }
        });
    }
    function actions(primary, secondary, confirm) {
        return '<div class="b114actions"><button type="button" data-b114="'+(confirm ? "continue" : "play")+'">'+
            imesc(primary)+'</button><button type="button" data-b114="'+(confirm ? "stop" : "cancel")+'">'+imesc(secondary)+'</button></div>';
    }
    function advance(automatic) {
        if (advancing || !target || current !== V.cur) return;
        var next = target, previous = current;
        advancing = true; clear();
        switchEpisode(next.id).then(function (ok) {
            if (ok && automatic) autoCount++;
            if (!ok && current === previous) dismissed = true;
        }).finally(function () { advancing = false; });
    }
    function tick() {
        if (mode !== "countdown" || current !== V.cur) return;
        var left = Math.max(0, deadline - Date.now());
        panel.querySelector("[data-b114-count]").textContent = Math.ceil(left / 1000);
        panel.querySelector("[data-b114-ring]").style.strokeDashoffset = String(100 - left / 80);
        if (!left) advance(true);
        else timer = setTimeout(tick, Math.min(200, left));
    }
    function showOffer() {
        var next = EpisodeRail.nextItem();
        if (!next || dismissed || advancing) return;
        var desired = S.set.auto === false ? "manual" : autoCount >= 3 ? "ask" : "countdown";
        if (mode === desired) return;
        clear(); target = next; mode = desired;
        if (desired === "ask") {
            if (NWPL.st.on) NWPL.cmd("pause"); else vid.pause();
        }
        if (hidden()) {
            if (desired === "countdown") advance(true);
            return;
        }
        addPanel();
        if (desired === "ask") {
            panel.innerHTML = '<strong>'+imesc(t("video.autoplay.stillWatching"))+'</strong>'+
                actions(t("video.autoplay.continue"), t("video.autoplay.stop"), true);
            return;
        }
        var ring = desired === "countdown" ? '<span class="b114ring"><svg viewBox="0 0 38 38" aria-hidden="true"><circle class="b114ring-bg" cx="19" cy="19" r="16"/><circle data-b114-ring cx="19" cy="19" r="16" pathLength="100"/></svg><b data-b114-count>8</b></span>' : "";
        panel.innerHTML = '<div class="b114poster">'+(next.thumb ? '<img data-b114-poster alt="" src="'+mdesc(next.thumb)+'">' : '')+
            '</div><div class="b114copy"><small>'+imesc(t("video.autoplay.nextTitle"))+'</small><b>'+imesc(t("video.ep",{e:next.episode}))+
            '</b><span>'+imesc(next.title)+'</span></div>'+ring+actions(t("video.autoplay.playNow"),t("video.autoplay.cancel"),false);
        if (desired === "countdown") { deadline = Date.now() + 8000; tick(); }
    }
    function finale() {
        if (mode === "final" || dismissed || hidden()) return;
        clear(); mode = "final"; addPanel();
        panel.classList.add("b114-similar");
        panel.innerHTML = '<div class="b114-final-head"><strong>'+imesc(t("video.reco.row.similar"))+'</strong><button data-b114="cancel" aria-label="'+mdesc(t("common.close"))+'">'+IC.x+'</button></div>'+rcsimbox(current,0);
        lzfill(panel);
    }
    function isEpisode() {
        return API.live ? !!LVD[V.cur] && LVD[V.cur].kind === "episode" : /^e\d+-/.test(V.cur || "");
    }
    function end() {
        if (current !== V.cur || !current || !isEpisode()) return false;
        if (dismissed || advancing) return true;
        pendingEnd = true;
        if (!EpisodeRail.ready()) return true;
        if (EpisodeRail.nextItem()) showOffer(); else finale();
        return true;
    }
    function seek(position, duration) {
        if (!isEpisode() || advancing || !duration || current !== V.cur) return;
        if (duration-position > 3) {
            pendingEnd = false; dismissed = false; clear();
        } else if (!dismissed) {
            pendingEnd = true;
            if (EpisodeRail.ready() && EpisodeRail.nextItem()) showOffer();
        }
    }
    function visibility() {
        if (!current || !pendingEnd) return;
        if (hidden() && mode === "countdown") advance(true);
        else if (!hidden() && !panel) { clear(); end(); }
    }
    ["pointerdown","keydown","wheel","touchstart"].forEach(function (event) {
        document.addEventListener(event, function () { autoCount = 0; }, {capture:true, passive:true});
    });
    vid.addEventListener("seeked", function () { seek(vid.currentTime, vid.duration); });
    vid.addEventListener("play", function () { if (mode === "final") { clear(); pendingEnd = false; } });
    document.addEventListener("episodecontextchange", function () { if (pendingEnd) end(); });
    document.addEventListener("episodepreferencechange", function () { if (pendingEnd) { clear(); end(); } });
    document.addEventListener("visibilitychange", visibility);
    vid.addEventListener("enterpictureinpicture",visibility); vid.addEventListener("leavepictureinpicture",visibility);
    NWPL.on("state", function (p) {
        if (String(p.id) !== String(V.cur) || !NWPL.st.on) return;
        if (p.state === "ended") end();
        else if (p.seeking || p.state === "seeked") seek(p.position, p.duration);
        visibility();
    });
    NWPL.on("intent", function (p) { if (p.by === "user" || p.action) autoCount = 0; });
    return {begin:begin, end:end};
})();

/* b117 (0640b): Emby progress thumbnails for the web player.
   The manifest is deliberately small and same-origin:
     GET /api/videos/item/:id/trickplay
       {available, intervalSeconds, count, width, height}
     GET /api/videos/item/:id/trickplay/:index
   A demo manifest uses the same selector and preview code, so the fallback
   behaviour is exercised without inventing a second player implementation. */
var TP = {id:null, meta:null, images:{}, loading:{}, queue:[], queued:{}, warm:0,
    seq:0, exactIndex:null, exactToken:0, hover:false, dragging:false, keying:false,
    pointer:null, keyState:null, anchor:null, manifest:null, manifestWarm:0, prefetchPlan:null,
    prefetchSeen:{}, prefetchLimit:8};

function tpParam() {
    try { return new URLSearchParams(location.search).get("tp") || ""; }
    catch (_) { return ""; }
}

function tpDemoMeta(id) {
    var mode = tpParam();
    if (mode === "none" || mode === "off") return {available:false};
    var duration = (typeof V !== "undefined" && V.D > 0) ? V.D : 30;
    var interval = Math.max(1, Math.ceil(duration / 10));
    return {available:true, intervalSeconds:interval, count:Math.max(1, Math.ceil(duration / interval)),
        width:320, height:180, demo:true, id:String(id)};
}

function tpDemoFrame(id, index, meta) {
    var t0 = Math.max(0, index * (meta.intervalSeconds || 1));
    var hue = (index * 37 + String(id || "").length * 19) % 360;
    var svg = '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180" viewBox="0 0 320 180">' +
        '<rect width="320" height="180" fill="hsl('+hue+',48%,32%)"/>' +
        '<rect x="12" y="12" width="296" height="156" rx="16" fill="rgba(0,0,0,.22)" stroke="rgba(255,255,255,.45)"/>' +
        '<text x="24" y="82" fill="white" font-family="system-ui,sans-serif" font-size="20" font-weight="700">Preview '+(index + 1)+'</text>' +
        '<text x="24" y="122" fill="white" font-family="system-ui,sans-serif" font-size="18">'+fmt(t0)+'</text></svg>';
    return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
}

function tpBase(id) {
    return API.videos.trickplayUrl(id);
}

function tpFrameUrl(id, index) {
    if (TP.id !== String(id) || !TP.meta || !TP.meta.available) return null;
    index = Math.max(0, Math.floor(index));
    if (TP.meta.demo) return tpDemoFrame(id, index, TP.meta);
    return tpBase(id) + "/" + index;
}

function tpPayload(id) {
    var meta = TP.id === String(id) && TP.meta ? TP.meta : null, base = tpBase(id);
    var p = {available:meta ? !!meta.available : null,
        intervalSeconds:meta && meta.intervalSeconds || null, count:meta && meta.count || null,
        width:meta && meta.width || null, height:meta && meta.height || null,
        manifestUrl:base, frameUrl:base + "/{index}"};
    if (meta && meta.demo) { p.manifestUrl = ""; p.frameUrl = tpFrameUrl(id, 0) || ""; }
    if (typeof natVideoOn === "function" && natVideoOn() && typeof natAbs === "function") {
        if (!meta || !meta.demo) {
            var absoluteBase = natAbs(base);
            p.manifestUrl = absoluteBase;
            p.frameUrl = absoluteBase + "/{index}";
        }
    }
    return p;
}

function tpReset(id) {
    TP = {id:id == null ? null : String(id), meta:null, images:{}, loading:{}, queue:[], queued:{},
        warm:0, seq:0, exactIndex:null, exactToken:0, hover:false, dragging:false, keying:false,
        pointer:null, keyState:null, anchor:null, manifest:null, manifestWarm:0, prefetchPlan:null,
        prefetchSeen:{}, prefetchLimit:8};
}

function tpDuration() {
    var d = Number(vid && vid.duration);
    if (!(d > 0) || !isFinite(d)) d = Number(V && V.D);
    if (!(d > 0) || !isFinite(d)) {
        var x = TP.id && LVD[TP.id]; d = x && Number(x.durationSec);
    }
    return d > 0 && isFinite(d) ? d : 0;
}

function tpValidMeta(r) {
    if (!r || r.available !== true) return {available:false};
    var interval = Number(r.intervalSeconds), count = Number(r.count), width = Number(r.width), height = Number(r.height);
    if (!(interval > 0) || !(count > 0) || !(width > 0) || !(height > 0)) return {available:false};
    return {available:true, intervalSeconds:interval, count:Math.floor(count), width:Math.floor(width), height:Math.floor(height)};
}

function tpLoadManifest(id) {
    id = String(id);
    if (TP.id !== id) return Promise.resolve({available:false});
    if (TP.manifest) return TP.manifest;
    var state = TP;
    state.manifest = (API.live ? API.videos.trickplay(id) : Promise.resolve(tpDemoMeta(id))).then(function (r) {
        if (TP !== state || state.id !== id) return {available:false};
        state.meta = API.live ? tpValidMeta(r) : (r && r.available ? r : {available:false});
        if (!state.meta.available) state.meta = {available:false};
        tpPaintChapters();
        return state.meta;
    }, function () {
        if (TP !== state || state.id !== id) return {available:false};
        state.meta = {available:false};
        tpPaintChapters();
        return state.meta;
    });
    return state.manifest;
}

function tpIndex(t) {
    var m = TP.meta, i = m && m.intervalSeconds > 0 ? Math.round(Math.max(0, Number(t) || 0) / m.intervalSeconds) : 0;
    return m && m.count ? Math.max(0, Math.min(m.count - 1, i)) : 0;
}

function tpImageLoad(index, priority) {
    var state = TP, id = TP.id, m = TP.meta, u = tpFrameUrl(id, index);
    if (!m || !m.available || !u) return Promise.resolve(null);
    if (TP.images[index]) return Promise.resolve(TP.images[index]);
    if (TP.loading[index]) {
        if (priority !== "high" || TP.loading[index].exact) return TP.loading[index];
        TP.loading[index].cancelled = true;
        try { TP.loading[index].image.src = ""; } catch (_) {}
        delete TP.loading[index];
    }
    var image = new Image(); image.decoding = "async";
    try { image.fetchPriority = priority === "high" ? "high" : "low"; } catch (_) {}
    var request;
    request = new Promise(function (resolve) {
        var done = function (value) {
            if (state.loading[index] === request) delete state.loading[index];
            if (value && !request.cancelled) state.images[index] = u;
            resolve(value && !request.cancelled ? u : null);
        };
        image.onload = function () { if (image.decode) image.decode().then(function () { done(true); }, function () { done(true); }); else done(true); };
        image.onerror = function () { done(false); };
        image.src = u;
    });
    request.image = image; request.exact = priority === "high"; request.cancelled = false;
    state.loading[index] = request;
    return request;
}

function tpNearestCached(index) {
    var m = TP.meta, best = null, distance = Infinity;
    if (!m || !m.available) return null;
    Object.keys(TP.images).forEach(function (key) {
        var n = +key, d = Math.abs(n - index);
        if (d < distance) { distance = d; best = TP.images[key]; }
    });
    return best;
}

function tpChapterSource(seconds) {
    var id = TP.id, d = id && LVD[id], chapters = d && d.chapters || [], best = null, delta = Infinity;
    chapters.forEach(function (ch) {
        var t0 = Number(ch.startSec) || 0, d0 = Math.abs(t0 - seconds);
        if (d0 < delta) { delta = d0; best = ch; }
    });
    if (!best || !best.image) return null;
    var limit = TP.meta && TP.meta.intervalSeconds ? Math.max(2, TP.meta.intervalSeconds * 1.5) : 4;
    return delta <= limit ? lvurl(best.image, 240) : null;
}

function tpPreviewImage(seconds, seq) {
    var state = TP, id = TP.id, m = TP.meta, index = tpIndex(seconds), near = tpNearestCached(index), chapter = tpChapterSource(seconds);
    if (chapter) tpRenderPreview(chapter, seconds, seq, "chapter");
    else if (near) tpRenderPreview(near, seconds, seq, "cached");
    else tpRenderPreview(null, seconds, seq, "none");
    if (!m || !m.available) return;
    if (state.exactIndex != null && state.exactIndex !== index && state.loading[state.exactIndex] && state.loading[state.exactIndex].exact) {
        state.loading[state.exactIndex].cancelled = true;
        try { state.loading[state.exactIndex].image.src = ""; } catch (_) {}
        delete state.loading[state.exactIndex];
    }
    state.exactIndex = index; state.exactToken++;
    var token = state.exactToken;
    tpImageLoad(index, "high").then(function (u) {
        if (u && state.prefetchPlan && state.prefetchPlan.indexOf(index) >= 0) state.prefetchSeen[index] = 1;
        if (TP === state && TP.id === id && TP.seq === seq && state.exactToken === token && u) tpRenderPreview(u, seconds, seq, "frame");
    });
}

function tpRenderPreview(url, seconds, seq, source) {
    var box = $("vprev"), image = $("vprev-img"), time = $("vprev-time");
    if (!box || !time || seq != null && seq !== TP.seq) return;
    time.textContent = fmt(seconds);
    if (image) {
        if (url) {
            var absolute = url;
            try { absolute = new URL(url, location.href).href; } catch (_) {}
            if (image.src !== absolute) image.src = url;
            image.dataset.tpSource = source || "frame";
            image.dataset.tpTime = String(seconds);
            image.hidden = false; box.classList.remove("no-image");
        }
        else { image.removeAttribute("src"); image.hidden = true; box.classList.add("no-image"); }
        image.onerror = function () {
            if (seq != null && (TP.seq !== seq || !TP.anchor)) return;
            var t0 = Number(image.dataset.tpTime) || 0;
            if (image.dataset.tpSource === "chapter" && TP.meta && TP.meta.available) {
                tpImageLoad(tpIndex(t0), "high").then(function (u) {
                    if (u && TP.seq === seq) tpRenderPreview(u, t0, seq, "frame");
                    else if (!u && TP.seq === seq) { image.removeAttribute("src"); image.hidden = true; box.classList.add("no-image"); }
                });
            } else {
                image.removeAttribute("src"); image.hidden = true; box.classList.add("no-image");
            }
        };
    }
    if (TP.anchor && !box.hidden) tpPlacePreview(TP.anchor.seek, TP.anchor.x, TP.anchor.y);
    box.hidden = false;
}

function tpPaintPosition(seconds) {
    var d = tpDuration(), f = d > 0 ? Math.max(0, Math.min(1, seconds / d)) : 0;
    DQLayout.fill($("vseek"), f); DQLayout.fill($("mseek"), f);
    var vtime = $("vtime"), mt1 = $("mt1"), mt2 = $("mt2");
    if (vtime) vtime.textContent = fmt(seconds) + " / " + fmt(d);
    if (mt1) mt1.textContent = fmt(seconds);
    if (mt2) mt2.textContent = "−" + fmt(Math.max(0, d - seconds));
}

function tpPlacePreview(seek, clientX, clientY) {
    var box = $("vprev"), host = $("vhost");
    if (!box || !host || !seek) return;
    var sr = seek.getBoundingClientRect(), hr = host.getBoundingClientRect(), x = clientX - hr.left;
    TP.anchor = {seek:seek, x:clientX, y:clientY};
    box.hidden = false;
    var width = box.offsetWidth || 148, height = box.offsetHeight || 92;
    x = Math.max(width / 2 + 4, Math.min(hr.width - width / 2 - 4, x));
    var top = sr.top - hr.top - height - 8;
    if (top < 4) top = sr.bottom - hr.top + 8;
    box.style.left = Math.round(x) + "px";
    box.style.top = Math.round(top) + "px";
}

function tpHidePreview() {
    var box = $("vprev");
    if (box) { box.hidden = true; box.classList.remove("no-image"); }
    TP.seq++; TP.anchor = null; TP.hover = false; TP.dragging = false; TP.keying = false; TP.pointer = null; TP.keyState = null;
}

function tpValue(seek, clientX, clientY) {
    var r = seek.getBoundingClientRect(), f = $("watch").classList.contains("rot") ?
        (clientY - r.top) / Math.max(1, r.height) : (clientX - r.left) / Math.max(1, r.width);
    return Math.max(0, Math.min(1, f)) * (tpDuration() || 0);
}

function tpPreviewAt(seek, seconds, clientX, clientY) {
    if (!seek || !isFinite(seconds)) return;
    TP.seq++;
    var state = TP;
    var seq = TP.seq;
    tpPlacePreview(seek, clientX, clientY);
    if (state.dragging || state.keying) tpPaintPosition(seconds);
    tpRenderPreview(null, seconds, seq);
    tpPreviewImage(seconds, seq);
    if (!state.meta && state.id) tpLoadManifest(state.id).then(function () {
        if (TP !== state || TP.seq !== seq || (TP.id && !TP.dragging && !TP.hover && !TP.keying)) return;
        tpPreviewImage(seconds, seq);
    });
}

function tpCommit(seconds) {
    var d = tpDuration();
    if (!(d > 0) || !isFinite(seconds)) return;
    try { vid.currentTime = Math.max(0, Math.min(d, seconds)); } catch (_) {}
}

function tpCancel() { tpPaintPosition(Number(vid.currentTime) || 0); tpHidePreview(); }

function tpBindSeek(seek) {
    if (!seek) return;
    seek.tabIndex = 0;
    var isMouseHover = function (e) { return e.pointerType === "mouse" || e.pointerType === "pen"; };
    seek.addEventListener("pointerdown", function (e) {
        if (e.button != null && e.button !== 0) return;
        e.preventDefault(); e.stopPropagation();
        TP.pointer = {id:e.pointerId, seek:seek}; TP.dragging = true; TP.hover = false;
        try { seek.setPointerCapture(e.pointerId); } catch (_) {}
        var seconds = tpValue(seek, e.clientX, e.clientY); tpPreviewAt(seek, seconds, e.clientX, e.clientY);
    });
    seek.addEventListener("pointermove", function (e) {
        if (TP.dragging && TP.pointer && TP.pointer.id === e.pointerId) {
            e.preventDefault(); var seconds = tpValue(seek, e.clientX, e.clientY); tpPreviewAt(seek, seconds, e.clientX, e.clientY); return;
        }
        if (isMouseHover(e) && !TP.dragging) {
            TP.hover = true; var hoverSeconds = tpValue(seek, e.clientX, e.clientY); tpPreviewAt(seek, hoverSeconds, e.clientX, e.clientY);
        }
    });
    seek.addEventListener("pointerup", function (e) {
        if (!TP.pointer || TP.pointer.id !== e.pointerId) return;
        e.preventDefault(); e.stopPropagation();
        var seconds = tpValue(seek, e.clientX, e.clientY); tpCommit(seconds); tpPaintPosition(seconds); tpHidePreview(); warm();
        try { seek.releasePointerCapture(e.pointerId); } catch (_) {}
    });
    seek.addEventListener("pointercancel", function (e) {
        if (TP.pointer && TP.pointer.id === e.pointerId) { e.preventDefault(); e.stopPropagation(); tpCancel(); }
    });
    seek.addEventListener("pointerleave", function (e) { if (!TP.dragging && isMouseHover(e)) tpHidePreview(); });
    seek.addEventListener("keydown", function (e) {
        var key = e.key, d = tpDuration(), current = TP.keyState ? TP.keyState.value : (vid.currentTime || 0), next = current;
        if (key === "Escape") { e.preventDefault(); e.stopPropagation(); tpCancel(); return; }
        if (key === "ArrowLeft" || key === "ArrowRight") next = current + (key === "ArrowLeft" ? -5 : 5);
        else if (key === "Home") next = 0;
        else if (key === "End") next = d;
        else return;
        e.preventDefault(); e.stopPropagation(); next = Math.max(0, Math.min(d, next));
        if (!TP.keyState) TP.keyState = {value:current, seek:seek};
        TP.keyState.value = next; TP.keying = true; tpPreviewAt(seek, next, seek.getBoundingClientRect().left + seek.offsetWidth * (d ? next / d : 0), seek.getBoundingClientRect().top);
    });
    seek.addEventListener("keyup", function (e) {
        if (!TP.keyState || TP.keyState.seek !== seek) return;
        if (["ArrowLeft","ArrowRight","Home","End"].indexOf(e.key) < 0) return;
        e.preventDefault(); e.stopPropagation(); tpCommit(TP.keyState.value); tpPaintPosition(TP.keyState.value); tpHidePreview(); warm();
    });
    seek.addEventListener("blur", function () { if (TP.keyState && TP.keyState.seek === seek) tpCancel(); });
}

function tpChapterMarkup(ch, index) {
    var t0 = Number(ch.startSec) || 0, u = ch.image ? lvurl(ch.image, 240) : null;
    if (!u && TP.meta && TP.meta.available) u = tpFrameUrl(TP.id, tpIndex(t0));
    return u ? '<i class="lz tp-ch-art"><img alt="" decoding="async" src="'+mdesc(u)+'"></i>' : "";
}

function tpPaintChapters() {
    var holder = $("cht");
    if (!holder || !TP.id) return;
    var d = LVD[TP.id], chapters = d && d.chapters || [];
    [].forEach.call(holder.querySelectorAll(".ch"), function (button, index) {
        var seconds = Number(button.dataset.chs != null ? button.dataset.chs : button.dataset.ch) || 0;
        var ch = chapters[index] || {startSec:seconds};
        var source = ch.image ? lvurl(ch.image, 240) : (TP.meta && TP.meta.available ? tpFrameUrl(TP.id, tpIndex(seconds)) : null);
        var art = button.querySelector(".tp-ch-art,.lz") ||
            (button.firstElementChild && button.firstElementChild.tagName === "I" ? button.firstElementChild : null);
        if (!source) { if (art) art.remove(); button.classList.add("no-art"); return; }
        if (!art) {
            art = document.createElement("i"); art.className = "lz tp-ch-art"; button.insertBefore(art, button.firstChild);
        } else art.className = "lz tp-ch-art";
        var image = art.querySelector("img");
        if (!image) { image = document.createElement("img"); image.alt = ""; art.appendChild(image); }
        var absolute = source;
        try { absolute = new URL(source, location.href).href; } catch (_) {}
        image.loading = "lazy"; image.decoding = "async";
        image.dataset.tpChapter = ch.image ? "1" : "0"; image.dataset.tpFrame = String(tpIndex(seconds));
        if (image.src !== absolute) image.src = source;
        if (!image._tpError) {
            image._tpError = true;
            image.addEventListener("error", function () {
                if (image.dataset.tpChapter === "1" && TP.meta && TP.meta.available && image.dataset.tpFallback !== "1") {
                    image.dataset.tpFallback = "1";
                    var fallback = tpFrameUrl(TP.id, +image.dataset.tpFrame || 0);
                    if (fallback) {
                        var fallbackAbsolute = fallback;
                        try { fallbackAbsolute = new URL(fallback, location.href).href; } catch (_) {}
                        if (image.src !== fallbackAbsolute) image.src = fallback;
                        return;
                    }
                }
                if (image.parentNode) image.parentNode.removeChild(image);
                if (!art.querySelector("img")) { art.remove(); button.classList.add("no-art"); }
            });
        }
        button.classList.remove("no-art");
    });
    tpObserveChapters(holder);
}

function tpObserveChapters(holder) {
    if (!holder || holder._tpObserve || !TP.id) return;
    holder._tpObserve = true;
    var id = TP.id, ask = function () {
        if (TP.id === id && !TP.meta) tpLoadManifest(id);
    };
    if (typeof IntersectionObserver === "function") {
        var observer = new IntersectionObserver(function (entries) {
            if (entries.some(function (entry) { return entry.isIntersecting; })) {
                observer.disconnect(); ask();
            }
        }, {root:null, threshold:.05});
        observer.observe(holder);
    } else {
        holder.addEventListener("pointerenter", ask, {once:true});
        holder.addEventListener("focusin", ask, {once:true});
    }
}

function tpPrefetchAllowed() {
    var c = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    return !(c && (c.saveData || /^(slow-2g|2g|3g)$/.test(c.effectiveType || "")));
}

function tpPrefetchPump() {
    if (!TP.warm || !TP.meta || !TP.meta.available) return;
    if (document.hidden || !tpPrefetchAllowed() || TP.dragging || vid.seeking || vid.readyState < 3) { TP.warm = 0; return; }
    var n = TP.queue.shift();
    if (n == null) { TP.warm = 0; return; }
    if (TP.prefetchSeen[n] || TP.images[n]) { setTimeout(tpPrefetchPump, 0); return; }
    var state = TP;
    tpImageLoad(n, "low").then(function () {
        if (TP !== state) return;
        state.prefetchSeen[n] = 1;
        setTimeout(function () { if (TP === state) tpPrefetchPump(); }, 180);
    });
}

function tpSchedulePrefetch() {
    if (!TP.meta || !TP.meta.available || !tpPrefetchAllowed() || TP.warm) return;
    if (!TP.prefetchPlan) {
        var center = tpIndex(vid.currentTime || 0), list = [center,center + 1,center - 1,center + 2,center - 2,center + 3,center - 3,center + 4];
        TP.prefetchPlan = list.filter(function (index, pos) {
            return index >= 0 && index < TP.meta.count && list.indexOf(index) === pos;
        });
    }
    TP.queue = TP.prefetchPlan.filter(function (index) {
        return !TP.prefetchSeen[index] && !TP.images[index] && !TP.loading[index];
    });
    if (!TP.queue.length) return;
    TP.warm = 1;
    var state = TP;
    var start = function () {
        var run = function () { if (TP === state) tpPrefetchPump(); };
        if (window.requestIdleCallback) requestIdleCallback(run, {timeout:1000}); else setTimeout(run, 250);
    };
    start();
}

function tpWarm() {
    if (!TP.id || !tpPrefetchAllowed()) return;
    if (TP.manifestWarm) return;
    TP.manifestWarm = 1;
    var state = TP, id = TP.id, native = typeof NWPL !== "undefined" && NWPL.st && NWPL.st.on;
    var idle = function () {
        if (TP !== state || TP.id !== id) return;
        if (!native && vid.paused) { state.manifestWarm = 0; return; }
        tpLoadManifest(id).then(function () { if (TP === state && TP.id === id) tpSchedulePrefetch(); });
    };
    if (window.requestIdleCallback) requestIdleCallback(idle, {timeout:1200});
    else setTimeout(idle, 350);
}

function tpInstall() {
    tpBindSeek($("vseek")); tpBindSeek($("mseek"));
    var oldVload = vload;
    vload = function (id) { tpReset(id); return oldVload.apply(this, arguments); };
    var oldLvload = lvload;
    lvload = function (id) { tpReset(id); return oldLvload.apply(this, arguments); };
    var oldWstop = wstop;
    wstop = function () { tpReset(null); return oldWstop.apply(this, arguments); };
    var oldWdraw = wdraw;
    wdraw = function () { var r = oldWdraw.apply(this, arguments); tpPaintChapters(); return r; };
    var oldLwdraw = lwdraw;
    lwdraw = function () { var r = oldLwdraw.apply(this, arguments); tpPaintChapters(); return r; };
    if (typeof NWPL !== "undefined" && NWPL.open) {
        var oldOpen = NWPL.open;
        NWPL.open = function (el, payload, opt) {
            payload = Object.assign({}, payload || {}, {trickplay:tpPayload(payload && payload.id)});
            return oldOpen.call(this, el, payload, opt);
        };
    }
    if (typeof NWPL !== "undefined" && NWPL.replace) {
        var oldReplace = NWPL.replace;
        NWPL.replace = function (payload) {
            payload = Object.assign({}, payload || {}, {trickplay:tpPayload(payload && payload.id)});
            return oldReplace.call(this, payload);
        };
    }
    vid.addEventListener("play", tpWarm);
    vid.addEventListener("waiting", function () { TP.warm = 0; });
    vid.addEventListener("playing", function () { if (TP.id && TP.meta) tpSchedulePrefetch(); });
    if (typeof NWPL !== "undefined") NWPL.on("state", function (p) { if (p && p.state === "playing") tpWarm(); });
    document.addEventListener("click", function (e) {
        var chapter = e.target.closest && e.target.closest("#cht .ch");
        if (chapter && TP.id && !TP.meta) tpLoadManifest(TP.id);
    }, true);
    document.addEventListener("visibilitychange", function () { if (!document.hidden && TP.id && vid && !vid.paused) tpSchedulePrefetch(); });
    tpPaintChapters();
}

tpInstall();
