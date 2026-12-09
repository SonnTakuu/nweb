/* ---- T-119 播放小组（方案 C-205 第 2 版、原型 t119-group-v1，产品决定 通过）----
   剧详情（.spplay 下面）和播放页（#wdet .wh 下面）一行「播放小组」：没建组时是一枚文字胶囊，建好后是小组头像排 + 小组看到哪。
   选人面板（#gpick）：每位家人一行写他现在看到哪；加不了的排在「现在加不了」并写原因；点「完成」才生效（加人不用对方同意，对方收到通知）。
   点头像：看他最后看到哪，「移出小组」；点自己：「退出小组」。首页「继续观看」的小组卡小字前加双人图标。
   后端：/api/videos/item/:id/group*（routes/videos.mjs），开关关着时 404 → 入口整个不出现。 */
/* Digitaq Kit · ui.member-avatar-row（draft，T-119 先做进库，T-155 引用同一份）：头像 + 名字一格，放不下收成「+N」，末尾加号圆钮 */
window.DQMemberRow=function(host,options){
 var members=options.members,open=options.open,remove=options.remove,moreLabel=options.moreLabel,addLabel=options.addLabel,emptyText=options.emptyText,plus=options.plus;
 if(host._dqObserver)host._dqObserver.disconnect();
 function paint(){var cap=Math.max(2,Math.floor((host.clientWidth+4)/56)),visible=members.length+1<=cap?members:members.slice(0,cap-2);host.replaceChildren();
  function item(label,html,cls,click){var it=document.createElement("span"),button=document.createElement("button"),caption=document.createElement("small");it.className="dq-mritem";button.type="button";button.className="press "+cls;button.setAttribute("aria-label",label);button.innerHTML=html;button.onclick=function(){click(button)};caption.textContent=label;it.append(button,caption);host.append(it);return button}
  visible.forEach(function(u){var b=item(u.displayName,u.html,"dq-mrface",function(anchor){remove(u.id,anchor)});b.setAttribute("aria-haspopup","menu")});
  var n=members.length-visible.length;if(n)item(moreLabel(n),"+"+n,"cap dq-mrmore",open);item(addLabel,plus,"round dq-mradd",open);
  if(!members.length&&emptyText){var note=document.createElement("span");note.className="dq-mrempty";note.textContent=emptyText;host.append(note)}}
 host.classList.add("dq-member-row");paint();var width=host.clientWidth;
 if(window.ResizeObserver){host._dqObserver=new ResizeObserver(function(){if(width!==host.clientWidth){width=host.clientWidth;paint()}});host._dqObserver.observe(host)}
};
var G119={c:{},iv:0,draft:null,cands:null,active:null};
function g119url(id,sfx){return"/api/videos/item/"+encodeURIComponent(id)+"/group"+(sfx||"")}
function g119me(){var m=meU();return m?+m.id:null}
/* 这个页面属于哪部剧 / 电影 */
function g119key(where){if(!API.live||!meU())return null;
 if(where==="series"){var d=LVS[S.ser];return d&&d.series?{id:S.ser,kind:"series",name:d.series.title}:null}
 var x=LVD[V.cur];if(!x)return null;if(x.kind==="episode"&&x.seriesId)return{id:x.seriesId,kind:"series",name:x.seriesName||""};if(x.kind==="movie")return{id:V.cur,kind:"movie",name:x.title};return null}
function g119ago(at){var s=Math.max(0,(Date.now()-at)/1000);if(s<60)return t("g119.justNow");if(s<3600)return frel(-Math.floor(s/60),"minute");if(s<86400)return frel(-Math.floor(s/3600),"hour");return frel(-Math.floor(s/86400),"day")}
function g119stamp(r,kind){if(!r)return t("g119.never");var ep=kind==="series"&&r.season!=null?t("video.seasonEp",{s:r.season,e:r.episode})+" ":"";return ep+(r.done?t("g119.done"):r.positionSec>1?fmt(r.positionSec):t("g119.start"))}
function g119line(g,kind){var tg=g.target,me=g119me(),s=!tg?t("g119.notYet"):tg.done?t("g119.allDone"):t("g119.from",{s:g119stamp({season:tg.season,episode:tg.episode,positionSec:tg.positionSec},kind)});
 if(g.last&&g.last.by)s+=" · "+t("g119.by",{who:g.last.by.displayName||"",when:g119ago(g.last.at)});return s}
