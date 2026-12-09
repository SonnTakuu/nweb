/*@@seg:t369*/
/* ---- T-369 我的资料／家族成员代填／族谱／首次登录选动物／绑定我的人脸（方案 handover/T-369/plan.md，原型 p1～p8）----
   做在设置框架里：设置 › 账户 › 我的资料、族谱；设置 › 管理 › 家族成员（管理员）。页面都是 SXP 的一项（pf-<用户号>、family、tree）。
   后端（T-369 后端卡）：GET/PATCH /api/people-graph/profile/:userId|me、GET /api/people-graph/family-tree、
   /api/people-graph（人、线、人脸）、/persons、/edges、/persons/:id/faces、/unplaced；头像图用 /api/attachments 上传、/api/posts/att/:id 读。
   组件：ui.list-row（.li 行）、ui.card（.sxhc）、ui.capsule（含 disabled 参数）、ui.banner（.offb）、ui.form-field（k:"in" 行）、
   ui.picker（pxSheet 面板）、ui.empty-state（.empty）、ui.avatar（含 animal 参数，素材库 web/avatar.css）。 */
var T9I={user:{{I:user}},users:{{I:users}},plus:{{I:plus}},image:{{I:image}},upload:{{I:upload}},pencil:{{I:pencil}},smile:{{I:smile}},check:{{I:check}}};
var T9={prof:{},graph:null,ids:{},fam:null,tree:null,started:{},sel:null,gate:null,justIn:false,face:null,rel:null};
var PFZ=["rat","ox","tiger","rabbit","dragon","snake","horse","goat","monkey","rooster","dog","pig"],PFC=["bear","cat","panda","fox","penguin","deer","whale","koala"];
function pfAn(a){return a?String(a).replace(/^animal\./,""):""}
function pfAnName(a){a=pfAn(a);return a?t("pf.an."+a):""}
function pfAv(d,size){var an=pfAn(d&&d.animal),st=' style="--dq-av:'+size+'px"',nm=imesc(d&&d.name||"");
 if(d&&d.avatar&&d.avatar.imageId)return'<span class="dq-av"'+(an?' data-animal="'+an+'"':"")+st+' role="img" aria-label="'+nm+'"><img alt="" src="/api/posts/att/'+encodeURIComponent(d.avatar.imageId)+'?thumbnail=true"></span>';
 if(an)return'<span class="dq-av" data-animal="'+an+'"'+st+' role="img" aria-label="'+nm+'"></span>';
 return'<span class="dq-av" data-empty="1"'+st+' role="img" aria-label="'+nm+'">'+imesc(String(d&&d.name||"?").charAt(0))+"</span>"}
document.addEventListener("error",function(e){var g=e.target;if(g&&g.tagName==="IMG"&&g.parentNode&&g.parentNode.classList&&g.parentNode.classList.contains("dq-av"))g.remove()},true);
function pfMe(){var m=meU();return m?m.id:null}
function pfRedraw(){if($("sx")){sxmk();sxdraw(0)}}
function pfLoad(uid){return Promise.all([areq("GET","/api/people-graph/profile/"+uid,undefined,{quiet:true}),areq("GET","/api/people-graph",undefined,{quiet:true})]).then(function(r){T9.prof[uid]=r[0].profile;T9.graph=r[1];return true},function(e){toast(errText(e));return false})}
function pfSave(uid,body){return areq("PATCH","/api/people-graph/profile/"+uid,body,{quiet:true}).then(function(r){T9.prof[uid]=r.profile;T9.tree=null;T9.fam=null;var m=meU();if(m&&m.id===uid&&r.profile.name)m.dn=r.profile.name;return r.profile},function(e){toast(t("pf.saveFail"));throw e})}
function pfBirthShow(v){return v?(/^--/.test(v)?v.slice(2):v):""}
function pfBirthParse(s){s=String(s||"").trim();if(!s)return{v:null};var m=/^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s);if(m)return{v:m[1]+"-"+("0"+m[2]).slice(-2)+"-"+("0"+m[3]).slice(-2)};
 m=/^(\d{1,2})[-\/\u6708](\d{1,2})\u65e5?$/.exec(s);if(m)return{v:"--"+("0"+m[1]).slice(-2)+"-"+("0"+m[2]).slice(-2)};return{bad:1}}
