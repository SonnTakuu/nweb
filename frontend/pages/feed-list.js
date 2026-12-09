/* T-411 NWEB 动态列表组（t_a372035a）：动态二级八个视图、动态搜索、通知收件箱、动态筛选。
   构建时由 pages_inline.py 按 nweb.tpl.html 里的 PAGE 占位原样换回；段落先原样搬出，不改行为。 */
/*@@seg:core*/
function pkid(){return NAV[2].kids[S.k[2]]||NAV[2].kids[0]}
function pkey(){var u=meU(),tab=pkid()[5];return tab+"|"+(u?u.id:"-")+"|"+JSON.stringify(pfq(tab))}
function pnorm(p){p.attachments=p.attachments||[];p.tags=p.tags||[];p.author=p.author||{};p.can=p.can||{};p.fav=!!p.fav;p.reactions=p.reactions||[];return p}
function pfind(id){var entry=journalPage&&journalScope()&&(journalPage.rows.find(row=>row.post?.id===id)||journalPage.memories.find(row=>row.post.id===id));if(entry)return entry.post;for(var i=0;i<PS.items.length;i++)if(PS.items[i].id===id)return PS.items[i];return PD.cache[id]||null}
function pload(more){var key=pkey();if(!more&&PS.key===key)return;if(more&&(PS.key!==key||PS.busy||PS.done||PS.err))return;
 if(!more)PS={key:key,items:[],next:null,busy:false,err:null,done:false,gen:PS.gen+1};var g=PS.gen;PS.busy=true;PS.err=null;
 API.posts.list(pkid()[5],more?PS.next:null,pfq(pkid()[5])).then(function(r){if(g!==PS.gen)return;PS.busy=false;var seen={};PS.items.forEach(function(p){seen[p.id]=1});
   (r.items||[]).forEach(function(p){if(!seen[p.id])PS.items.push(pnorm(p))});PS.next=r.nextCursor||null;PS.done=!PS.next;prender()},
  function(e){if(g!==PS.gen)return;PS.busy=false;PS.err=e;prender()})}
/* ================= F1 宿主与瀑布流（T-411 迁底座；原 b35 的 FCL 那套自己量宽、量高、放列、记阅读位置的代码已删）=================
   main#view 在动态列表这几个视图里借成 ScrollView[data-bare]，并写 data-load-more：离底不到提前量，底座在它上面派发 dqnearend（页面不量 scrollHeight）；加载中写 data-busy，没有更多或出错写 data-done。
   动态列表是 Grid[data-flow=masonry]（B1.1）：卡片是直接子项并带 data-scroll-id，列数、最矮列、已排卡留原列、阅读位置都归容器；页面只给 data-flow-id／data-flow-key（列表身份：标签／筛选／搜索／用户一变才重排）。
   data-stagger：偶数列错开一点，样式在素材库 layout.css 24。 */
function fdKey(){return psrOn()?"s|"+psrkey():"p|"+pkey()+"|"+S.q.trim()}
function fdFeed(cls,html,id,key){return'<div class="feed '+cls+' list" data-c="Grid" data-flow="masonry" data-stagger data-flow-id="'+id+'" data-flow-key="'+mdesc(key)+'">'+html+"</div>"}
function fdList(){var tab=pkid()[5];return S.g===2&&!journalScope()&&tab!=="tags"&&tab!=="stats"}
function fdDraw(m){var on=fdList();
 if(on){m.setAttribute("data-c","ScrollView");m.setAttribute("data-bare","");m.setAttribute("data-load-more","");m._fdh=1}
 else if(m._fdh){["data-c","data-bare","data-load-more","data-busy","data-done"].forEach(function(k){m.removeAttribute(k)});m._fdh=0}
 if(!on)return;var q=psrOn()?PSR:PS;m.toggleAttribute("data-busy",!!q.busy);m.toggleAttribute("data-done",!!(q.err||(psrOn()?!q.next:q.done)));
 var f=m.querySelector(":scope>.feed");if(f)DQLayout.masonry(f)}
function prender(){if(S.g!==2)return;draw(true)}
function pfill(){if(journalScope()||S.g!==2)return;if(psrOn())psrload(true);else pload(true)}   /* 近底：接着取下一页（由 dqnearend 触发，见下面监听；不满一屏时底座在内容变了以后会再派发） */
document.addEventListener("dqnearend",function(e){if(e.target&&e.target.id==="view")pfill()});
function perrbox(inline){return'<div class="'+(inline?"pmore":"empty")+'">'+(inline?"":IC.cloud+"<b>"+t("err.loadFail")+"</b>")+"<span>"+errText(PS.err)+'</span><button class="glass cap txt press" data-pretry="1">'+t("common.retry")+"</button></div>"}
function pcontent(){if(journalScope())return journalContent();if(pkid()[5]==="tags")return tgcontent();if(pkid()[5]==="stats")return stcontent();if(psrOn())return psrcontent();pload(false);var q=S.q.trim().toLowerCase(),tab=pkid()[5],me=meU(),L=PS.items.filter(function(p){return!q||(p.content+" "+(p.author.displayName||"")).toLowerCase().indexOf(q)>=0});
 if(!PS.items.length){if(PS.err)return perrbox();if(PS.busy||PS.key!==pkey())return'<div class="empty pload">'+SPIN+"<span>"+t("common.loading")+"</span></div>";
  if(pfOn(tab)&&pfAny())return pchips()+'<div class="empty">'+IC.lfilter+"<b>"+t("posts.flt.none")+"</b><span>"+t("posts.flt.noneSub")+"</span></div>";
  var ek=tab==="fav"?K("common.noFav"):tab==="archived"?K("posts.empty.archived"):K("posts.empty.title"),es=tab==="fav"?K("posts.favEmpty"):tab==="archived"?K("posts.empty.archivedSub"):me?K("posts.empty.sub"):K("posts.empty.guest");
  return'<div class="empty">'+(tab==="fav"?IC.heart:tab==="archived"?IC.archive:IC.pill)+"<b>"+t(ek)+"</b><span>"+t(es)+"</span></div>"}
 if(!L.length)return pchips()+'<div class="empty">'+IC.find+"<b>"+t("common.noResults")+"</b><span>"+t("common.tryOther")+"</span></div>";
 return pchips()+fdFeed("",L.map(function(p){return pcard(p,false)}).join(""),"view",fdKey())+(PS.err?perrbox(1):PS.busy?'<div class="pmore">'+SPIN+"</div>":"")}
var PAVG=[1,2,3,4,5].map(function(n){return["var(--av"+n+"a)","var(--av"+n+"b)"]});
function pav(a){var u=a.avatarUrl||"";if(/^(https?:\/\/|\/|data:image\/)/.test(u))return'<i class="pav"><img src="'+mdesc(u)+'" alt="" loading="lazy"></i>';if(a.cls)return'<i class="'+a.cls+'"></i>';
 var nm=String(a.displayName||a.username||"?"),h=0;for(var i=0;i<nm.length;i++)h=(h*31+nm.charCodeAt(i))>>>0;var G=PAVG[h%PAVG.length];
 return'<i class="pav" style="background:linear-gradient(160deg,'+G[0]+","+G[1]+')">'+imesc(Array.from(nm)[0]||"?")+"</i>"}