function g119face(u){return w1pAvatar({id:u.id,displayName:u.displayName,avatarUrl:u.avatarUrl})+(u.syncFailed?'<sup class="g119x" aria-label="'+mdesc(t("g119.unsyncedAria"))+'"></sup>':"")}
function g119load(k,force){var c=G119.c[k.id];if(c&&!force&&Date.now()-c.at<15000)return Promise.resolve(c);
 return areq("GET",g119url(k.id),undefined,{quiet:true}).then(function(r){var o={at:Date.now(),off:false,group:r.group,kind:r.kind||k.kind,name:k.name};G119.c[k.id]=o;return o},
  function(e){if(e&&(e.status===404||e.code==="play_groups_off")){var o={at:Date.now(),off:true};G119.c[k.id]=o;return o}throw e})}
/* 画在两个位置：播放页标题块下面、剧详情「继续播放」下面 */
function g119mount(where){var ref=where==="series"?document.querySelector("#ov .sp .spplay")||document.querySelector("#ov .sp .meta"):document.querySelector("#wdet .wh");if(!ref)return;
 var k=g119key(where);var old=ref.parentNode.querySelector(":scope>.group119");if(!k){if(old)old.remove();return}
 var c=G119.c[k.id];if(c)g119paint(ref,k,c,where);
 g119load(k).then(function(c2){if(ref.isConnected)g119paint(ref,k,c2,where)},noop);g119arm()}
function g119paint(ref,k,c,where){var host=ref.parentNode.querySelector(":scope>.group119");if(c.off){if(host)host.remove();return}
 if(!host){host=document.createElement("section");host.className="group119";ref.after(host)}host.dataset.title=k.id;host.dataset.where=where;
 var g=c.group;if(!g){if(host.dataset.solo==="1")return;host.dataset.solo="1";host.classList.add("g119-solo");host.innerHTML='<button class="glass cap txt press" type="button">'+IC.users+"<span>"+t("g119.cap")+"</span></button>";host.firstChild.onclick=function(){g119pick(k)};return}
 host.dataset.solo="";host.classList.remove("g119-solo");
 if(!host.querySelector(".dq-member-row"))host.innerHTML='<div></div><p></p>';
 var me=g119me();
 DQMemberRow(host.firstChild,{members:g.members.map(function(u){return{id:u.id,displayName:u.displayName,html:g119face(u)}}),open:function(){g119pick(k)},remove:function(id,b){g119person(k,id,b)},addLabel:t("g119.add"),moreLabel:function(n){return t("g119.more",{n:n})},plus:IC.plus});
 host.querySelector("p").textContent=g119line(g,c.kind);
 /* 剧详情：「继续播放」指向小组进度（看完一集就是下一集，跨季也接上） */
 /* 按钮和季切换由 lseries 按 LVS 里的 group.target 画（和开播位置同一来源）；这里拿到更新的小组进度时写回 LVS：指向换了一集（可能换季）就重画，只是时间变了就改字 */
 if(where==="series"&&g.target&&!g.target.done){var L=LVS[k.id],moved=L&&(!L.group||!L.group.target||L.group.target.done||L.group.target.itemId!==g.target.itemId);if(L)L.group=g;
  if(moved&&S.ser===k.id){lseries(k.id,true);return}
  var b=document.querySelector("#ov .sp .spplay");if(b){b.dataset.it=g.target.itemId;var sp=b.querySelector("span");if(sp)sp.textContent=t("g119.continue",{s:g119stamp({season:g.target.season,episode:g.target.episode,positionSec:g.target.positionSec},c.kind)})}}
 /* 已经载过的条目详情（LVD）可能还是自己的进度：开播位置改成小组进度（看完一集指向下一集开头 = 0） */
 if(g.target&&!g.target.done){var D=LVD[g.target.itemId];if(D){D.positionSec=g.target.positionSec;D.played=false}}
 void me}