function pfRow(act,uid,label,val,extra){return{k:"raw",h:function(){return'<button class="li" data-pfa="'+act+'" data-u="'+uid+'"'+(extra||"")+'><span class="sxt">'+label+"</span>"+(val?"<small>"+val+"</small>":"")+CHV.replace('class="ic','class="ic sxc')+"</button>"}}}
/* 这个人在人物图里的关系行：配偶、父亲、母亲、孩子 */
function pfRels(pid){var G=T9.graph,out=[];if(!G||pid==null)return out;var N={};G.nodes.forEach(function(n){N[n.id]=n});
 G.edges.forEach(function(e){if(e.ended)return;var o,k;
  if(e.kind==="partner"&&(e.fromId===pid||e.toId===pid)){o=N[e.fromId===pid?e.toId:e.fromId];k="spouse"}
  else if(e.kind==="parent"&&e.toId===pid){o=N[e.fromId];k=e.role==="father"?"father":e.role==="mother"?"mother":"parent"}
  else if(e.kind==="parent"&&e.fromId===pid){o=N[e.toId];k="child"}
  if(o)out.push({edge:e,node:o,k:k})});return out}
function pfPage(uid){var me=pfMe(),self=me===uid,d=T9.prof[uid],up=self?"acct":isAdmin()?"family":"tree",nm=d?d.name:"";
 var P={t:self?t("pf.title"):nm,up:up,load:function(){return pfLoad(uid)},g:[]};
 if(!d){P.hdr=function(){return'<div class="pmore">'+SPIN+'</div>'};return P}
 var can=!!d.canEdit,empty=!d.animal&&!d.birthDate&&!(d.avatar&&d.avatar.imageId);
 P.hdr=function(){var h="";
  if(!self&&can)h+='<div class="offb t369bn" role="note"><i>'+T9I.users+"</i><div><b>"+t("pf.banner",{name:imesc(nm)})+"</b><small>"+t("pf.banner.sub",{name:imesc(nm)})+"</small></div></div>";
  h+='<div class="sxhc t369hc">'+pfAv(d,72)+"<b>"+imesc(nm)+"</b><p>"+t("pf.animal.sub",{name:d.animal?pfAnName(d.animal):t("pf.animal.none")})+"</p></div>";
  if(empty&&can&&!T9.started[uid])h+='<div class="empty t369em">'+T9I.smile+"<b>"+t("pf.empty.t")+"</b><span>"+(self?t("pf.empty.s"):t("pf.empty.sOther",{name:imesc(nm)}))+'</span><button class="glass cap txt press" data-icon data-pfa="start" data-u="'+uid+'">'+T9I.pencil+t("pf.empty.go")+"</button></div>";
  return h};
 var showForm=!(empty&&can&&!T9.started[uid]);
 if(showForm){
  var basic=[];
  basic.push(can?{k:"in",t:t("pf.name"),ph:t("pf.name"),get:function(){return nm},set:function(){},commit:function(v){v=String(v).trim();if(!v||v===nm){pfRedraw();return}pfSave(uid,{name:v}).then(pfRedraw,pfRedraw)}}:{k:"ro",t:t("pf.name"),v:imesc(nm)});
  basic.push(can?pfRow("avatar",uid,t("pf.avatar"),d.avatar&&d.avatar.imageId?t("pf.avatar.set"):t("pf.avatar.none")):{k:"ro",t:t("pf.avatar"),v:d.avatar&&d.avatar.imageId?t("pf.avatar.set"):t("pf.avatar.none")});
  basic.push(can?pfRow("animal",uid,t("pf.animal"),d.animal?pfAnName(d.animal):t("pf.animal.none")):{k:"ro",t:t("pf.animal"),v:d.animal?pfAnName(d.animal):t("pf.animal.none")});
  basic.push(can?{k:"in",t:t("pf.birthday"),ph:t("pf.birthday.empty"),nocap:1,get:function(){return pfBirthShow(d.birthDate)},set:function(){},commit:function(v){var p=pfBirthParse(v);if(p.bad){toast(t("pf.birthday.bad"));pfRedraw();return}if((p.v||null)===(d.birthDate||null)){pfRedraw();return}pfSave(uid,{birthDate:p.v}).then(pfRedraw,pfRedraw)}}:{k:"ro",t:t("pf.birthday"),v:d.birthDate?pfBirthShow(d.birthDate):t("pf.birthday.empty")});
  P.g.push({r:basic,n:can&&!d.birthDate?t("pf.birthday.note"):""});
  var rels=pfRels(d.personId),rr=rels.map(function(x){var lab=imesc(x.node.name),ty=t("pf.rel."+x.k);return{k:"raw",h:function(){return'<button class="li" data-pfa="rel" data-u="'+uid+'" data-e="'+x.edge.id+'" data-n="'+x.node.id+'"><span class="sxt">'+lab+"</span><small>"+ty+"</small>"+CHV.replace('class="ic','class="ic sxc')+"</button>"}}});
  if(can)rr.push({k:"raw",h:function(){return'<button class="li" data-pfa="addrel" data-u="'+uid+'"><span class="sxt" data-icon>'+T9I.plus+t("pf.rel.add")+"</span>"+CHV.replace('class="ic','class="ic sxc')+"</button>"}});
  if(rr.length)P.g.push({t:t("pf.rel"),r:rr});
  if(can){var bound=PFfaceOf(d);P.g.push({t:self?t("pf.face.title"):t("pf.face.titleOther",{name:imesc(nm)}),r:[{k:"raw",h:function(){return'<button class="li" data-pfa="face" data-u="'+uid+'"><span class="sxt">'+(self?t("pf.face.row"):t("pf.face.rowOther",{name:imesc(nm)}))+"</span>"+(bound?'<span class="dq-av t369th" style="--dq-av:36px"><img alt="" src="'+imesc(bound.thumbUrl)+'"></span><small>'+t("pf.face.bound")+"</small>":"<small>"+t("pf.face.unbound")+"</small>")+CHV.replace('class="ic','class="ic sxc')+"</button>"}}],n:self?t("pf.face.note"):t("pf.face.noteOther",{name:imesc(nm)})})}
  if(!can)P.g.push({r:[],n:t("pf.ro.note",{name:imesc(nm)})})}
 return P}