function ptime(p,full){var ts=Date.parse(p.displayTime||p.createdAt),ed=Date.parse(p.updatedAt)-Date.parse(p.createdAt)>=1000;return(full?fdate(ts,{dateStyle:"medium",timeStyle:"short"}):fpast(ts))+(ed?" · "+t("posts.edited"):"")}
function fsize(b){b=+b||0;return b<1024?funit(b,"byte"):b<1048576?funit(b/1024,"kilobyte"):b<1073741824?funit(b/1048576,"megabyte"):funit(b/1073741824,"gigabyte")}
function pcard(p,full){var a=p.author,me=meU(),v=VISK.indexOf(p.visibility),id=mdesc(p.id),can=p.can,cc=p.comments;if(v<0)v=1;
 return'<article class="post'+(full?" full":"")+'" data-post="'+id+'" data-scroll-id="'+id+'"><header>'+pauth(a,1)+"<b>"+pauth(a,0)+"<small>"+ptime(p,full)+
   (p.pinned?'<span class="pflag">'+IC.pin+t("posts.pinned")+"</span>":"")+(p.archived?'<span class="pflag">'+IC.archive+t("posts.view.archived")+"</span>":"")+"</small></b>"+
   '<span class="pvis" role="img" aria-label="'+t(SXVIS[v])+'" title="'+t(SXVIS[v])+'">'+[IC.lock,IC.users,IC.globe][v]+'<span class="pvt">'+imesc(t(SXVIS[v]))+"</span></span>"+
   (me&&(can.edit||can.pin||can.archive||can.delete)?'<button class="pmenu" data-pmenu="'+id+'" aria-label="'+t("common.more")+'" aria-haspopup="menu">'+IC.more+"</button>":"")+"</header>"+
  (pembTxt(p)?'<div class="md">'+md(pembTxt(p),{tasks:!!(me&&can.edit&&!p.archived)})+"</div>":"")+patts(p)+ploc(p,full)+
  prx(p,p)+
  '<footer><button class="pfav" '+(me?'data-pfav="'+id+'"':'data-lgin="1"')+' aria-pressed="'+!!p.fav+'" aria-label="'+t("common.favorite")+'">'+IC.heart+"</button>"+
   (cc?'<button class="pcmb" data-pcm="'+id+'" aria-label="'+t("posts.cm.title")+'">'+IC.msg+"<span>"+(cc.count||cc.more?pcnt(p):"")+"</span></button>":"")+prxf(p,p)+"</footer></article>"}