/* 开着这一页时，别人看了：一句提示，那一行跟着变；正在播的不动 */
function g119arm(){if(G119.iv)return;G119.iv=setInterval(function(){var hs=document.querySelectorAll(".group119:not(.g119-solo)");if(!hs.length){clearInterval(G119.iv);G119.iv=0;return}
 if(document.hidden)return;var seen={};[].forEach.call(hs,function(h){var id=h.dataset.title;if(seen[id])return;seen[id]=1;var c=G119.c[id];if(!c||!c.group)return;var before=c.group.last;
  g119load({id:id,kind:c.kind,name:c.name},true).then(function(n){var a=n.group&&n.group.last;if(a&&(!before||a.at!==before.at)&&a.by&&+a.by.id!==g119me())toast(t("g119.updated",{who:a.by.displayName||"",s:g119stamp(a,n.kind)}));g119refresh()},noop)})},30000)}
function g119refresh(){if(document.querySelector("#ov .sp"))g119mount("series");if(document.querySelector("#wdet .wh"))g119mount("play")}
/* ---- 选人面板 ---- */
function g119pick(k){G119.active=k;var c=G119.c[k.id]||{};var cur=c.group?c.group.members.map(function(u){return+u.id}):[g119me()];G119.draft={};cur.forEach(function(id){G119.draft[id]=1});G119.cur=cur;G119.cands=null;G119.cleared=false;
 areq("GET",g119url(k.id,"/candidates"),undefined,{quiet:true}).then(function(r){if(G119.active!==k)return;G119.cands=r;g119pickDraw()},function(e){toast(errText(e))})}
function g119pickDraw(){var k=G119.active,r=G119.cands;if(!k||!r)return;var me=g119me(),kind=(G119.c[k.id]||{}).kind||k.kind;
 var row=function(u,reason){var on=!!G119.draft[u.id];return'<button class="li" type="button"'+(reason?" disabled":"")+' data-gpick="'+u.id+'" role="checkbox" aria-checked="'+on+'">'+g119face(u)+'<span class="sxt"><b>'+imesc(u.displayName)+"</b><small>"+imesc(reason||g119stamp(u.last,kind))+"</small></span><span class=\"g119ck\" aria-hidden=\"true\">"+(reason?"":on?"\u2713":"\u25CB")+"</span></button>"};
 var ok=r.items.filter(function(u){return!u.reason}),no=r.items.filter(function(u){return u.reason});
 var why=function(u){return u.reason==="no_access"?t("g119.r.no_access."+kind):t("g119.r."+u.reason)};
 var picked=Object.keys(G119.draft).length,best=null;r.items.concat([{id:me,last:((G119.c[k.id]||{}).group||{}).last}]).forEach(function(u){if(G119.draft[u.id]&&u.last&&(!best||u.last.at>best.at))best=u.last});
 /* 已有小组：底部提示和剧详情同一来源（小组 target）；还没建组：取选中的人里最近那条，看完的写「某集之后」 */
 var tg=((G119.c[k.id]||{}).group||{}).target;
 var foot=picked<2?t("g119.choose"):tg&&!tg.done?t("g119.after",{s:g119stamp({season:tg.season,episode:tg.episode,positionSec:tg.positionSec},kind)}):best?(best.done&&kind==="series"&&best.season!=null?t("g119.afterDone",{s:t("video.seasonEp",{s:best.season,e:best.episode})}):t(best.done?"g119.afterDone":"g119.after",{s:g119stamp(Object.assign({},best,{done:false}),kind)})):t("g119.choose");
 var el=layer("gpick",'<section class="glass sheet" role="dialog" aria-label="'+mdesc(t("g119.pickAria"))+'"><header><button type="button" data-gcancel>'+t("common.cancel")+"</button><b>"+t("g119.pick")+'</b><button type="button" data-gdone>'+t("common.done")+'</button></header><div class="gscroll"><div class="gn">'+imesc(t("g119.note",{t:k.name||""}))+'</div><div class="grp">'+ok.map(function(u){return row(u)}).join("")+"</div>"+(no.length?'<div class="gt">'+t("g119.cannot")+'</div><div class="grp">'+no.map(function(u){return row(u,why(u))}).join("")+"</div>":"")+'<div class="gn">'+imesc(foot)+"</div></div></section>");
 el.querySelector("[data-gcancel]").onclick=g119dismiss;el.querySelector("[data-gdone]").onclick=g119done;
 [].forEach.call(el.querySelectorAll("[data-gpick]:enabled"),function(b){b.onclick=function(){var id=+b.dataset.gpick;if(G119.draft[id])delete G119.draft[id];else G119.draft[id]=1;var sc=el.querySelector(".gscroll").scrollTop;g119pickDraw();var n=$("gpick");if(n)n.querySelector(".gscroll").scrollTop=sc}});
 el.addEventListener("click",function(e){if(e.target===el)g119dismiss()});ncKick();if(!G119.cleared){G119.cleared=true;requestAnimationFrame(function(){g119clear(el)})}}
