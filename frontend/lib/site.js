/* ===== 素材库站点脚本（不是套件的一部分） ===== */
var GROUPS=[["基础",{{I:droplets}}],["控件",{{I:toggle-right}}],["导航",{{I:panels-top-left}}],["弹层",{{I:layers}}],["内容",{{I:layout-grid}}]],
    SECS=[].slice.call(document.querySelectorAll(".lib-sec")),R=document.documentElement,$=function(i){return document.getElementById(i)},
    S={g:0,k:[0,0,0,0,0],shut:{},q:""},CHK={{I:check}},CHD={{I:chevron-down}},PNL={{I:panel-left}},DOT={{I:circle-dot}};
function kids(g){return SECS.filter(function(s){return +s.dataset.g===g})}
/* 每个示例下面自动附上它的代码（取舞台里的原始标记） */
[].forEach.call(document.querySelectorAll(".demo"),function(d){var st=d.querySelector(".stage");if(!st||d.querySelector("details"))return;
 var code=st.innerHTML.replace(/<svg class="ic"[^>]*>[\s\S]*?<\/svg>/g,"<svg class=\"ic\">…</svg>").replace(/^\s*\n/gm,"").trim(),de=document.createElement("details");
 de.innerHTML="<summary>代码</summary><pre></pre>";de.querySelector("pre").textContent='<div class="'+st.className+'">\n'+code+"\n</div>";d.appendChild(de)});
function draw(keep){var K=kids(S.g),k=Math.min(S.k[S.g],K.length-1),cur=K[k],q=S.q.trim().toLowerCase(),n=0;
 SECS.forEach(function(s){var show=q?true:s===cur,any=false;
  [].forEach.call(s.querySelectorAll(".demo"),function(d){var hit=!q||d.textContent.toLowerCase().indexOf(q)>=0;d.classList.toggle("hide",!hit);if(hit){any=true;if(q)n++}});
  s.classList.toggle("on",show&&any)});
 $("tt").textContent=q?"搜索结果 "+n+" 个":(cur?cur.dataset.title:GROUPS[S.g][0]);
 var tb=$("tabs");tb.style.setProperty("--i",S.g);
 tb.innerHTML='<span class="pill"></span>'+GROUPS.map(function(x,i){return'<button role="tab" data-g="'+i+'" aria-selected="'+(i===S.g)+'" title="'+x[0]+'">'+x[1]+x[0]+"</button>"}).join("");
 $("tbar").innerHTML='<button class="sb" data-side="1" aria-label="显示边栏" aria-controls="side">'+PNL+"</button>"+GROUPS.map(function(x,i){return'<button role="tab" data-g="'+i+'" aria-selected="'+(i===S.g)+'">'+x[0]+"</button>"}).join("");
 $("tree").innerHTML=GROUPS.map(function(x,i){var op=!S.shut[i];
  return'<button class="sec" data-sec="'+i+'" aria-expanded="'+op+'">'+x[0]+CHD+'</button><div class="rows"'+(op?"":" hidden")+">"+kids(i).map(function(s,j){return'<button data-g="'+i+'" data-k="'+j+'" aria-current="'+(!q&&s===cur?"page":"false")+'">'+DOT+s.dataset.title+"</button>"}).join("")+"</div>"}).join("");
 $("menu").innerHTML=K.map(function(s,j){return'<button role="menuitemradio" data-k="'+j+'" aria-checked="'+(j===k)+'">'+s.dataset.title+CHK+"</button>"}).join("");
 if(!keep)$("view").scrollTop=0;DQ.glassUp()}
function menu(show){$("menu").hidden=!show;$("ttl").setAttribute("aria-expanded",show)}
function find(show){R.classList.toggle("finding",show);$("fbtn").setAttribute("aria-expanded",show);if(show)setTimeout(function(){$("q").focus({preventScroll:true})},180);else{$("q").value="";$("q").blur();if(S.q){S.q="";draw()}}}
function side(show){R.classList.toggle("side-open",show);setTimeout(function(){window.dqTone&&dqTone()},360)}
document.addEventListener("click",function(e){
 if(e.target.id==="shade"){side(false);return}
 var b=e.target.closest("button");
 if(e.target.closest(".stage"))return;                       /* 示例舞台里的点击归示例自己管 */
 if(!b){menu(false);if(R.classList.contains("finding")&&!e.target.closest("#find")&&!$("q").value)find(false);return}
 if(b.id==="ttl"){menu($("menu").hidden);return}
 if(b.id==="fbtn"){find(!R.classList.contains("finding"));return}
 if(b.dataset.find!=null){find(false);return}
 if(b.dataset.side!=null){side(b.dataset.side==="1");return}
 if(b.dataset.sec!=null){S.shut[b.dataset.sec]=!S.shut[b.dataset.sec];draw(true);return}
 if(b.closest("#menu")){S.k[S.g]=+b.dataset.k;menu(false);draw();return}
 if(b.dataset.g!=null&&b.closest("#tabs,#tbar,#tree")){var inSide=!!b.closest("#side");S.g=+b.dataset.g;if(b.dataset.k!=null)S.k[S.g]=+b.dataset.k;if(S.q){S.q="";find(false)}menu(false);draw();
  if(inSide&&!R.classList.contains("pin"))side(false);return}
 menu(false)});
$("q").addEventListener("input",function(){S.q=this.value;draw()});
draw();
