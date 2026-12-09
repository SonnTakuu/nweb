/* NWEB 登录／首次欢迎页脚本（T-411，t_82fffbac）：自 nweb.tpl.html 抽出。构建时按 /*{{PAGE:login.js#段}}*/ 换回原位。 */
/*@@seg:main*/
/* ---- 首次启动（库里还没有任何用户）：建第一个管理员；平时：登录页。两页都盖住整个应用，文字跟浏览器语言（引导页上可以当场换）。
   与后端约定（原型里不真调）：GET /api/config 返回 needsSetup（没有任何用户时为 true，显示引导页而不是登录页）；
   POST /api/setup {username, displayName, password, lang} 建第一个管理员并登录；POST /api/auth/signin {username, password} 登录。
   公开注册默认关闭：登录页没有「注册」，账号只能由管理员添加。登录失败统一提示「用户名或密码不对」，不说是哪一项错。
   键盘弹起：聊天那套 visualViewport 处理会写 --kb（键盘高度），这里把它加进底部留白，提交按钮跟着上移。 */
var SU={un:"",dn:"",pw:"",pw2:"",lang:null,show:{},err:{}};
function upw(u){return u.pw||"nweb1234"}      /* 原型：假用户的密码都是 nweb1234；管理员添加的用户用当时填的初始密码 */
function terr(e){return e?(typeof e==="string"?t(e):t(e[0],e[1])):""}      /* 错误存成键（或 [键, 变量]），画的时候再翻译：换语言后错误也跟着换 */
function lgfield(k,lab,type,ac,val,err){err=terr(err);var pw=type==="password",sh=pw&&SU.show[k];
 return'<label class="lgl"><span>'+lab+'</span><input data-su="'+k+'" name="'+k+'" type="'+(pw&&!sh?"password":"text")+'" autocomplete="'+ac+'" autocapitalize="off" spellcheck="false" value="'+imesc(val||"")+'" aria-invalid="'+!!err+'" aria-describedby="lge-'+k+'">'+
  (pw?'<button type="button" class="eye" data-sueye="'+k+'" aria-label="'+(sh?t("admin.pwHide"):t("admin.pwShow"))+'" aria-pressed="'+!!sh+'">'+(sh?IC.eyeoff:IC.eye)+"</button>":"")+'</label><div class="lge" id="lge-'+k+'" role="alert">'+(err||"")+"</div>"}
function lghtml(){var E=SU.err,ns=API.auth.needsSetup();
 if(ns)return'<form class="lgf" id="suf" novalidate><div class="lgi">'+prodLogo()+"</div><h1>"+prodApp()+"</h1><p>"+t("setup.sub")+"</p>"+
   '<div class="lgg">'+lgfield("un",t("admin.f.un"),"text","username",SU.un,E.un)+"</div>"+'<div class="lgn">'+t("setup.unHint")+"</div>"+     /* 用户名单独成组，格式提示紧跟在它下面（以前排在「显示名」下面，像在说显示名） */
   '<div class="lgg">'+lgfield("dn",t("admin.f.dn"),"text","name",SU.dn,E.dn)+"</div>"+
   '<div class="lgg">'+lgfield("pw",t("login.password"),"password","new-password",SU.pw,E.pw)+lgfield("pw2",t("setup.pw2"),"password","new-password",SU.pw2,E.pw2)+"</div>"+
   '<div class="lgn">'+t("admin.pwHint")+"</div>"+
   '<div class="lgt">'+t("admin.f.lang")+'</div>'+segm({id:"sulang",aria:t("admin.f.lang"),opts:CFG.langs.map(function(l){return{k:{lang:LANGS[l].html,"data-sulang":l},t:LANGS[l].self,on:LANG===l}})})+
   '<div class="lge lgfail" id="lge-setup" role="alert">'+terr(E.form)+'</div><button class="lgb" type="submit"'+(SU.busy?" disabled":"")+">"+t(SU.busy?"setup.busy":"setup.go")+"</button></form>";
 return'<form class="lgf" id="lgf" novalidate><div class="lgi">'+prodLogo()+"</div><h1>"+prodApp()+"</h1><p>"+imesc(brandLoginText(t("login.sub")))+"</p>"+lgsso()+(lgpwhide()?'<div class="lge lgfail" id="lge-login" role="alert">'+terr(E.login)+'</div><button type="button" class="lgg2" data-lgpw="1">'+t("login.adminPw")+"</button>":'<div class="lgg">'+lgfield("lu",t("login.username"),"text","username",SU.lu,"")+lgfield("lp",t("login.password"),"password","current-password",SU.lp,"")+ 
   '</div><div class="lge lgfail" id="lge-login" role="alert">'+terr(E.login)+'</div><button class="lgb" type="submit"'+(SU.busy?" disabled":"")+">"+t(SU.busy?"login.busy":"login.signIn")+"</button>")+(gpub()?'<button type="button" class="lgg2" data-lgguest="1">'+t("login.guest")+"</button>":"")+"<small>"+t("login.noAccount")+"</small>"+(API.caps.demo&&USERS.length?"<small class=\"lgd\">"+t("login.demo",{un:imesc(USERS[0].un),pw:"nweb1234"})+"</small>":"")+"</form>"}