/* 面板打开时，剧详情的「继续播放」不能被面板顶边切一截：要么完整露出（留 12 点缝），要么整个压在面板下（顶边往下留 32 点，避开圆角）；
   骑在顶边上时把页面往回滚一点，让按钮整个落到面板下面（按钮原位都在面板顶边之下，往回滚总能盖住） */
function g119clear(el){var s=el.querySelector(".sheet"),b=document.querySelector("#ov .sp .spplay");if(!s||!b||!el.isConnected)return;
 var top=el.getBoundingClientRect().top+(s.offsetParent===el?s.offsetTop:el.clientHeight-s.offsetHeight),r=b.getBoundingClientRect();if(r.bottom<=top-12||r.top>=top+32)return;
 var sc=b.parentNode;while(sc&&sc!==document.body&&!(sc.scrollHeight>sc.clientHeight+1&&/(auto|scroll)/.test(getComputedStyle(sc).overflowY)))sc=sc.parentNode;if(!sc||sc===document.body)sc=document.scrollingElement;
 sc.scrollBy({top:-(top+32-r.top),behavior:"smooth"})}
function g119dismiss(){unlayer("gpick");G119.active=null;ncKick()}
function g119done(){var k=G119.active;if(!k)return;var me=g119me(),add=Object.keys(G119.draft).map(Number).filter(function(id){return id!==me&&G119.cur.indexOf(id)<0}),rm=G119.cur.filter(function(id){return id!==me&&!G119.draft[id]});
 g119dismiss();var p=Promise.resolve();if(add.length)p=p.then(function(){return areq("POST",g119url(k.id),{add:add})});
 rm.forEach(function(id){p=p.then(function(){return areq("DELETE",g119url(k.id,"/members/"+id))})});
 p.then(function(){delete G119.c[k.id];return g119load(k,true)}).then(function(){g119refresh()},function(e){toast(errText(e));delete G119.c[k.id];g119refresh()})}
/* ---- 点头像：最后看到哪 + 移出 / 退出 ---- */
function g119person(k,id,b){var c=G119.c[k.id];if(!c||!c.group)return;var u=c.group.members.filter(function(x){return+x.id===+id})[0];if(!u)return;var mine=+id===g119me();
 chmenu('<div class="gn">'+imesc(u.displayName)+" · "+imesc(u.last?g119stamp(u.last,c.kind):t("g119.noRecord"))+(u.syncFailed?" · "+imesc(t("g119.unsynced")):"")+"</div>"+mrow('data-gremove="'+u.id+'"',IC.x,t(mine?"g119.leave":"g119.remove")),b.closest(".dq-mritem")||b,{k:"t119",gap:4});
 /* 小窗对准被点的头像（圆本身，不是连名字的那一格）：放得下就以圆心为中线；靠左放不下时左边和圆的左边齐，靠右时右边和圆的右边齐；
    竖向贴在名字下面 4 点，正好整行盖住下面那行小字，不切半截字 */
 var M=$("chm");if(M&&!M.hidden){var r=b.getBoundingClientRect(),W=M.offsetWidth,vw=innerWidth,cx=(r.left+r.right)/2,x=cx-W/2,o="50%";if(x<12){x=r.left;o="0"}else if(x+W>vw-12){x=r.right-W;o="100%"}
  M.style.left=Math.max(12,Math.min(vw-W-12,x))+"px";M.style.transformOrigin=o+" "+(M.style.transformOrigin.split(" ")[1]||"0")}
 var x=document.querySelector("[data-gremove]");if(x)x.onclick=function(){chmenu();areq("DELETE",g119url(k.id,"/members/"+u.id)).then(function(){toast(mine?t("g119.left"):t("g119.removed",{who:u.displayName}));delete G119.c[k.id];return g119load(k,true)}).then(function(){g119refresh()},function(e){toast(errText(e))})}}