function PFfaceOf(d){var G=T9.graph;if(!G||d.personId==null)return null;var n=G.nodes.filter(function(x){return x.id===d.personId})[0];return n&&n.faces&&n.faces[0]||null}
/* 家族成员（管理员）：全家一行一人，没填完的标「待完善」，点人进代填页 */
function pfFamPage(){return{t:t("pf.fam.title"),up:"admin",admin:1,load:function(){return areq("GET","/api/admin/users",undefined,{quiet:true}).then(function(r){var L=r.items||[];return Promise.all(L.map(function(u){return areq("GET","/api/people-graph/profile/"+u.id,undefined,{quiet:true}).then(function(p){u.animal=p.profile.animal;u.birthday=p.profile.birthDate;u.avatar=p.profile.avatar;T9.prof[u.id]=p.profile;return u},function(e){if(e&&e.status===404)return null;throw e})})).then(function(R){L=R.filter(Boolean);T9.fam=L;L.forEach(function(u){T9.ids[u.id]=1});return true})},function(e){toast(errText(e));return false})},
 g:[{r:[{k:"go",t:t("pf.tree.title"),to:"tree"}]},{r:!T9.fam?[]:T9.fam.map(function(u){var todo=!u.animal||!u.birthday;return{k:"raw",h:function(){return'<button class="li t369mem" data-pfa="open" data-u="'+u.id+'">'+pfAv({animal:u.animal,avatar:u.avatar,name:u.displayName},40)+'<span class="sxt"><b>'+imesc(u.displayName)+"</b><small>@"+imesc(u.username)+(u.animal?" · "+pfAnName(u.animal):"")+"</small></span>"+(todo?'<span class="sxbd">'+t("pf.fam.todo")+"</span>":"")+CHV.replace('class="ic','class="ic sxc')+"</button>"}}})}]}}
/* 族谱：左我这边、右配偶那边；祖父母分父亲那边／母亲那边，再到父母、我们 */
function pfCell(c,title,anchor,role){if(c)return'<button class="cap txt press t369c" data-icon data-pfa="person" data-p="'+c.personId+'"'+(c.userId!=null?' data-u="'+c.userId+'"':"")+">"+T9I.user+"<span>"+imesc(c.name)+(c.animal?" · "+pfAnName(c.animal):"")+"</span></button>";
 return'<button class="cap txt press t369c add" data-icon data-pfa="addslot" data-a="'+(anchor==null?"":anchor)+'" data-r="'+role+'" data-w="'+imesc(title)+'">'+T9I.users+"<span>"+t("pf.add",{who:imesc(title)})+"</span></button>"}