function login(on){var el=$("login");if(!on){if(el)el.remove();R.classList.remove("signedout");return}
 if(!el){el=document.createElement("section");el.id="login";el.className="login";el.setAttribute("data-c","FullScreenCover");el.setAttribute("data-open","");$("app").appendChild(el)}
 el.setAttribute("aria-label",API.auth.needsSetup()?t("setup.sub"):t("login.signIn"));el.innerHTML=lghtml();R.classList.add("signedout")}
function suerr(k,msg){msg=terr(msg);var e=$("lge-"+k),i=document.querySelector('[data-su="'+k+'"]');if(e)e.textContent=msg||"";if(i)i.setAttribute("aria-invalid",!!msg)}
document.addEventListener("input",function(e){var k=e.target.dataset&&e.target.dataset.su;if(!k)return;SU[k]=e.target.value;if(SU.err[k]){delete SU.err[k];suerr(k,"")}if(k==="lu"||k==="lp"){SU.err.login="";suerr("login","")}});
document.addEventListener("click",function(e){var b=e.target.closest&&e.target.closest("#login button");if(!b)return;
 if(b.dataset.sueye){var k=b.dataset.sueye,sh=SU.show[k]=!SU.show[k],ip=b.parentNode.querySelector("input");ip.type=sh?"text":"password";b.innerHTML=sh?IC.eyeoff:IC.eye;b.setAttribute("aria-pressed",sh);b.setAttribute("aria-label",sh?t("admin.pwHide"):t("admin.pwShow"));ip.focus()}
 else if(b.dataset.sulang){SU.lang=b.dataset.sulang;setLang(SU.lang)}
 else if(b.dataset.sso)ssogo(b.dataset.sso);
 else if(b.dataset.lgpw){SU.pwOpen=true;login(true);var lu=document.querySelector('[data-su="lu"]');lu&&lu.focus()}
 else if(b.dataset.lgguest){LG.want=false;LG.ret=null;if(gate())draw()}});      /* 引导页上换语言：即时生效，填过的字保留 */
function lgbusy(v){SU.busy=v;var b=document.querySelector("#login .lgb"),ns=API.auth.needsSetup();if(b){b.disabled=v;b.textContent=t(v?(ns?"setup.busy":"login.busy"):(ns?"setup.go":"login.signIn"))}}
/* 引导页的错误：前端只查「必填」「两次密码一样」，用户名规则、密码长度以后端为准（错误码就地显示在对应的格子下面） */
function suset(E){SU.err=E;["un","dn","pw","pw2"].forEach(function(k){suerr(k,E[k])});suerr("setup",E.form);var bad=["un","dn","pw","pw2"].filter(function(k){return E[k]})[0];if(bad){var ip=document.querySelector('[data-su="'+bad+'"]');ip&&ip.focus()}return!!(bad||E.form)}
document.addEventListener("submit",function(e){var f=e.target;if(!f||(f.id!=="lgf"&&f.id!=="suf"))return;e.preventDefault();if(SU.busy)return;
 if(f.id==="lgf"){var un=(SU.lu||"").trim();if(!un||!SU.lp){SU.err.login=K("login.fail");suerr("login",SU.err.login);return}
  lgbusy(true);API.auth.signin(un,SU.lp).then(function(){SU.lp="";SU.busy=false;afterAuth(null)},
   function(er){lgbusy(false);var c=er.code;SU.err.login=c==="bad_credentials"||c==="bad_request"?K("login.fail"):ekey(er);suerr("login",SU.err.login)});return}
 var E={},u2=(SU.un||"").trim();
 if(!u2)E.un=K("admin.err.unRequired");if(!SU.pw)E.pw=K("err.c.bad_password");else if(SU.pw2!==SU.pw)E.pw2=K("setup.err.pwMismatch");
 if(suset(E))return;
 lgbusy(true);API.auth.setup({username:u2,displayName:(SU.dn||"").trim()||u2,password:SU.pw,lang:SU.lang||LANG}).then(function(){SU={un:"",dn:"",pw:"",pw2:"",lang:null,show:{},err:{}};afterAuth(null)},
  function(er){lgbusy(false);var c=er.code,k=ekey(er),E2={};
   if(c==="setup_done"){SU={un:"",dn:"",pw:"",pw2:"",lang:null,show:{},err:{login:k}};login(true);return}     /* 别人已经建好了：换成登录页 */
   if(c==="bad_username"||c==="username_taken")E2.un=k;else if(c==="bad_display_name")E2.dn=k;else if(c==="bad_password"||/^password_/.test(c))E2.pw=k;else E2.form=k;suset(E2)})});
document.addEventListener("focusin",function(e){if(!e.target.closest||!e.target.closest("#login"))return;setTimeout(function(){var b=document.querySelector("#login .lgb");if(b&&R.classList.contains("imkb"))b.scrollIntoView({block:"nearest"})},320)});
/*@@seg:sso*/
function lgsso(){var I=(CFG.auth&&CFG.auth.idps)||[];if(!I.length)return"";return'<div class="lgsso">'+I.map(function(p){return'<button type="button" class="lgs" data-sso="'+mdesc(p.id)+'">'+IC.shield2+"<span>"+t("login.sso",{name:imesc(p.title)})+"</span></button>"}).join("")+"</div>"}
function lgpwhide(){return!!(CFG.auth&&CFG.auth.passwordAuthForUsers===false&&(CFG.auth.idps||[]).length)&&!SU.pwOpen}
