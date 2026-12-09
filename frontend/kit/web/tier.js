var DQ_TIER={mid:600,wide:1000,wide3:1200,short:500};
function dqTierOf(use,uh,nat){nat=nat||null;var col=nat&&nat.column,t=use>=DQ_TIER.wide?"w":use>=DQ_TIER.mid?"m":"n";
 return{t:t,w3:use>=DQ_TIER.wide3,short:uh<DQ_TIER.short,idiom:nat&&nat.platform==="ios"&&nat.idiom||"",rail:!!(col&&+col.width>=40),side:col&&col.side||"",use:use,uh:uh}}
function dqTierApply(R,o){["n","m","w"].forEach(function(k){R.classList.toggle("tier-"+k,o.t===k)});R.classList.toggle("tier-w3",o.w3);R.classList.toggle("tier-short",o.short);
 ["phone","pad"].forEach(function(k){R.classList.toggle("idiom-"+k,o.idiom===k)});R.setAttribute("data-tier",o.t);
 var was=window.dqTierNow,ch=!was||was.t!==o.t||was.w3!==o.w3||was.short!==o.short||was.idiom!==o.idiom||was.rail!==o.rail;window.dqTierNow=o;
 if(ch&&was)try{dispatchEvent(new CustomEvent("dqtier",{detail:o}))}catch(_){}dqWidthTick(o);return ch}
function dqTier(){return window.dqTierNow||dqTierOf(innerWidth,innerHeight,window.NWEB_NATIVE)}
function dqAtLeast(k){var t=dqTier().t;return k==="n"||k==="m"&&t!=="n"||k==="w"&&t==="w"}

function dqTierWatch(R,force){function go(){var o=dqTierOf(innerWidth,innerHeight,window.NWEB_NATIVE);if(force)o.t=force;dqTierApply(R,o)}go();addEventListener("resize",go);return go}   /* 没有外壳的页面（演示页、样张页）自己要档位类时用：量窗口只在这里；force 固定一档（演示用）。外壳页不用，外壳自己调 dqTierApply */

/* dqWidthWatch(min, fn)：可用宽（--use，Duo 右侧系统列已扣）跨过 min（px）时调 fn(是否 >= min)，注册时先调一次；返回取消函数。
   固定台阶（tier-n/m/w）之外页面要在自己的宽度台阶上换结构（例：通知收件箱 700 以上是右侧面板、以下是整页）时用，页面不监听 resize、不读窗口宽。每次外壳写档位（dqTierApply）都判一次。 */
var DQ_WATCH=[];
function dqWidthWatch(min,fn){var w={min:min,fn:fn,last:null};DQ_WATCH.push(w);var o=window.dqTierNow;if(o){w.last=o.use>=min;try{fn(w.last)}catch(e){console.error(e)}}return function(){var i=DQ_WATCH.indexOf(w);if(i>=0)DQ_WATCH.splice(i,1)}}
function dqWidthTick(o){DQ_WATCH.slice().forEach(function(w){var on=o.use>=w.min;if(w.last!==on){w.last=on;try{w.fn(on)}catch(e){console.error(e)}}})}