function pfTreePage(){return{t:t("pf.tree.title"),up:"acct",load:function(){return areq("GET","/api/people-graph/family-tree",undefined,{quiet:true}).then(function(r){T9.tree=r;return true},function(e){toast(errText(e));return false})},g:[],
 hdr:function(){var T=T9.tree;if(!T)return'<div class="pmore">'+SPIN+"</div>";
  var Me=T.me,Sp=T.spouse,M=T.sides.mine,S=T.sides.spouse;
  var any=[M.father,M.mother,M.paternal.grandfather,M.paternal.grandmother,M.maternal.grandfather,M.maternal.grandmother,Sp].some(Boolean);
  if(!Me||!any)return'<div class="t369tree"><div class="empty t369em">'+T9I.users+"<b>"+t("pf.tree.only")+"</b><span>"+t("pf.tree.onlyS")+"</span>"+(Me?'<div class="t369one">'+pfCell(Me,"",null,"")+"</div>":"")+(Me?'<button class="glass cap txt press" data-icon data-pfa="addrel" data-u="'+Me.userId+'">'+T9I.plus+t("pf.rel.add")+"</button>":"")+"</div></div>";
  var sn=Sp?Sp.name:t("pf.t.spouse"),of=function(k){return t("pf.of",{name:imesc(sn),rel:t("pf.t."+k)})};
  function row(lt,rt,la,ra,lr,rr,al,ar){return'<div class="t369r">'+pfCell(la,lt,al,lr)+(Sp||rt?pfCell(ra,rt,ar,rr):"")+"</div>"}
  var ma=M.father&&M.father.personId,mm=M.mother&&M.mother.personId,sa=S.father&&S.father.personId,sm=S.mother&&S.mother.personId;
  var h='<div class="t369tree"><div class="t369r t369col"><b>'+t("pf.tree.mine")+"</b><b>"+(Sp?t("pf.tree.side",{name:imesc(sn)}):t("pf.t.spouse"))+"</b></div>";
  h+='<div class="gt">'+t("pf.tree.gpP")+"</div>"+row(t("pf.t.gf"),of("gf"),M.paternal.grandfather,S.paternal.grandfather,"father","father",ma,sa)+row(t("pf.t.gm"),of("gm"),M.paternal.grandmother,S.paternal.grandmother,"mother","mother",ma,sa);
  h+='<div class="gt">'+t("pf.tree.gpM")+"</div>"+row(t("pf.t.mgf"),of("mgf"),M.maternal.grandfather,S.maternal.grandfather,"father","father",mm,sm)+row(t("pf.t.mgm"),of("mgm"),M.maternal.grandmother,S.maternal.grandmother,"mother","mother",mm,sm);
  h+='<div class="gt">'+t("pf.tree.parents")+"</div>"+row(t("pf.t.father"),of("father"),M.father,S.father,"father","father",Me.personId,Sp&&Sp.personId)+row(t("pf.t.mother"),of("mother"),M.mother,S.mother,"mother","mother",Me.personId,Sp&&Sp.personId);
  h+='<div class="gt">'+t("pf.tree.us")+'</div><div class="t369r">'+pfCell(Me,"",null,"")+(Sp?pfCell(Sp,"",null,""):pfCell(null,t("pf.t.spouse"),Me.personId,"partner"))+"</div>";
  return h+'<div class="gn">'+t("pf.tree.note")+"</div></div>"}}}
function t369Sx(P){var me=pfMe();if(me==null||!familyOn())return;T9.ids[me]=1;Object.keys(T9.ids).forEach(function(i){P["pf-"+i]=pfPage(+i)});
 P.tree=pfTreePage();if(P.acct)P.acct.g.unshift({r:[{k:"go",t:t("pf.title"),to:"pf-"+me},{k:"go",t:t("pf.tree.title"),to:"tree"}]});
 if(isAdmin()){P.family=pfFamPage();if(P.admin)P.admin.g.unshift({r:[{k:"go",t:t("pf.fam.title"),to:"family"}]})}}