/* ---- 接到现有页面 ---- */
(function(){
 var lw=lwdraw;lwdraw=function(){var r=lw.apply(this,arguments);try{g119mount("play")}catch(_){}return r};
 var ls=lseries;lseries=function(){var r=ls.apply(this,arguments);try{g119mount("series")}catch(_){}return r};
 /* 首页「继续观看」：小组卡小字前加双人图标，写小组看到哪 */
 lvresume=function(ex){return meU()&&ex.resume&&ex.resume.length?lvrow(vhall(t("video.continue")),ex.resume.map(function(x){var g=x.group;if(!g&&LMI[x.id])delete LMI[x.id].group;x=lmput(x);
   /* 小组卡：点下去从卡上写的小组进度开播——已经载过的条目详情（LVD）可能还是自己的进度，换成卡上这份（后端条目详情也按小组给） */
   if(g&&LVD[x.id]){LVD[x.id].positionSec=x.positionSec;LVD[x.id].played=false}
   if(g){var s=(x.kind==="episode"&&x.season!=null?t("video.seasonEp",{s:x.season,e:x.episode})+" ":"")+(x.positionSec>1?fmt(x.positionSec):t("g119.start"));
    return lvcw(x,"\u0001").replace("<small>\u0001</small>",'<small class="g119cw" aria-label="'+mdesc(t("g119.cwAria")+" · "+s)+'">'+IC.users+"<span>"+imesc(s)+"</span></small>")}
   return lvcw(x,(x.kind==="episode"&&x.season!=null?t("video.seasonEp",{s:x.season,e:x.episode})+" · ":"")+t("video.watchedTo",{t:fmt(x.positionSec)}))}).join("")):""};
 /* 收件箱：被加进 / 移出小组 */
 var ib=ibsys,ibg=ibsysgo;
 ibsys=function(n){var s=n.system||{};if(/^playgroup_/.test(s.kind||"")){var p=String(s.title||"").split("\u001f");return t(s.kind==="playgroup_added"?"g119.inAdded":"g119.inRemoved",{who:imesc(p[0]||""),t:imesc(p[1]||"")})}return ib(n)};
 ibsysgo=function(n){var s=n.system||{};if(/^playgroup_/.test(s.kind||"")){var m=/^(series|movie):(.+)$/.exec(s.ref||"");shut();if(m){if(m[1]==="series")series(m[2]);else watch(m[2])}return}return ibg(n)};
 /* Duo 外屏：面板的「取消」「完成」交给右列原生圆钮（最上关闭、下面完成），网页里的两颗隐藏 */
 var sc=ncScan;ncScan=function(){var d=sc.apply(this,arguments),p=$("gpick");
  if(p&&(NC.layout&&NC.layout.placement==="verticalBar"||document.documentElement.classList.contains("rail"))){d.nav={id:"close",role:"close",label:t("common.cancel")};
   d.items=[{id:"done",icon:"checkmark",label:t("common.done"),group:"primary",priority:100,style:"prominent"}];d.tabs=null;NC.els={close:[p.querySelector("[data-gcancel]")],done:[p.querySelector("[data-gdone]")]}}return d};
})();
