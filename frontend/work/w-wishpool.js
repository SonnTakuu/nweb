/* ---- T-373 许愿池：系统通知里的「天使赞助」卡片（接口约定 §3.1／§5；原型 t373，产品决定）----
   收件箱 system 通知 kind=wishpool：title 是整句中文（后端存好），点开 → 池详情＋赞助表单（ref 冒号前是池号）。
   后端：GET /api/wishpool/pools/:id、POST /api/wishpool/pools/:id/sponsorships { yen, coupons, clientId }。认人由后端按会话，前端只照 pool.can.sponsor 显示。 */
var WP={id:0,pool:null,err:null,busy:false,cid:"",yen:"",cps:""};
function wpYen(n){return"\u00a5"+new Intl.NumberFormat(LOC()).format(n||0)}
function wpEid(){return"wp"+Date.now().toString(36)+Math.random().toString(36).slice(2,10)}
function wpPct(a,b){return b?Math.min(100,Math.round(a/b*100)):0}
function wpOpen(id){WP={id:id,pool:null,err:null,busy:false,cid:wpEid(),yen:"",cps:""};
 layer("wp",'<section class="glass sheet l3s wpsheet" role="dialog" aria-modal="true" aria-label="'+mdesc(t("wp.title"))+'"><header><button type="button" data-l3x="wp" style="color:inherit">'+t("common.close")+"</button><b>"+t("wp.title")+'</b><span></span></header><div class="wpb"></div></section>');
 wpPaint();wpLoad()}
function wpLoad(){var id=WP.id;WP.err=null;
 areq("GET","/api/wishpool/pools/"+id,undefined,{quiet:true}).then(function(r){if(WP.id!==id)return;WP.pool=r.pool;wpPaint()},function(e){if(WP.id!==id)return;WP.err=e;wpPaint()})}
function wpLeft(p){return Math.max(0,p.yenTarget-p.yenRaised)}
function wpNote(p){var y=+WP.yen||0,left=wpLeft(p);return y>left?t("wp.cut",{n:wpYen(left)}):t("wp.note")}
function wpPaint(){var el=document.querySelector("#wp .wpb");if(!el)return;var p=WP.pool;
 if(!p){el.innerHTML=WP.err?'<div class="empty">'+IC.cloud+"<b>"+t("err.loadFail")+"</b><span>"+errText(WP.err)+'</span><button type="button" class="glass cap txt press" data-wpretry="1">'+t("common.retry")+"</button></div>":'<div class="empty pload">'+SPIN+"<span>"+t("common.loading")+"</span></div>";
  var rb=el.querySelector("[data-wpretry]");if(rb)rb.onclick=function(){WP.err=null;wpPaint();wpLoad()};return}
 var me=meU(),mid=me?String(me.id):"",mine=(p.sponsorships||[]).filter(function(s){return s.sponsor&&String(s.sponsor.sub)===mid}),
  left=wpLeft(p),names=(p.cowishers||[]).map(function(u){return imesc(u.displayName)}).join(" · "),
  h='<div class="wpcard"><div class="wptp"><span>'+t("wp.wisherOf",{who:imesc(p.wisher&&p.wisher.displayName||"")})+(names?" · "+t("wp.with",{names:names}):"")+'</span><span class="wpchip'+(p.status==="open"?" ac":" ok")+'">'+t("wp.st."+p.status)+"</span></div><h2>"+imesc(p.name)+"</h2>"+(p.desc?"<p>"+imesc(p.desc)+"</p>":"")+
  '<div class="wpkv"><span>'+t("wp.raised")+"</span><b>"+wpYen(p.yenRaised)+" \uff0f "+t("wp.about",{n:wpYen(p.yenTarget)})+'</b></div><div class="wpbar"><i style="width:'+wpPct(p.yenRaised,p.yenTarget)+'%"></i></div>'+
  '<div class="wpkv"><span>'+t("wp.price")+"</span><b>"+t("wp.coupons",{n:p.priceCoupons||0})+"</b></div></div>";
 if(p.status==="used"&&mine.length)h+='<div class="wpnote warn">'+t("wp.pay",{who:imesc(p.wisher.displayName),yen:wpYen(mine.reduce(function(a,s){return a+s.yenAccepted},0))})+"</div>";
 h+='<p class="gt">'+t("wp.mine")+'</p><div class="grp">'+(mine.length?mine.map(function(s){return'<div class="li"><span>'+wpYen(s.yenAccepted)+(s.yenOffered>s.yenAccepted?" <small>"+t("wp.cutRow",{y:wpYen(s.yenOffered)})+"</small>":"")+"</span><small>"+IC.lock.replace('class="ic"','class="ic wpic"')+" "+t("wp.priceRow",{n:s.coupons})+"</small></div>"}).join(""):'<div class="li"><small>'+t("wp.none")+"</small></div>")+"</div>";
 if(p.can&&p.can.sponsor)h+='<p class="gt">'+t(mine.length?"wp.formMore":"wp.form",{n:wpYen(left)})+'</p><div class="grp"><label class="li sxin"><span class="sxt">'+t("wp.yen")+'</span><span class="wpin"><input data-wpin="yen" inputmode="numeric" autocomplete="off" placeholder="2000" value="'+imesc(WP.yen)+'" aria-label="'+mdesc(t("wp.yen"))+'"><span class="wpunit">'+t("wp.unitYen")+'</span></span></label>'+
  '<label class="li sxin"><span class="sxt">'+t("wp.priceIn")+'</span><span class="wpin"><input data-wpin="cps" inputmode="numeric" autocomplete="off" placeholder="50" value="'+imesc(WP.cps)+'" aria-label="'+mdesc(t("wp.priceIn"))+'"><span class="wpunit">'+t("wp.unitCoupons")+'</span></span></label></div><p class="gn" id="wpnote">'+wpNote(p)+'</p><div class="wprow"><button type="button" class="wppri cap txt press" data-wpsub="1" disabled>'+IC.spark+"<span>"+t("wp.submit")+"</span></button></div>";
 else if(p.status==="open")h+='<div class="wpnote">'+t("wp.noSponsor")+"</div>";
 else h+='<div class="wpnote ok">'+t(p.status==="funded"?"wp.funded":p.status==="redeemed"?"wp.redeemed":"wp.used",{who:imesc(p.wisher&&p.wisher.displayName||"")})+"</div>";
 el.innerHTML=h;glassUp();
 var sub=el.querySelector("[data-wpsub]");if(!sub)return;
 var sync=function(){sub.disabled=!(+WP.yen>0&&+WP.cps>0)};sync();
 [].forEach.call(el.querySelectorAll("[data-wpin]"),function(ip){ip.oninput=function(){var v=ip.value.replace(/\D/g,"");if(v!==ip.value)ip.value=v;WP[ip.dataset.wpin]=v;var n=$("wpnote");if(n)n.textContent=wpNote(p);sync()}});
 sub.onclick=wpAsk}