/* ---- 面板（ui.picker）：动物、头像、关系、人脸 ---- */
function pfShut(){pxShClose();T9.sel=null}
function pfAnimalGrid(cur,act){var one=function(n){var on=pfAn(cur)===n;return'<button class="cap txt press t369an" data-pfa="'+act+'" data-an="animal.'+n+'" aria-pressed="'+on+'"><span class="dq-av" data-animal="'+n+'" style="--dq-av:30px" aria-hidden="true"></span><span>'+pfAnName(n)+"</span></button>"};
 return'<div class="gt">'+t("pf.pick.zodiac")+'</div><div class="t369ang">'+PFZ.map(one).join("")+'</div><div class="gt">'+t("pf.pick.common")+'</div><div class="t369ang">'+PFC.map(one).join("")+"</div>"}
function pfUpload(cb){var i=document.createElement("input");i.type="file";i.accept="image/*";i.onchange=function(){var f=i.files&&i.files[0];if(!f)return;var u=API.posts.upload(f,function(){});u.p.then(function(a){cb({imageId:String(a.id||a.uid||a.name)})},function(){toast(t("pf.saveFail"))})};i.click()}
function pfAct(a,d){var uid=d.u!=null?+d.u:null,P=uid!=null?T9.prof[uid]:null;
 if(a==="start"){T9.started[uid]=true;pfRedraw();return}
 if(a==="open"){T9.ids[uid]=1;sxmk();sxgo(sxchain("pf-"+uid),1);return}
 if(a==="animal"){T9.sel=uid;pxSheet(t("pf.animal"),'<div class="t369pk">'+pfAnimalGrid(P&&P.animal,"setan")+"</div>");return}
 if(a==="setan"){var id=T9.sel;if(id==null)return;pfSave(id,{animal:d.an}).then(function(){pfShut();pfRedraw()},noop);return}
 if(a==="avatar"){T9.sel=uid;pxSheet(t("pf.avatar"),'<div class="grp"><button class="li" data-pfa="avup"><span class="sxt" data-icon>'+T9I.upload+t("pf.avatar.up")+"</span></button>"+(P&&P.avatar?'<button class="li" data-pfa="avrm"><span class="sxt red">'+t("pf.avatar.rm")+"</span></button>":"")+"</div>");return}
 if(a==="avup"){var id1=T9.sel;if(id1==null)return;pfUpload(function(av){pfSave(id1,{avatar:av}).then(function(){pfShut();pfRedraw()},noop)});return}
 if(a==="avrm"){var id2=T9.sel;if(id2==null)return;pfSave(id2,{avatar:null}).then(function(){pfShut();pfRedraw()},noop);return}
 if(a==="rel"){var P1=T9.prof[uid],nodeId=+d.n,eid=+d.e,rl=pfRels(P1.personId).filter(function(x){return x.edge.id===eid})[0];if(!rl)return;T9.rel={uid:uid,eid:eid};
  pxSheet(imesc(rl.node.name),'<div class="grp"><div class="li"><span class="sxt">'+t("pf.rel."+rl.k)+"</span></div>"+(rl.node.userId!=null?'<button class="li" data-pfa="open" data-u="'+rl.node.userId+'"><span class="sxt">'+t("pf.card.view")+"</span></button>":"")+(P1.canEdit?'<button class="li" data-pfa="relrm"><span class="sxt red">'+t("pf.rel.rm")+"</span></button>":"")+"</div>");return}
 if(a==="relrm"){var R=T9.rel;if(!R)return;areq("DELETE","/api/people-graph/edges/"+R.eid,undefined,{quiet:true}).then(function(){pfShut();T9.tree=null;return pfLoad(R.uid)}).then(pfRedraw,function(){toast(t("pf.saveFail"))});return}
 if(a==="addrel"){var P2=T9.prof[uid],pid=P2?P2.personId:(T9.tree&&T9.tree.me&&T9.tree.me.personId);pfRelSheet(pid,null,t("pf.rel.add"));return}
 if(a==="addslot"){if(!isAdmin()){toast(t("pf.add.askAdmin"));return}pfRelSheet(d.a===""?null:+d.a,d.r,t("pf.add",{who:d.w}));return}
 if(a==="person"){var c=pfFindCell(+d.p);if(!c)return;pxSheet(imesc(c.name),'<div class="t369card">'+pfAv(c,64)+"<b>"+imesc(c.name)+"</b><small>"+(c.animal?pfAnName(c.animal):"")+"</small></div>"+(c.userId!=null?'<div class="grp"><button class="li" data-pfa="open" data-u="'+c.userId+'" data-close="1"><span class="sxt">'+t("pf.card.view")+"</span></button></div>":""));return}
 if(a==="relpick"){pfRelDo(d);return}
 if(a==="relnew"){pfRelDo({new:1});return}
 if(a==="face"){pfFaceSheet(uid);return}
 if(a==="faceset"){pfFaceBind(d.f);return}
 if(a==="facerm"){pfFaceUnbind(d.f);return}
 if(a==="facegoset"){pfShut();if(typeof unlock==="function")unlock();return}}