function pput(np){journalUpdatePost(np);np=pnorm(np);var hit=false;PS.items=PS.items.map(function(p){if(p.id===np.id){hit=true;return np}return p});PD.cache[np.id]=np;draw(true);if($("pdv")&&PD.id===np.id)post(np.id,true);return hit}
function pdrop(id){journalRemovePost(id);PS.items=PS.items.filter(function(p){return p.id!==id});draw(true)}
function pretry(){var e=PS.err;PS.err=null;if(!PS.items.length)PS.key=null;draw(true);if(PS.items.length)pload(true);void e}
/*@@seg:state*/
var PF={tag:"",vis:[],has:[],from:"",to:"",sort:""},PFH=["link","task","code","todo","attachment"],TG={sort:"count",key:null,items:[],busy:false,err:null,trunc:false};
var IB={n:0,more:false,at:0,items:[],next:null,busy:false,err:null,done:false,gen:0};
/*@@seg:filter*/
function pfOn(tab){return !isJournalTab(tab)&&tab!=="fav"&&tab!=="tags"}
function psort(){return PF.sort||S.set.postsort||"desc"}
function pfAny(){return!!(PF.tag||PF.vis.length||PF.has.length||PF.from||PF.to||PF.sort&&PF.sort!==(S.set.postsort||"desc"))}
function pfq(tab){if(!pfOn(tab))return null;return{tag:PF.tag,vis:meU()?PF.vis:[],has:PF.has,from:PF.from?new Date(PF.from+"T00:00:00").toISOString():"",to:PF.to?new Date(new Date(PF.to+"T00:00:00").getTime()+864e5).toISOString():"",sort:psort()}}   /* 日期按本地时区算当天的起止，「到」那天整天都算 */
function pfsave(){try{sessionStorage.setItem("nweb-pf",JSON.stringify(PF))}catch(_){}}
function pfload(){try{var o=JSON.parse(sessionStorage.getItem("nweb-pf")||"null");if(o&&typeof o==="object"){PF={tag:String(o.tag||""),vis:(o.vis||[]).filter(function(v){return VISK.indexOf(v)>=0}),has:(o.has||[]).filter(function(h){return PFH.indexOf(h)>=0}),from:/^\d{4}-\d\d-\d\d$/.test(o.from)?o.from:"",to:/^\d{4}-\d\d-\d\d$/.test(o.to)?o.to:"",sort:o.sort==="asc"||o.sort==="desc"?o.sort:""}}}catch(_){}}
function pkidOf(tab){var K0=NAV[2].kids;for(var j=0;j<K0.length;j++)if(K0[j][5]===tab)return j;return-1}
function pfgo(){PS.key=null;pfsave();menu(false);draw();$("view").scrollTop=0}
/* 点标签：进入这个标签的筛选结果（最新列表＋标签条件），地址 #/posts/tag/<标签>（层级标签 a/b 写成两段） */
function ptag(tag){tag=String(tag||"").replace(/^#/,"");if(!tag)return;if($("pdv")||$("ibx"))shut();if(S.g!==2)S.g=2;var j=pkidOf("latest");if(j<0)j=0;S.k[2]=j;PF.tag=tag;if(R.classList.contains("finding")){S.q="";$("q").value="";find(false)}pfgo()}
function ptagfind(tag){ptag(tag)}
/* 列表顶上的已选条件 */
function pfJAny(){return!!(PF.vis.length||PF.from||PF.to)}   /* 家庭记录／我的手记只认「谁能看」和「时间范围」 */
function pchips(){var tab=pkid()[5],jn=isJournalTab(tab);if(!(pfOn(tab)||jn)||!(jn?pfJAny():pfAny()))return"";var c=[],x=function(k,lab,ic){c.push('<button class="pchip" data-pfx="'+k+'" aria-label="'+t("posts.flt.remove",{x:lab})+'">'+(ic||"")+"<span>"+lab+"</span>"+IC.x+"</button>")};
 if(PF.tag&&!jn)x("tag","#"+imesc(PF.tag),IC.tag);
 PF.vis.forEach(function(v){x("vis:"+v,t(SXVIS[VISK.indexOf(v)]),[IC.lock,IC.users,IC.globe][VISK.indexOf(v)])});
 if(!jn)PF.has.forEach(function(h){x("has:"+h,t("posts.flt.has."+h))});
 if(PF.from||PF.to)x("date",imesc(pfdate()),IC.cal);
 if(!jn&&PF.sort&&PF.sort!==(S.set.postsort||"desc"))x("sort",t("posts.sort."+PF.sort),IC.sort);
 return'<div class="pchips" data-icon role="toolbar" aria-label="'+t("posts.flt.active")+'">'+c.join("")+(c.length>1?'<button class="pchip clr" data-pfx="all">'+t("posts.flt.clearAll")+"</button>":"")+(jn?"":'<button class="pchip ed" data-pflt="1" aria-label="'+t("posts.flt.title")+'">'+IC.lfilter+"</button>")+"</div>"}
/* T-293 ③：标题菜单里页面列表之后是筛选——「谁能看」（全部／仅自己／家人可见／公开，图标同发动态）、「时间范围」、「更多筛选…」（标签、包含、排序、存为快捷筛选）。边栏固定（iPad 横屏、电脑）时页面列表不重列，只留这几组（.pgrow／.pghr 在 html.pin 下隐藏） */
function pfMenuRows(){var tab=pkid()[5],jn=isJournalTab(tab);if(!pfOn(tab)&&!jn)return"";var me=meU(),h='<hr class="pghr">';
 if(me){var cur=PF.vis.length===1?PF.vis[0]:PF.vis.length?"multi":"all",VI=[IC.lock,IC.users,IC.globe];
  h+='<div class="mgt" role="presentation">'+t("posts.vis.title")+"</div>"+mrow('role="menuitemradio" data-pfvis="all" aria-checked="'+(cur==="all")+'"',"",t("common.all"))+VISK.map(function(v,j){return mrow('role="menuitemradio" data-pfvis="'+v+'" aria-checked="'+(cur===v)+'"',VI[j],t(SXVIS[j]))}).join("")+"<hr>"}
 return h+mrow('role="menuitem" data-pfdate="1"',IC.cal,t("posts.flt.date"),imesc(PF.from||PF.to?pfdate():t("phs.f.any")))+(jn?"":mrow('role="menuitem" data-pflt="1"',IC.lfilter,t("posts.flt.menu")))}
var PDS=null;   /* 时间范围小面板的草稿：日期胶囊（ui.date-field）从／到，「完成」才生效 */
function pfdsheet(){PDS={from:PF.from,to:PF.to};OV.f=pfdsdraw;pfdsdraw()}
function pfdsdraw(){if(!PDS)return;ov('<div class="sheetwrap" data-shut="1"><section class="glass sheet pfp" id="pfdp" role="dialog" aria-modal="true" aria-label="'+t("posts.flt.date")+'"><header><button data-pfdreset="1" style="color:inherit">'+t("posts.flt.reset")+"</button><b>"+t("posts.flt.date")+'</b><button data-pfdok="1">'+t("common.done")+'</button></header><div class="pfs"><div class="grp pfdt"><div class="li phfr"><label for="pdfrom">'+t("posts.flt.from")+"</label>"+dfcap("pdfrom",PDS.from,' max="'+(PDS.to||"")+'"')+'</div><div class="li phfr"><label for="pdto">'+t("posts.flt.to")+"</label>"+dfcap("pdto",PDS.to,' min="'+(PDS.from||"")+'"')+"</div></div></div></section></div>")}
document.addEventListener("change",function(e){if(!PDS)return;if(e.target.id==="pdfrom"){PDS.from=e.target.value;var g=$("pdto");if(g)g.min=PDS.from}else if(e.target.id==="pdto"){PDS.to=e.target.value;var f=$("pdfrom");if(f)f.max=PDS.to}});
function pfdate(){var f=function(s){return fdate(new Date(s+"T00:00:00"),{dateStyle:"medium"})};return PF.from&&PF.to?f(PF.from)+" – "+f(PF.to):PF.from?t("posts.flt.since",{d:f(PF.from)}):t("posts.flt.until",{d:f(PF.to)})}
function pfx(k){if(k==="all")PF={tag:"",vis:[],has:[],from:"",to:"",sort:""};else if(k==="tag")PF.tag="";else if(k==="date"){PF.from="";PF.to=""}else if(k==="sort")PF.sort="";else{var a=k.split(":");PF[a[0]]=PF[a[0]].filter(function(v){return v!==a[1]})}pfgo()}
/* 筛选面板：在草稿上改，「完成」才生效；点外面 = 不改 */
var PFD=null;
function pfpanel(){menu(false);scload();PFD=JSON.parse(JSON.stringify(PF));if(!PFD.sort)PFD.sort=S.set.postsort||"desc";OV.f=pfdraw;pfdraw()}
function pfdraw(){if(!PFD)return;var me=meU(),tog=function(k,v,lab){return'<button class="li" role="checkbox" data-pfd="'+k+":"+v+'" aria-checked="'+(PFD[k].indexOf(v)>=0)+'"><span class="sxt">'+lab+"</span>"+IC.chk+"</button>"};
 ov('<div class="sheetwrap" data-shut="1"><section class="glass sheet pfp" id="pfp" role="dialog" aria-modal="true" aria-label="'+t("posts.flt.title")+'"><header><button data-pfreset="1" style="color:inherit">'+t("posts.flt.reset")+"</button><b>"+t("posts.flt.title")+'</b><button data-pfok="1">'+t("common.done")+"</button></header>"+scchips()+
  (PFD.tag?'<div class="pfs"><div class="gt">'+t("posts.flt.tag")+'</div><div data-icon class="pfcs"><button class="pfc" aria-pressed="true" data-pfd="tag:">'+IC.tag+"#"+imesc(PFD.tag)+IC.x+"</button></div></div>":"")+
  (me?'<div class="pfs"><div class="gt">'+t("posts.vis.title")+'</div><div class="grp">'+VISK.map(function(v,j){return tog("vis",v,t(SXVIS[j]))}).join("")+"</div></div>":"")+
  '<div class="pfs"><div class="gt">'+t("posts.flt.contains")+'</div><div class="grp">'+PFH.map(function(h){return tog("has",h,t("posts.flt.has."+h))}).join("")+"</div></div>"+
  '<div class="pfs"><div class="gt">'+t("posts.flt.date")+'</div><div class="grp pfdt"><div class="li phfr"><label for="pffrom">'+t("posts.flt.from")+'</label>'+dfcap("pffrom",PFD.from,' max="'+(PFD.to||"")+'"')+'</div><div class="li phfr"><label for="pfto">'+t("posts.flt.to")+'</label>'+dfcap("pfto",PFD.to,' min="'+(PFD.from||"")+'"')+'</div></div></div>'+
  '<div class="pfs"><div class="gt">'+t("posts.flt.sort")+'</div>'+segm({id:"pfsort",aria:t("posts.flt.sort"),opts:["desc","asc"].map(function(s){return{k:{"data-pfsort":s},t:t("posts.sort."+s),on:PFD.sort===s}})})+"</div>"+
  (meU()?'<div class="pfs"><button class="glass cap txt press pfsc" data-icon data-scsave="1">'+IC.bookmark2+t("posts.sc.save")+"</button></div>":"")+"</section></div>")}
function pfclick(b){var d=b.dataset;
 if(d.pfd!=null){var a=d.pfd.split(":");if(a[0]==="tag")PFD.tag="";else{var L=PFD[a[0]],i=L.indexOf(a[1]);if(i>=0)L.splice(i,1);else L.push(a[1])}pfdraw();return 1}
 if(d.pfsort){PFD.sort=d.pfsort;pfdraw();return 1}
 if(d.pfreset){PFD={tag:"",vis:[],has:[],from:"",to:"",sort:S.set.postsort||"desc"};pfdraw();return 1}
 if(d.pfok){var f=$("pffrom"),g=$("pfto");PFD.from=f?f.value:"";PFD.to=g?g.value:"";if(PFD.from&&PFD.to&&PFD.from>PFD.to){var x=PFD.from;PFD.from=PFD.to;PFD.to=x}
  if(PFD.sort===(S.set.postsort||"desc"))PFD.sort="";PF=PFD;PFD=null;shut();pfgo();return 1}
 return 0}
document.addEventListener("change",function(e){if(!PFD)return;if(e.target.id==="pffrom"){PFD.from=e.target.value;var g=$("pfto");if(g)g.min=PFD.from}else if(e.target.id==="pfto"){PFD.to=e.target.value;var f=$("pffrom");if(f)f.max=PFD.to}});

/* ---- 标签视图：GET /api/posts/tags（访客 /api/public/tags）。次数是后端给的精确值（只算这个标签本身；上层标签不累加，按树缩进显示） ---- */
function tgload(){var key=TG.sort+"|"+(meU()?meU().id:"-");if(TG.key===key)return;TG.key=key;TG.busy=true;TG.err=null;
 API.posts.tags(TG.sort).then(function(r){if(TG.key!==key)return;TG.items=r.items||[];TG.trunc=!!r.truncated;TG.busy=false;if(S.g===2&&pkid()[5]==="tags")draw(true)},function(e){if(TG.key!==key)return;TG.busy=false;TG.err=e;if(S.g===2&&pkid()[5]==="tags")draw(true)})}
function tgtree(){var root={k:{},a:[]},q=S.q.trim().toLowerCase();
 TG.items.forEach(function(x,ord){if(q&&x.tag.toLowerCase().indexOf(q)<0)return;var parts=x.tag.split("/").filter(Boolean),node=root,path="";parts.forEach(function(seg,j){path+=(j?"/":"")+seg;var n=node.k[seg];if(!n){n=node.k[seg]={name:seg,path:path,k:{},a:[],ord:ord,self:null,sum:0,last:""};node.a.push(n)}node=n});node.self=x});
 (function walk(n){var s=n.self?n.self.count:0,l=n.self?n.self.lastUsedAt||"":"";n.a.forEach(function(c){walk(c);s+=c.sum;if(c.last>l)l=c.last});n.sum=s;n.last=l;
  n.a.sort(TG.sort==="name"?function(a,b){return a.name.localeCompare(b.name,LOC())}:TG.sort==="recent"?function(a,b){return a.last<b.last?1:a.last>b.last?-1:a.ord-b.ord}:function(a,b){return b.sum-a.sum||a.ord-b.ord})})(root);
 return root}
function tgcontent(){tgload();tgjobs();var seg='<div class="tgbar">'+segm({id:"tgsort",aria:t("posts.tags.sort"),opts:["count","recent","name"].map(function(s){return{k:{"data-tgsort":s},t:t("posts.tags.sort."+s),on:TG.sort===s}})})+"</div>";
 if(TG.err&&!TG.items.length)return seg+'<div class="empty">'+IC.cloud+"<b>"+t("err.loadFail")+"</b><span>"+errText(TG.err)+'</span><button class="glass cap txt press" data-tgretry="1">'+t("common.retry")+"</button></div>";
 if(TG.busy&&!TG.items.length)return seg+'<div class="empty pload">'+SPIN+"<span>"+t("common.loading")+"</span></div>";
 var root=tgtree(),h="";if(!root.a.length)return seg+(S.q.trim()?'<div class="empty">'+IC.find+"<b>"+t("common.noResults")+"</b></div>":'<div class="empty">'+IC.tag+"<b>"+t("posts.tags.empty")+"</b><span>"+t("posts.tags.emptySub")+"</span></div>");
 (function rows(n,dep){n.a.forEach(function(c){h+='<div class="tgrw"><button class="tgr" data-ptag="'+mdesc(c.path)+'" style="--dep:'+dep+'">'+(dep?'<i class="tgln"></i>':"")+IC.tag+'<span class="tgn">'+(dep?"":"#")+imesc(dep?c.name:c.path)+"</span>"+(c.self?'<small class="tgc">'+new Intl.NumberFormat(LOC()).format(c.self.count)+"</small>":"")+CHV.replace('class="ic','class="ic tgv')+"</button>"+"</div>";rows(c,dep+1)})})(root,0);
 return seg+tgjobbar()+'<div class="tgl grp" data-icon>'+h+"</div>"+(meU()?'<div class="gn">'+t("posts.tags.how")+"</div>":"")+(TG.trunc?'<div class="gn">'+t("posts.tags.trunc")+"</div>":"")}

/* T-293 ⑪：标签行尾只留「›」；改名、合并、删除＝左滑、按住（电脑上右键）出菜单（原来行尾那颗「…」拿掉） */
(function(){var G=null,EAT=0;
 function rowOf(e){var b=e.target&&e.target.closest&&e.target.closest(".tgl .tgr[data-ptag]");return b&&meU()?b:null}
 function tgopen(b){EAT=Date.now();tgmenu(b.dataset.ptag,b)}
 document.addEventListener("contextmenu",function(e){var b=rowOf(e);if(!b)return;e.preventDefault();tgopen(b)},true);
 document.addEventListener("pointerdown",function(e){if(e.pointerType==="mouse")return;var b=rowOf(e);if(!b)return;G={b:b,x:e.clientX,y:e.clientY,t:setTimeout(function(){var g=G;G=null;if(g)tgopen(g.b)},500)}},true);
 document.addEventListener("pointermove",function(e){if(!G)return;var dx=e.clientX-G.x,dy=e.clientY-G.y;if(Math.abs(dy)>14){clearTimeout(G.t);G=null;return}if(dx<-48){clearTimeout(G.t);var b=G.b;G=null;tgopen(b)}},true);
 document.addEventListener("pointerup",function(){if(G){clearTimeout(G.t);G=null}},true);document.addEventListener("pointercancel",function(){if(G){clearTimeout(G.t);G=null}},true);
 document.addEventListener("click",function(e){if(EAT&&Date.now()-EAT<900&&e.target.closest&&e.target.closest(".tgl")){e.stopPropagation();e.preventDefault()}},true);
})();
/*@@seg:inbox*/
/* ---- 通知收件箱 ---- */
function ibcheck(force){if(!meU()){IB.n=0;ibdot();return}var now=Date.now();if(!force&&now-IB.at<60000)return;IB.at=now;
 API.inbox.unread().then(function(r){if((r.count||0)>IB.n||!LNI.base)lninbox(r.count);IB.n=r.count||0;IB.more=!!r.more;ibdot()},noop)}
function ibdot(){var b=$("ibtn");if(!b)return;var on=IB.n>0||IB.more;b.classList.toggle("dot",on);b.classList.toggle("num",IB.n>0);var bn=b.querySelector(".ibn");if(IB.n>0){if(!bn){bn=document.createElement("b");bn.className="ibn";bn.setAttribute("aria-hidden","true");b.appendChild(bn)}bn.textContent=IB.n>9?"9+":String(IB.n)}else if(bn)bn.remove();b.setAttribute("aria-label",on?t("inbox.titleUnread"):t("inbox.title"))}
function ibload(more){if(IB.busy||more&&(IB.done||IB.err))return;if(!more){IB.items=[];IB.next=null;IB.done=false;IB.gen++}var g=IB.gen;IB.busy=true;IB.err=null;
 API.inbox.list(more?IB.next:null).then(function(r){if(g!==IB.gen)return;IB.busy=false;(r.items||[]).forEach(function(x){IB.items.push(x)});IB.next=r.nextCursor||null;IB.done=!IB.next;ibpaint()},function(e){if(g!==IB.gen)return;IB.busy=false;IB.err=e;ibpaint()})}
function ibwide(){return dqTier().use>=700}   /* 可用宽（外壳已扣 Duo 竖轴）；700 是本页自己的台阶，不在 tier-n/m/w 上 */
dqWidthWatch(700,function(){var x=$("ibx");if(x&&(x.classList.contains("ibp")!==ibwide()))inbox(true)});   /* 宽窄切换：整页 ↔ 右侧面板（底座在宽度跨台阶时回调，页面不监听 resize） */
function inbox(keep){if(!meU())return;OV.f=function(){inbox(true)};if(!keep)ibload(false);var wide=ibwide(),
  acts='<button class="glass cap txt press" data-ibreadall="1"'+(IB.items.some(function(x){return!x.read})||IB.n?"":" disabled")+">"+t("inbox.readAll")+"</button>";
 ov(wide?'<div class="sheetwrap ibw" data-shut="1"><section class="glass ibp" id="ibx" role="dialog" aria-modal="true" aria-label="'+t("inbox.title")+'"><div class="ibh"><b>'+t("inbox.title")+'</b><span class="grow"></span>'+acts+'<button class="glass round press" data-shut="1" aria-label="'+t("common.close")+'">'+IC.x+'</button></div><div class="ibl" id="ibl"></div></section></div>'
  :'<section class="pg ibpg" id="ibx" aria-label="'+t("inbox.title")+'">'+ptop(t("inbox.title"),acts)+'<div class="ibl" id="ibl"></div></section>');ibpaint()}
/*@@seg:inboxrow*/
function ibtext(n){if(n.type==="system")return ibsys(n);var nm=imesc(n.sender&&n.sender.displayName||t("inbox.someone"));return t(n.type==="mention"?"inbox.mentioned":"inbox.commented",{name:"<b>"+nm+"</b>"})}
function ibpaint(){var el=$("ibl");if(!el)return;var ra=document.querySelector("[data-ibreadall]");if(ra)ra.disabled=!(IB.items.some(function(x){return!x.read})||IB.n);
 if(!IB.items.length){el.innerHTML=IB.err?'<div class="empty">'+IC.cloud+"<b>"+t("err.loadFail")+"</b><span>"+errText(IB.err)+'</span><button class="glass cap txt press" data-ibretry="1">'+t("common.retry")+"</button></div>":IB.busy?'<div class="empty pload">'+SPIN+"<span>"+t("common.loading")+"</span></div>":'<div class="empty">'+IC.bell+"<b>"+t("inbox.empty")+"</b><span>"+t("inbox.emptySub")+"</span></div>";glassUp();return}
 el.innerHTML='<div class="grp ibg">'+IB.items.map(function(n){var id=mdesc(n.id),av=n.available!==false;
   return'<div data-c="ZStack" class="ibi'+(n.read?"":" unread")+(av?"":" gone")+'" data-ibi="'+id+'"><button class="ibdel" data-icon data-ibdel="'+id+'" tabindex="-1">'+IC.trash+"<span>"+t("common.delete")+'</span></button><div class="ibrow" data-ibgo="'+id+'" role="button" tabindex="0">'+(n.read?"":'<i class="ibu" aria-label="'+t("inbox.unread")+'"></i>')+(n.type==="system"?'<i class="pav ibsysav">'+IC.bell+"</i>":pav(n.sender||{displayName:"?"}))+
    '<span class="ibt"><span class="ibl1">'+ibtext(n)+"</span><small>"+(n.type==="system"?"":av?imesc(n.snippet||""):t("inbox.gone"))+'</small></span><time>'+fpast(Date.parse(n.createdAt))+'</time><button class="ibm" data-icon data-chm="ib" data-ibm="'+id+'" aria-label="'+t("common.more")+'" aria-haspopup="menu">'+IC.more+"</button></div></div>"}).join("")+"</div>"+
  (IB.err?'<div class="pmore"><span>'+errText(IB.err)+'</span><button class="glass cap txt press" data-ibretry="1">'+t("common.retry")+"</button></div>":IB.busy?'<div class="pmore">'+SPIN+"</div>":!IB.done?'<button class="pcmore glass cap txt press" data-ibmore="1">'+t("posts.cm.more")+"</button>":"");glassUp()}
function ibfind(id){for(var i=0;i<IB.items.length;i++)if(String(IB.items[i].id)===String(id))return IB.items[i];return null}   /* 通知 id 是数字，DOM 里是字符串 */
function ibread(n,v){if(!!n.read===v)return;n.read=v;if(v){if(IB.n>0)IB.n--}else IB.n++;ibdot();ibpaint();API.inbox.read(n.id,v).then(function(){ibcheck(true)},function(e){n.read=!v;ibcheck(true);ibpaint();toast(errText(e))})}
function ibgo(id){var n=ibfind(id);if(!n)return;if(n.type==="system"){ibread(n,true);ibsysgo(n);return}if(n.available===false||!n.postId){toast(t("inbox.gone"));ibread(n,true);return}ibread(n,true);post(n.postId,false,n.commentId||null,function(){inbox(true)})}
function ibdel(id){var n=ibfind(id);if(!n)return;var i=IB.items.indexOf(n);IB.items.splice(i,1);if(!n.read&&IB.n>0)IB.n--;ibdot();ibpaint();API.inbox.remove(id).then(function(){ibcheck(true)},function(e){IB.items.splice(i,0,n);ibpaint();ibcheck(true);toast(errText(e))})}
function ibmenu(id,b){var n=ibfind(id);if(!n)return;chmenu(mrow('role="menuitem" data-iba="read" data-ibid="'+mdesc(id)+'"',n.read?IC.mailu:IC.mailo,t(n.read?"inbox.markUnread":"inbox.markRead"))+"<hr>"+mrow('role="menuitem" class="red" data-iba="del" data-ibid="'+mdesc(id)+'"',IC.trash,t("common.delete")),b,{k:"ib",mid:id})}
function ibreadall(){var was=IB.items.map(function(x){return x.read});IB.items.forEach(function(x){x.read=true});var n0=IB.n,m0=IB.more;IB.n=0;IB.more=false;ibdot();ibpaint();
 API.inbox.readAll().then(function(){ibcheck(true)},function(e){IB.items.forEach(function(x,j){x.read=was[j]});IB.n=n0;IB.more=m0;ibdot();ibpaint();toast(errText(e))})}
/* 左滑一行露出「删除」（手势：指针坐标换成行的位移；底座还没有 swipeActions 参数，四个函数登记在 tools/measure-exceptions.json） */
(function(){var g=null,open=null;
 function ibswClose(){if(open){open.style.transform="";open=null}}
 function ibswDown(e){var r=e.target.closest&&e.target.closest(".ibrow");if(open&&(!r||r!==open)&&!(e.target.closest&&e.target.closest(".ibdel")))ibswClose();if(!r||e.target.closest(".ibm"))return;g={r:r,x:e.clientX,y:e.clientY,dx:0,on:false,base:r===open?-88:0}}
 function ibswMove(e){if(!g)return;var dx=e.clientX-g.x,dy=e.clientY-g.y;if(!g.on){if(Math.abs(dx)>10&&Math.abs(dx)>Math.abs(dy)*1.5){g.on=true;g.r.style.transition="none"}else if(Math.abs(dy)>10){g=null;return}else return}
  g.dx=dx;g.r.style.transform="translateX("+Math.max(-120,Math.min(0,g.base+dx))+"px)"}
 function ibswUp(){if(!g)return;var k=g;g=null;if(!k.on)return;k.r.style.transition="";var x=k.base+k.dx;if(x<-50){k.r.style.transform="translateX(-88px)";open=k.r}else{k.r.style.transform="";if(open===k.r)open=null}RXW.eat=0;k.r.dataset.sw=Date.now()}
 function ibswCancel(){if(g){g.r.style.transform="";g=null}}
 document.addEventListener("pointerdown",ibswDown);document.addEventListener("pointermove",ibswMove);document.addEventListener("pointerup",ibswUp);document.addEventListener("pointercancel",ibswCancel)})();
/* 刷新未读：回到前台；收到推送（service worker 转告页面）；进入动态模块（draw 里调） */
document.addEventListener("visibilitychange",function(){if(document.visibilityState==="visible"&&S.g===2)ibcheck()});
try{if("serviceWorker" in navigator)navigator.serviceWorker.addEventListener("message",function(e){var d=e.data;if(d&&d.nweb==="push"&&/^posts\./.test(d.kind||"")){ibcheck(true);if($("ibx"))ibload(false)}})}catch(_){}
/*@@seg:search*/
/* ---- 搜索：动态页头的搜索圆钮（「最新」里）。输入停 300 ms 才搜；结果就是动态卡片；可以和标签、筛选叠加；游标分页；地址里带 ~q/<词> ---- */
var PSR={key:null,q:"",items:[],next:null,busy:false,err:null,limited:false,gen:0};
function psrTab(){return S.g===2&&pkid()[5]==="latest"}
function psrOn(){return psrTab()&&!!S.q.trim()}
function psrkey(){var u=meU();return S.q.trim()+"|"+JSON.stringify(pfq("latest"))+"|"+(u?u.id:"-")}
function psrkick(){clearTimeout(psrkick.t);psrkick.t=setTimeout(function(){draw(true);rsync()},300)}
function psrload(more){var key=psrkey();if(!more&&PSR.key===key)return;if(more&&(PSR.key!==key||PSR.busy||!PSR.next||PSR.err))return;
 if(!more)PSR={key:key,q:S.q.trim(),items:[],next:null,busy:false,err:null,limited:false,gen:PSR.gen+1};var g=PSR.gen;PSR.busy=true;PSR.err=null;
 API.b6.search(PSR.q,more?PSR.next:null,pfq("latest")).then(function(r){if(g!==PSR.gen)return;PSR.busy=false;var seen={};PSR.items.forEach(function(p){seen[p.id]=1});
   (r.items||[]).forEach(function(p){if(seen[p.id])return;p=pnorm(p);PD.cache[p.id]=p;PSR.items.push(p)});PSR.next=r.nextCursor||null;PSR.limited=!!r.limited;prender()},
  function(e){if(g!==PSR.gen)return;PSR.busy=false;PSR.err=e;prender()})}
function psrhits(p){var h="";(p.match||[]).forEach(function(m){
  if(m["in"]==="comment")h+='<button class="psrc" data-icon data-psrc="'+mdesc(p.id)+'" data-cid="'+mdesc(m.commentId)+'">'+IC.msg+"<span><small>"+t("posts.search.inComment")+"</small>"+(m.cutStart?"…":"")+hlr(m.snippet,m.ranges)+(m.cutEnd?"…":"")+"</span></button>";
  else if(m["in"]==="attachment"||m["in"]==="comment_attachment")h+='<div class="psra" data-icon>'+IC.clip+"<span><small>"+t(m["in"]==="attachment"?"posts.search.inFile":"posts.search.inCommentFile")+"</small>"+hlr(m.filename,m.ranges)+"</span></div>"});
 return h?'<div class="psrh">'+h+"</div>":""}
function psrcontent(){psrload(false);var q=S.q.trim(),h=pchips()+(PSR.limited?'<div class="psrn" data-icon role="note">'+IC.info2+"<span>"+t("posts.search.limited")+"</span></div>":"");
 if(!PSR.items.length){if(PSR.err)return h+'<div class="empty">'+IC.find+"<b>"+t(PSR.err.code==="bad_query"?"posts.search.bad":"err.loadFail")+"</b><span>"+errText(PSR.err)+"</span></div>";
  if(PSR.busy||PSR.key!==psrkey())return h+'<div class="empty pload">'+SPIN+"<span>"+t("posts.search.busy")+"</span></div>";
  return h+'<div class="empty">'+IC.find+"<b>"+t("posts.search.none")+"</b><span>"+t("posts.search.noneSub",{q:imesc(q)})+"</span></div>"}
 return h+fdFeed("psr",PSR.items.map(function(p){return pcard(p,false).replace(/<\/article>$/,psrhits(p)+"</article>")}).join(""),"view",fdKey())+
  (PSR.err?'<div class="pmore"><span>'+errText(PSR.err)+'</span><button class="glass cap txt press" data-psrretry="1">'+t("common.retry")+"</button></div>":PSR.busy?'<div class="pmore">'+SPIN+"</div>":"")}
function psrmark(){if(!psrOn())return;[].forEach.call(document.querySelectorAll("#view .psr .post[data-post]"),function(el){if(el.dataset.hl)return;el.dataset.hl=1;var p=PSR.items.filter(function(x){return x.id===el.dataset.post})[0];if(!p)return;
  var W={};(p.match||[]).forEach(function(m){if(m["in"]==="content")(m.ranges||[]).forEach(function(r){var w=String(p.content||"").slice(r[0],r[1]);if(w.trim())W[w]=1})});hlnodes(el.querySelector(".md"),Object.keys(W))})}

/* ---- 统计：动态的标题菜单里「统计」视图（我的 / 我能看到的）；用户主页里同一套（只看这个人）。热力图自己画（SVG），窄屏横向滚动 ---- */
var ST={key:null,data:null,busy:false,err:null,scope:"mine"};
function stload(){var u=meU(),key=ST.scope+"|"+(u?u.id:"-");if(ST.key===key)return;ST.key=key;ST.busy=true;ST.err=null;
 API.b6.stats({scope:ST.scope}).then(function(r){if(ST.key!==key)return;ST.data=r;ST.busy=false;if(S.g===2&&pkid()[5]==="stats")draw(true)},function(e){if(ST.key!==key)return;ST.busy=false;ST.err=e;if(S.g===2&&pkid()[5]==="stats")draw(true)})}
function stcontent(){stload();var seg='<div class="tgbar">'+scope({id:"stscope",aria:t("posts.stats.scope"),opts:["mine","visible"].map(function(s){return{k:{"data-stscope":s},t:t("posts.stats.scope."+s),on:ST.scope===s}})})+"</div>";
 if(ST.err&&!ST.data)return seg+'<div class="empty">'+IC.cloud+"<b>"+t("err.loadFail")+"</b><span>"+errText(ST.err)+'</span><button class="glass cap txt press" data-stretry="1">'+t("common.retry")+"</button></div>";
 if(!ST.data||ST.busy&&ST.data.scope!==ST.scope)return seg+'<div class="empty pload">'+SPIN+"<span>"+t("common.loading")+"</span></div>";
 return seg+'<div class="stw">'+sthtml(ST.data,{pick:true})+"</div>"}
function hmlv(n,max){return!n?0:max<=4?Math.min(4,n):Math.min(4,1+Math.floor(3*(n-1)/Math.max(1,max-1)+.5))}
function sthm(d,o){var cnt={},max=0;(d.days||[]).forEach(function(x){cnt[x.date]=x.count;if(x.count>max)max=x.count});
 var to=new Date(Date.parse(d.range.to)-1),from=new Date(Date.parse(d.range.from)),d0=new Date(from.getFullYear(),from.getMonth(),from.getDate()),d1=new Date(to.getFullYear(),to.getMonth(),to.getDate()),ws=+d.weekStartDayOffset||0;
 var st=new Date(d0);st.setDate(st.getDate()-((st.getDay()-ws+7)%7));var C=12,G=3,X0=30,Y0=18,cells="",mon="",col=0,lastM=-1,cur=new Date(st),fm=new Intl.DateTimeFormat(LOC(),{month:"short"}),fd=new Intl.DateTimeFormat(LOC(),{dateStyle:"medium"});
 while(cur<=d1){for(var r=0;r<7;r++){var day=new Date(cur);day.setDate(cur.getDate()+r);if(day<d0||day>d1)continue;var k=ymd6(day),n=cnt[k]||0,x=X0+col*(C+G),y=Y0+r*(C+G),lab=fd.format(day)+": "+t("posts.stats.nPosts",{n:n});
   if(day.getDate()<=7&&r===0||col===0&&r===0){var m=day.getMonth();if(m!==lastM){lastM=m;mon+='<text x="'+x+'" y="11" class="hmt">'+imesc(fm.format(day))+"</text>"}}
   var rect='<rect x="'+x+'" y="'+y+'" width="'+C+'" height="'+C+'" rx="3" class="hm'+hmlv(n,max)+'"><title>'+imesc(lab)+"</title></rect>";
   cells+=n&&o.pick?'<a href="#" data-hday="'+k+'" role="button" aria-label="'+imesc(lab)+'">'+rect+"</a>":rect}
  col++;cur.setDate(cur.getDate()+7)}
 var wl="",fw=new Intl.DateTimeFormat(LOC(),{weekday:"short"});[1,3,5].forEach(function(r){var dd=new Date(st);dd.setDate(st.getDate()+r);wl+='<text x="0" y="'+(Y0+r*(C+G)+C-2)+'" class="hmt">'+imesc(fw.format(dd))+"</text>"});
 var W=X0+col*(C+G),H=Y0+7*(C+G);
 return'<div class="hmw" tabindex="0" role="group" aria-label="'+t("posts.stats.heatAria",{n:d.rangeTotal||0,days:(d.days||[]).length})+'"><svg class="hm" viewBox="0 0 '+W+" "+H+'" width="'+W+'" height="'+H+'" role="img" aria-label="'+t("posts.stats.heat")+'">'+mon+wl+cells+"</svg></div>"+
  '<div class="hml" aria-hidden="true"><span>'+t("posts.stats.less")+"</span>"+[0,1,2,3,4].map(function(l){return'<i class="hm'+l+'"></i>'}).join("")+"<span>"+t("posts.stats.more")+"</span></div>"}
function ymd6(d){return d.getFullYear()+"-"+("0"+(d.getMonth()+1)).slice(-2)+"-"+("0"+d.getDate()).slice(-2)}
function sthtml(d,o){var nf=new Intl.NumberFormat(LOC()),P=d.property||{},row=function(k,n,f){return'<div class="li"'+(f?' role="button" tabindex="0" data-sthas="'+f+'"':"")+'><span class="sxt">'+t(k)+"</span><small>"+nf.format(n||0)+"</small></div>"};
 return'<div class="gt">'+t("posts.stats.year")+"</div>"+'<div class="grp sthm">'+sthm(d,o)+'<div class="gn sthn">'+t("posts.stats.yearSum",{n:nf.format(d.rangeTotal||0)})+(o.pick?" · "+t("posts.stats.pickDay"):"")+"</div></div>"+
  '<div class="gt">'+t("posts.stats.counts")+'</div><div class="grp">'+row("posts.stats.total",d.total)+row("posts.flt.has.link",P.link,o.pick&&"link")+row("posts.flt.has.task",P.task,o.pick&&"task")+row("posts.flt.has.code",P.code,o.pick&&"code")+row("posts.flt.has.todo",P.todo,o.pick&&"todo")+row("posts.flt.has.attachment",P.attachment,o.pick&&"attachment")+row("posts.pinned",d.pinned)+"</div>"+
  ((d.tags||[]).length?'<div class="gt">'+t("posts.stats.tags")+'</div><div data-icon class="pfcs sttg">'+d.tags.slice(0,24).map(function(x){return'<button class="pfc" data-ptag="'+mdesc(x.tag)+'">#'+imesc(x.tag)+"<small>"+nf.format(x.count)+"</small></button>"}).join("")+"</div>":"")}
/* 热力图上点某一天：回到「最新」，时间范围就是这一天 */
function stday(k){var j=pkidOf("latest");S.g=2;S.k[2]=j<0?0:j;PF.from=k;PF.to=k;if($("uhp"))shut();pfgo()}

/* ---- 快捷筛选：筛选面板里「存为快捷筛选」；面板顶部和标题菜单列出我的快捷筛选（点一下应用）；管理面板里改名、删除、上下移 ---- */
var SC={items:null,busy:false,at:0};
function pfre(){if(!PFD)return;if(document.querySelector("#ov .a3")){PFD.dirty=1;return}pfdraw()}   /* 上面叠着小面板时先不重画（重画会把正在输入的框挪走、丢焦点），关掉小面板再画 */   /* 重画筛选面板时保留叠在上面的小面板 */
function scload(force){if(!meU()||SC.busy||!force&&SC.items&&Date.now()-SC.at<60000)return Promise.resolve(SC.items);SC.busy=true;
 return API.b6.sc.list().then(function(r){SC.busy=false;SC.at=Date.now();SC.items=r.items||[];pfre();return SC.items},function(){SC.busy=false;return SC.items})}
function scfilter(){var f={},P=PF;if(P.tag)f.tags=[P.tag];if(P.vis.length)f.visibilities=P.vis.slice();if(P.has.length)f.has=P.has.slice();var q=pfq("latest");if(q.from)f.from=q.from;if(q.to)f.to=q.to;if(P.sort==="asc")f.sort="asc";if(S.q.trim()&&psrTab())f.q=S.q.trim();return f}
function scapply(s){var f=s.filter||{},loc=function(iso,minus){var d=new Date(Date.parse(iso)-(minus?864e5:0));return ymd6(d)};
 PF={tag:(f.tags||[])[0]||"",vis:(f.visibilities||[]).filter(function(v){return VISK.indexOf(v)>=0}),has:(f.has||[]).filter(function(h){return PFH.indexOf(h)>=0}),from:f.from?loc(f.from):"",to:f.to?loc(f.to,true):"",sort:f.sort==="asc"?"asc":""};
 if(PFD){PFD=null;shut()}var j=pkidOf("latest");S.g=2;S.k[2]=j<0?0:j;if(f.q){S.q=f.q;$("q").value=f.q;R.classList.add("finding");$("fbtn").setAttribute("aria-expanded",true)}else if(S.q){S.q="";$("q").value="";R.classList.remove("finding")}
 pfgo();toast(t("posts.sc.applied",{name:s.title}))}
function scsave(){var f=PFD?(function(){var keep=PF;PF=JSON.parse(JSON.stringify(PFD));var fx=scfilter();PF=keep;return fx})():scfilter();
 if(!Object.keys(f).length){toast(t("posts.sc.emptyFilter"));return}
 layer("scn",'<section class="glass sheet l3s" role="dialog" aria-modal="true" aria-label="'+t("posts.sc.save")+'"><header><button data-l3x="scn" style="color:inherit">'+t("common.cancel")+"</button><b>"+t("posts.sc.save")+'</b><button data-scok="1">'+t("common.save")+'</button></header><div class="sxg"><div class="grp"><label class="li sxin"><span class="sxt">'+t("posts.sc.name")+'</span><input id="scname" maxlength="64" autocomplete="off" placeholder="'+t("posts.sc.namePh")+'"></label></div><div class="gn err" id="scerr" role="alert"></div></div></section>');
 var ip=$("scname");if(ip)ip.focus({preventScroll:true});scsave.f=f}
function scsaveGo(){var ip=$("scname"),v=(ip&&ip.value||"").trim();if(!v){$("scerr").textContent=t("posts.sc.needName");return}
 API.b6.sc.create(v,scsave.f).then(function(r){unlayer("scn");SC.items=(SC.items||[]).concat([r.shortcut]);pfre();toast(t("posts.sc.saved",{name:r.shortcut.title}))},function(e){var el=$("scerr");if(el)el.textContent=errText(e)})}
function scchips(){var L=SC.items||[];if(!meU()||!L.length)return"";return'<div class="pfs"><div class="gt">'+t("posts.sc.title")+'</div><div data-icon class="pfcs">'+L.map(function(s){return'<button class="pfc" data-scgo="'+mdesc(s.id)+'">'+IC.bookmark2+imesc(s.title)+"</button>"}).join("")+'<button class="pfc" data-scman="1">'+IC.pen+t("posts.sc.manage")+"</button></div></div>"}
function scfind(id){return(SC.items||[]).filter(function(s){return s.id===id})[0]}
function scman(){scload(true);var L=SC.items||[];
 layer("scm",'<section class="glass sheet l3s" role="dialog" aria-modal="true" aria-label="'+t("posts.sc.manage")+'"><header><span></span><b>'+t("posts.sc.manage")+'</b><button data-l3x="scm">'+t("common.done")+'</button></header><div class="sxg">'+(L.length?'<div class="grp">'+L.map(function(s,i){var id=mdesc(s.id);
   return'<div class="li scr"><input class="scin" data-scren="'+id+'" value="'+imesc(s.title)+'" maxlength="64" aria-label="'+t("posts.sc.rename")+'"><button class="sxmv" data-scmv="'+id+'" data-d="-1" aria-label="'+t("media.moveUp")+'"'+(i?"":" disabled")+">"+IC.up+'</button><button class="sxmv" data-scmv="'+id+'" data-d="1" aria-label="'+t("media.moveDown")+'"'+(i<L.length-1?"":" disabled")+">"+IC.down+'</button><button class="sxmv red" data-scdel="'+id+'" aria-label="'+t("common.delete")+'">'+IC.trash+"</button></div>"}).join("")+"</div>":'<div class="gn">'+t("posts.sc.none")+"</div>")+'<div class="gn">'+t("posts.sc.manageNote")+'</div><div class="gn err" id="scmerr" role="alert"></div></div></section>')}
function scerr(e){var el=$("scmerr");if(el)el.textContent=errText(e);else toast(errText(e))}
function scmv(id,dl){var L=(SC.items||[]).slice(),i=L.map(function(s){return s.id}).indexOf(id),j=i+dl;if(i<0||j<0||j>=L.length)return;var x=L[i];L[i]=L[j];L[j]=x;SC.items=L;scman();
 API.b6.sc.order(L.map(function(s){return s.id})).then(function(r){SC.items=r.items||L;if($("scm"))scman();pfre()},function(e){scload(true).then(function(){if($("scm"))scman()});scerr(e)})}
function scdel(id){var s=scfind(id);if(!s)return;ask2(t("posts.sc.delTitle",{name:imesc(s.title)}),t("posts.sc.delText"),t("common.delete"),function(){API.b6.sc.remove(id).then(function(){SC.items=SC.items.filter(function(x){return x.id!==id});if($("scm"))scman();pfre();toast(t("common.deleted"))},scerr)})}
function scren(id,v){var s=scfind(id);v=String(v||"").trim();if(!s||!v||v===s.title)return;API.b6.sc.patch(id,{title:v}).then(function(r){s.title=r.shortcut.title;pfre();toast(t("posts.sc.renamed"))},function(e){scerr(e);var ip=document.querySelector('[data-scren="'+CSS.escape(id)+'"]');if(ip)ip.value=s.title})}

/* ---- 标签管理：标签视图里每个标签的「…」菜单：重命名、删除标签。先预览（会影响我的几条动态、前后对照），再执行；中途出错可以「继续」 ---- */
var TGJ={items:null,at:0};
function tgjobs(){if(!meU())return;if(TGJ.items&&Date.now()-TGJ.at<30000)return;TGJ.at=Date.now();API.b6.tags.jobs().then(function(r){var L=(r.items||[]).filter(function(j){return j.state==="running"});var had=(TGJ.items||[]).length;TGJ.items=L;if((L.length||had)&&S.g===2&&pkid()[5]==="tags")draw(true)},noop)}
function tgjobbar(){var L=TGJ.items||[];if(!L.length)return"";var j=L[0];return'<div class="psrn warn" data-icon role="status">'+IC.refresh+"<span>"+t("posts.tagop.unfinished",{tag:"#"+imesc(j.from),n:j.changed||0})+'</span><button class="glass cap txt press" data-tgresume="'+mdesc(j.id)+'">'+t("posts.tagop.resume")+"</button></div>"}
function tgmenu(tag,b){chmenu(mrow('role="menuitem" data-tga="rename" data-tag="'+mdesc(tag)+'"',IC.pen,t("posts.tagop.rename"))+mrow('role="menuitem" data-tga="filter" data-tag="'+mdesc(tag)+'"',IC.lfilter,t("posts.tagop.show"))+"<hr>"+mrow('role="menuitem" class="red" data-tga="delete" data-tag="'+mdesc(tag)+'"',IC.trash,t("posts.tagop.delete")),b,{k:"tg",mid:tag})}
var TGO=null;
function tgop(op,tag){TGO={op:op,tag:tag,to:op==="rename"?tag:"",mode:"unmark",pv:null,busy:false,err:null,job:null};tgodraw()}
function tgodraw(){var o=TGO;if(!o)return;var nf=new Intl.NumberFormat(LOC()),body="";
 if(o.op==="rename")body+='<div class="gt">'+t("posts.tagop.newName")+'</div><div class="grp"><label class="li sxin"><span class="sxt">#</span><input id="tgto" value="'+imesc(o.to)+'" autocomplete="off" autocapitalize="off" spellcheck="false" aria-label="'+t("posts.tagop.newName")+'"></label></div>';
 else body+='<div class="gt">'+t("posts.tagop.how")+'</div><div class="grp" role="radiogroup">'+["unmark","remove"].map(function(m){return'<button class="li" role="radio" data-tgmode="'+m+'" aria-checked="'+(o.mode===m)+'"><span class="sxt">'+t("posts.tagop.mode."+m)+"<small>"+t("posts.tagop.mode."+m+".sub",{tag:"#"+imesc(o.tag)})+"</small></span>"+IC.chk+"</button>"}).join("")+"</div>";
 if(o.job)body+='<div class="gn">'+(o.job.state==="done"?t("posts.tagop.done",{n:nf.format(o.job.changed||0)}):t("posts.tagop.partial",{n:nf.format(o.job.changed||0)}))+"</div>"+(o.job.state!=="done"?'<div class="grp"><button class="li sxb" data-tgresume="'+mdesc(o.job.id)+'">'+IC.refresh+"<span>"+t("posts.tagop.resume")+"</span></button></div>":"");
 else if(o.pv){body+='<div class="gt">'+t("posts.tagop.preview")+'</div><div class="gn">'+(o.pv.affected?t("posts.tagop.affects",{n:nf.format(o.pv.affected)}):t("posts.tagop.affectsNone"))+"</div>"+
   (o.pv.samples||[]).map(function(s){return'<div class="grp tgpv"><div class="li"><small class="tgb">'+imesc(s.before)+'</small></div><div class="li"><small class="tga">'+imesc(s.after)+"</small></div></div>"}).join("")}
 var act=o.job?'<button data-tgox="1">'+t("common.done")+"</button>":o.pv&&o.pv.affected?'<button data-tgogo="1"'+(o.busy?" disabled":"")+">"+t(o.busy?"posts.tagop.running":o.op==="rename"?"posts.tagop.doRename":"posts.tagop.doDelete")+"</button>":'<button data-tgopv="1"'+(o.busy?" disabled":"")+">"+t("posts.tagop.check")+"</button>";
 layer("tgo",'<section class="glass sheet l3s" role="dialog" aria-modal="true" aria-label="'+t(o.op==="rename"?"posts.tagop.rename":"posts.tagop.delete")+'"><header><button data-tgox="1" style="color:inherit">'+t("common.cancel")+"</button><b>"+t(o.op==="rename"?"posts.tagop.renameT":"posts.tagop.deleteT",{tag:"#"+imesc(o.tag)})+"</b>"+act+'</header><div class="sxg">'+body+'<div class="gn">'+t("posts.tagop.note")+'</div><div class="gn err" role="alert">'+(o.err?errText(o.err):"")+"</div></div></section>")}
function tgoread(){var ip=$("tgto");if(ip&&TGO)TGO.to=ip.value.trim().replace(/^#/,"")}
function tgopv(){var o=TGO;tgoread();o.err=null;o.busy=true;tgodraw();API.b6.tags.preview({op:o.op,tag:o.tag,to:o.to,mode:o.mode}).then(function(r){o.busy=false;o.pv=r;tgodraw()},function(e){o.busy=false;o.err=e;o.pv=null;tgodraw()})}
function tgofin(j){var o=TGO;if(o){o.busy=false;o.job=j;tgodraw()}TG.key=null;PS.key=null;TGJ.at=0;TGJ.items=j.state==="running"?[j]:[];if(S.g===2)draw(true);if(j.state==="done")toast(t("posts.tagop.done",{n:j.changed||0}))}
function tgogo(){var o=TGO;o.busy=true;o.err=null;tgodraw();API.b6.tags.run({op:o.op,tag:o.tag,to:o.to,mode:o.mode}).then(function(r){tgofin(r.job)},function(e){o.busy=false;o.err=e;tgodraw();if(e.code==="tag_job_running"){TGJ.at=0;tgjobs()}})}
function tgresume(id){toast(t("posts.tagop.running"));API.b6.tags.resume(id).then(function(r){tgofin(r.job)},function(e){toast(errText(e))})}
/*@@seg:ibsys*/
/* ---- 收件箱的系统通知（type: system，例如 Webhook 被自动停用）：没有发送者和动态，点了去对应的设置页 ---- */
function ibsys(n){var s=n.system||{};if(/^album_/.test(s.kind||"")&&window.itInbox)return itInbox(s);return s.kind==="webhook_disabled"?t("inbox.system.webhook_disabled",{title:imesc(s.title||"")}):t("inbox.system.generic")}
function ibsysgo(n){var s=n.system||{};if(/^album_/.test(s.kind||"")&&window.itInboxGo){itInboxGo(s);return}shut();if(s.kind==="webhook_disabled")hkload().then(function(){sxmk();settingsPage(s.ref&&hkfind(s.ref)?["hook-"+s.ref]:["hooks"])},function(){settingsPage(["hooks"])});else settingsPage(["acct"])}   /* 先取 webhook 列表，页面才有这一项 */