/* 提交前的确认：写明提交后不能撤回、不能改（产品决定） */
function wpAsk(){var p=WP.pool;if(!p||WP.busy)return;var y=+WP.yen,c=+WP.cps,left=wpLeft(p),rec=Math.min(y,left);
 layer("wpc",'<section class="glass alert wpalert" role="alertdialog" aria-modal="true"><b>'+t("wp.askT")+"</b><p>"+imesc(wpYen(rec)+(rec<y?t("wp.askCut",{y:wpYen(y)}):"")+"\n"+t("wp.askPrice",{n:c})+"\n"+t("wp.final"))+'</p><div><button type="button" data-l3x="wpc">'+t("common.cancel")+'</button><button type="button" class="wpok" data-wpgo="1">'+t("wp.askOk")+"</button></div></section>");
 var go=document.querySelector("#wpc [data-wpgo]");if(go)go.onclick=wpGo}
function wpGo(){var p=WP.pool,id=WP.id;if(!p||WP.busy)return;var y=+WP.yen,go=document.querySelector("#wpc [data-wpgo]");
 WP.busy=true;if(go){go.disabled=true;go.innerHTML=SPIN}
 areq("POST","/api/wishpool/pools/"+id+"/sponsorships",{yen:y,coupons:+WP.cps,clientId:WP.cid}).then(function(r){WP.busy=false;unlayer("wpc");if(WP.id!==id)return;
   var s=r.sponsorship;WP.pool=r.pool;WP.yen="";WP.cps="";WP.cid=wpEid();wpPaint();
   toast(r.pool.status!=="open"?t("wp.doneFunded"):s.yenAccepted<y?t("wp.doneCut",{n:wpYen(s.yenAccepted),y:wpYen(y)}):t("wp.done",{n:wpYen(s.yenAccepted)}))},
  function(e){WP.busy=false;unlayer("wpc");toast(errText(e));if(WP.id===id&&e&&e.status>=400&&e.status<500)wpLoad()})}
/* ---- 接到现有收件箱：kind=wishpool 显示整句 title，点开进卡片 ---- */
(function(){var ib=ibsys,ibg=ibsysgo;
 ibsys=function(n){var s=n.system||{};return s.kind==="wishpool"?imesc(s.title||""):ib(n)};
 ibsysgo=function(n){var s=n.system||{};if(s.kind==="wishpool"){var m=/^(\d+):/.exec(s.ref||"");shut();if(m)wpOpen(+m[1]);return}return ibg(n)};
 /* 聊天「系统通知」会话里的卡片：按钮地址 /wishpool/<池号> → 同一张天使赞助卡片 */
 var ic=imcard;
 imcard=function(mid){var m=imfm(CH.cur,mid),a=m&&m.card&&m.card.action,w=a&&/^\/wishpool\/(\d+)$/.exec(a.url||"");if(w){wpOpen(+w[1]);return}return ic(mid)}})();