document.addEventListener("click",function(e){var b=e.target.closest&&e.target.closest("[data-pfa]");if(!b)return;if(b.disabled)return;e.preventDefault();var a=b.dataset.pfa,d=b.dataset;if(d.close)pxShClose();pfAct(a,d)});
function pfFindCell(pid){var T=T9.tree;if(!T)return null;var all=[T.me,T.spouse],s=function(x){all.push(x.father,x.mother,x.paternal.grandfather,x.paternal.grandmother,x.maternal.grandfather,x.maternal.grandmother)};s(T.sides.mine);s(T.sides.spouse);return all.filter(function(c){return c&&c.personId===pid})[0]||null}
/* 添加关系：anchor 是被连的那个人（personId）；role 为 father／mother／partner，没给就让他先选 */
function pfRelSheet(anchor,role,title){if(anchor==null){toast(t("pf.saveFail"));return}T9.rel={anchor:anchor,role:role,title:title};
 var sh=pxSheet(title,'<div class="pmore">'+SPIN+"</div>");
 areq("GET","/api/people-graph/unplaced",undefined,{quiet:true}).then(function(u){return u},function(){return{accounts:[],people:[]}}).then(function(u){var G=T9.graph||{nodes:[]},ex={};
  var kinds=role?'':'<div class="t369kinds">'+["partner","father","mother"].map(function(k,i){return'<button class="cap txt press t369kind" data-pfa="relkind" data-k="'+k+'" aria-pressed="'+(i===0)+'">'+t("pf.rel."+(k==="partner"?"spouse":k))+"</button>"}).join("")+"</div>";
  T9.rel.kind=role||"partner";
  var existing=G.nodes.filter(function(n){return n.id!==anchor&&n.scope==="family"}).map(function(n){return{pid:n.id,name:n.name}}),acc=(u.accounts||[]).map(function(a){return{uid:a.userId,name:a.name}});
  var rows=existing.map(function(x){return'<button class="li" data-pfa="relpick" data-pid="'+x.pid+'"><span class="sxt">'+imesc(x.name)+"</span></button>"}).concat(acc.map(function(x){return'<button class="li" data-pfa="relpick" data-uid="'+x.uid+'" data-nm="'+imesc(x.name)+'"><span class="sxt">'+imesc(x.name)+"</span></button>"}));
  var el=$("pxpl");if(!el)return;
  el.innerHTML=kinds+(rows.length?'<div class="gt">'+t("pf.add.pick")+'</div><div class="grp">'+rows.join("")+"</div>":"")+'<div class="gt">'+t("pf.add.new")+'</div><div class="grp"><label class="li sxin"><span class="sxt">'+t("pf.add.name")+'</span><input id="pfnn" autocomplete="off" maxlength="40"></label><button class="li" data-pfa="relnew"><span class="sxt" data-icon>'+T9I.plus+t("pf.add.go")+"</span></button></div>"})}
