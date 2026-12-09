function dqBtn(o){o=o||{};var e=function(s){return String(s==null?"":s).replace(/[&<>"]/g,function(c){return{"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]})},x=o.expanded||"auto",cls="dqb press"+(o.small?" sm":"")+(o.primary?" pri":"")+(o.danger?" danger":"")+(x==="always"?" open":"")+(o.cls?" "+o.cls:""),face=o.primary||o.small?"dqbf":"dqbf glass",lab=e(o.label);
 return'<button type="button" class="'+cls+'" data-dqb-exp="'+x+'" data-dqb-pri="'+(+o.priority||0)+'"'+(o.danger?' data-dqb-confirm="'+e(o.confirm||"确认"+o.label)+'"':"")+' aria-label="'+lab+'" title="'+lab+'"'+(o.attrs?" "+o.attrs:"")+'><span class="'+face+'"><span class="dqbi" aria-hidden="true">'+(o.icon||"")+'</span><span class="dqbt">'+lab+"</span></span></button>"}
function dqbFit(root){var G=(root||document).querySelectorAll?(root||document).querySelectorAll(".dqbg"):[];[].forEach.call(G,function(g){var L=[].slice.call(g.querySelectorAll('.dqb[data-dqb-exp="auto"]'));if(!L.length||!g.offsetParent)return;
  g.classList.add("dqbnoanim");L.forEach(function(b){b.classList.add("open")});
  var over=function(){var r=g.getBoundingClientRect(),m=0;[].forEach.call(g.children,function(c){var cr=c.getBoundingClientRect();if(cr.width)m=Math.max(m,cr.right-r.left,r.right-cr.left)});return m>g.clientWidth+1||g.scrollWidth>g.clientWidth+1};
  var q=L.map(function(b,i){return{b:b,p:+b.dataset.dqbPri||0,i:i}}).sort(function(a,c){return a.p-c.p||c.i-a.i});
  for(var k=0;k<q.length&&over();k++)q[k].b.classList.remove("open");
  void g.offsetWidth;g.classList.remove("dqbnoanim");
  if(!g._dqro&&window.ResizeObserver){var w0=g.clientWidth;g._dqro=new ResizeObserver(function(){if(Math.abs(g.clientWidth-w0)<2)return;w0=g.clientWidth;dqbFit(g.parentNode)});g._dqro.observe(g)}})}
var DQB={t:0,lp:null,arm:null};
function dqbPeek(b,on){if(!b||b.classList.contains("open")||b.classList.contains("armed")||b.dataset.dqbExp==="always")return;var old=b.querySelector(".dqbtip");if(old)old.remove();
 if(!on){b.classList.remove("peek","dqbr");return}
 var t=b.querySelector(".dqbt"),need=(t?t.scrollWidth:0)+(b.classList.contains("sm")?44:66),r=b.getBoundingClientRect(),box=b.closest(".dqbg,.cbk1,section,[role=dialog]")||document.body,br=box.getBoundingClientRect(),vw=document.documentElement.clientWidth,R=Math.min(br.right,vw),Lx=Math.max(br.left,0);
 if(r.left+need<=R)b.classList.remove("dqbr");else if(r.right-need>=Lx)b.classList.add("dqbr");else{dqbTip(b);return}
 b.classList.add("peek")}
function dqbTip(b){var s=document.createElement("span");s.className="dqbtip";s.setAttribute("aria-hidden","true");s.textContent=b.getAttribute("aria-label")||"";b.appendChild(s)}
function dqbDisarm(b){if(!b)return;clearTimeout(b._dqat);b.classList.remove("armed");var t=b.querySelector(".dqbt");if(t&&b._dqlab!=null){t.textContent=b._dqlab;b._dqlab=null}if(DQB.arm===b)DQB.arm=null}
document.addEventListener("pointerover",function(e){if(e.pointerType==="touch")return;var b=e.target.closest&&e.target.closest(".dqb");if(b&&!b.contains(e.relatedTarget))dqbPeek(b,true)});
document.addEventListener("pointerout",function(e){var b=e.target.closest&&e.target.closest(".dqb");if(b&&!b.contains(e.relatedTarget)){dqbPeek(b,false);if(e.pointerType!=="touch"&&b.classList.contains("armed"))dqbDisarm(b)}});
document.addEventListener("focusin",function(e){var b=e.target.closest&&e.target.closest(".dqb");if(b&&b.matches(":focus-visible"))dqbPeek(b,true)});
document.addEventListener("focusout",function(e){var b=e.target.closest&&e.target.closest(".dqb");if(b){dqbPeek(b,false);dqbDisarm(b)}});
document.addEventListener("pointerdown",function(e){if(e.pointerType!=="touch")return;var b=e.target.closest&&e.target.closest(".dqb");if(!b||b.classList.contains("open"))return;clearTimeout(DQB.t);DQB.t=setTimeout(function(){DQB.lp=b;dqbTip(b);setTimeout(function(){var s=b.querySelector(".dqbtip");if(s)s.remove()},1600)},480)},true);
document.addEventListener("pointerup",function(){clearTimeout(DQB.t)},true);
document.addEventListener("pointercancel",function(){clearTimeout(DQB.t)},true);
document.addEventListener("click",function(e){var b=e.target.closest&&e.target.closest(".dqb");if(!b)return;
 if(DQB.lp===b){DQB.lp=null;e.preventDefault();e.stopImmediatePropagation();return}
 if(b.classList.contains("danger")&&!b.classList.contains("armed")){e.preventDefault();e.stopImmediatePropagation();if(DQB.arm&&DQB.arm!==b)dqbDisarm(DQB.arm);
  var t=b.querySelector(".dqbt"),old=b.querySelector(".dqbtip");if(old)old.remove();b.classList.remove("peek","dqbr");
  if(t){b._dqlab=t.textContent;t.textContent=b.dataset.dqbConfirm||t.textContent}var r=b.getBoundingClientRect();if(r.left+(t?t.scrollWidth:0)+70>document.documentElement.clientWidth)b.classList.add("dqbr");
  b.classList.add("armed");DQB.arm=b;b._dqat=setTimeout(function(){dqbDisarm(b)},3000);return}
 if(b.classList.contains("armed"))setTimeout(function(){dqbDisarm(b)},0)},true);