document.addEventListener("click",function(e){var b=e.target.closest&&e.target.closest("[data-pfa=relkind]");if(!b||!T9.rel)return;T9.rel.kind=b.dataset.k;[].forEach.call(b.parentNode.children,function(x){x.setAttribute("aria-pressed",x===b)})});
function pfRelDo(d){var R=T9.rel;if(!R||R.busy)return;R.busy=true;var kind=R.role||R.kind,a=R.anchor,p;
 function link(pid){var parent=kind==="father"||kind==="mother",b=parent?{kind:"parent",fromId:pid,toId:a,role:kind}:{kind:"partner",fromId:a,toId:pid};return areq("POST","/api/people-graph/edges",b,{quiet:true})}
 if(d.new){var nm=($("pfnn")&&$("pfnn").value||"").trim();if(!nm){R.busy=false;return}
  var parent=kind==="father"||kind==="mother";
  p=areq("POST","/api/people-graph/persons",{name:nm,scope:"family",edge:{kind:parent?"parent":"partner",personId:a,newNodeSide:parent?"from":"to",role:parent?kind:undefined}},{quiet:true})}
 else if(d.pid)p=link(+d.pid);
 else p=areq("PATCH","/api/people-graph/profile/"+d.uid,{name:d.nm},{quiet:true}).then(function(r){return link(r.profile.personId)});
 p.then(function(){pfShut();T9.tree=null;var me=pfMe();return Promise.all([pfLoad(me),areq("GET","/api/people-graph/family-tree",undefined,{quiet:true}).then(function(r){T9.tree=r},noop)])}).then(pfRedraw,function(){R.busy=false;toast(t("pf.saveFail"))})}
/* 绑定人脸：列「我自己」照片库里认出的人物，点一个＝这是他；管理员代填时列的仍是管理员自己的库 */
function pfFaceSheet(uid){T9.face={uid:uid};pxSheet(uid===pfMe()?t("pf.face.pickT"):t("pf.face.pickOther",{name:imesc(T9.prof[uid].name)}),'<div class="pmore">'+SPIN+"</div>");
 var d=T9.prof[uid],cur=PFfaceOf(d);
 areq("GET","/api/people-graph/unplaced",undefined,{quiet:true}).then(function(u){var el=$("pxpl");if(!el)return;var h="";
  if(cur)h+='<div class="grp"><div class="li"><span class="dq-av t369th" style="--dq-av:36px"><img alt="" src="'+imesc(cur.thumbUrl)+'"></span><span class="sxt">'+t("pf.face.bound")+'</span></div><button class="li" data-pfa="facerm" data-f="'+imesc(cur.immichPersonId)+'"><span class="sxt red">'+t("pf.face.rm")+"</span></button></div>";
  if(u.peopleStatus==="unavailable")h+='<div class="empty t369em">'+T9I.image+"<b>"+t("pf.face.noLib")+'</b><button class="glass cap txt press" data-icon data-pfa="facegoset">'+t("pf.face.goSet")+"</button></div>";
  else if(!(u.people||[]).length)h+='<div class="empty t369em">'+T9I.users+"<b>"+t("pf.face.empty")+"</b></div>";
  else h+='<div class="grp">'+u.people.map(function(p){return'<button class="li" data-pfa="faceset" data-f="'+imesc(p.immichPersonId)+'"><span class="dq-av t369th" style="--dq-av:36px"><img alt="" src="'+imesc(p.thumbUrl)+'"></span><span class="sxt">'+imesc(p.name)+"</span></button>"}).join("")+"</div>";
  el.innerHTML=h},function(e){var el=$("pxpl");if(el)el.innerHTML='<div class="empty t369em"><b>'+t("pf.saveFail")+"</b></div>"})}
function pfFaceBind(fid){var F=T9.face;if(!F||F.busy)return;F.busy=true;var uid=F.uid,d=T9.prof[uid],p;
 if(d.personId==null)p=areq("POST","/api/people-graph/persons",{name:d.name,scope:"family",userId:uid,immichPersonId:fid},{quiet:true});
 else{p=Promise.resolve();var old=PFfaceOf(d);if(old)p=areq("DELETE","/api/people-graph/persons/"+d.personId+"/faces/"+encodeURIComponent(old.immichPersonId),undefined,{quiet:true});p=p.then(function(){return areq("POST","/api/people-graph/persons/"+d.personId+"/faces",{immichPersonId:fid},{quiet:true})})}
 p.then(function(){pfShut();return pfLoad(uid)}).then(pfRedraw,function(e){F.busy=false;toast(e&&e.code==="immich_not_bound"?t("pf.face.noLib"):t("pf.saveFail"))})}
function pfFaceUnbind(fid){var F=T9.face;if(!F)return;var uid=F.uid,d=T9.prof[uid];areq("DELETE","/api/people-graph/persons/"+d.personId+"/faces/"+encodeURIComponent(fid),undefined,{quiet:true}).then(function(){pfShut();return pfLoad(uid)}).then(pfRedraw,function(){toast(t("pf.saveFail"))})}
/* ---- 首次登录必选动物（p8）：登录后（或已有成员没选过、下次打开）先进这一页，选了才能点「完成」 ---- */
function pfGate(){var me=meU();if(!familyOn()||!A_live()||!me||$("t369g"))return;
 areq("GET","/api/people-graph/profile/me",undefined,{quiet:true}).then(function(r){var p=r.profile;T9.prof[me.id]=p;if(p.animal||p.avatar&&p.avatar.imageId||SES.me!==me)return;pfGateShow(p)},noop)}
function A_live(){return typeof SES!=="undefined"&&!!SES.me&&!(typeof API!=="undefined"&&API.caps&&API.caps.demo)}
function pfGateShow(p){if($("t369g"))return;var g=document.createElement("div");g.id="t369g";g.className="t369g";g.setAttribute("data-c","FullScreenCover");g.setAttribute("data-open","");g.setAttribute("role","dialog");g.setAttribute("aria-modal","true");g.setAttribute("aria-labelledby","t369gt");T9.gate={sel:null,av:null,busy:false,p:p};
 var step=T9.justIn?'<div class="offb t369step" role="status"><div><b>'+t("pf.pick.step",{n:2,m:2})+"</b></div></div>":'<div class="offb t369step" role="status"><div><b>'+t("pf.pick.again")+"</b></div></div>";
 g.innerHTML='<div data-c="Toolbar" data-placement="top" class="t369gh"><h1 id="t369gt">'+t("pf.pick.title")+'</h1><button class="glass cap txt press" data-placement="trailing" data-icon id="t369ok" disabled aria-disabled="true">'+T9I.check+t("common.done")+"</button></div>"+'<div data-c="ScrollView" class="t369gs"><div class="t369gb">'+step+'<p class="gn">'+t("pf.pick.sub")+"</p>"+pfAnimalGrid(null,"gatesel")+'<div class="gt">'+t("pf.pick.own")+'</div><div class="grp"><button class="li" data-pfa="gateup"><span class="sxt" data-icon>'+T9I.image+t("pf.pick.upload")+'</span><small id="t369up"></small>'+CHV.replace('class="ic','class="ic sxc')+'</button></div><p class="gn" id="t369need">'+t("pf.pick.need")+"</p></div></div>";
 document.body.appendChild(g);glassUp()}
function pfGateSync(){var G=T9.gate,ok=$("t369ok");if(!G||!ok)return;var has=!!(G.sel||G.av);ok.disabled=!has||G.busy;ok.setAttribute("aria-disabled",String(ok.disabled));var n=$("t369need");if(n)n.hidden=has;
 [].forEach.call(document.querySelectorAll("#t369g .t369an"),function(b){b.setAttribute("aria-pressed",String(b.dataset.an===G.sel))});var u=$("t369up");if(u)u.textContent=G.av?t("pf.avatar.set"):""}
document.addEventListener("click",function(e){var G=T9.gate;if(!G)return;var b=e.target.closest&&e.target.closest("#t369g [data-pfa],#t369ok");if(!b)return;
 if(b.dataset.pfa==="gatesel"){e.stopImmediatePropagation();G.sel=b.dataset.an;pfGateSync();return}
 if(b.dataset.pfa==="gateup"){e.stopImmediatePropagation();pfUpload(function(av){G.av=av;pfGateSync()});return}
 if(b.id==="t369ok"&&!b.disabled){var me=pfMe(),body={};if(G.sel)body.animal=G.sel;if(G.av)body.avatar=G.av;G.busy=true;pfGateSync();
  pfSave(me,body).then(function(){var g=$("t369g");if(g)g.remove();T9.gate=null;T9.justIn=false;sxmk()},function(){G.busy=false;pfGateSync()})}},true);
/* 登录成功记一下（第 2 步），读完配置／账号后检查有没有选过动物 */
(function(){var s=API.auth.signin;API.auth.signin=function(){return s.apply(this,arguments).then(function(u){T9.justIn=true;return u})};
 var l=API.load;API.load=function(){return l.apply(this,arguments).then(function(r){setTimeout(pfGate,0);return r})}})();
setTimeout(function(){pfGate()},1500);

