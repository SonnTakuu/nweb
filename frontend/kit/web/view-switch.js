/* Digitaq Kit：视图切换（图标分段）——ui.segment 的一种写法（2026-11-30，提议）。纯原生，无依赖。
   用法：
     var vs = DQViewSwitch(host, {
       label: '视图',                                   // 读屏名：「视图」单选组
       options: [{id:'list', label:'列表', icon:IC.list}, {id:'board', label:'看板', icon:IC.kanban}],  // 2–5 项；icon 不给就是纯文字分段
       value: 'board',
       fit: rowEl,                                      // 按哪个容器的宽度定形态；默认 host 的父元素（所在那一行）
       onChange: function(id){},
       icons: {down, check}                             // 产品里的 Lucide 图标；不给用内置的
     });
   形态（只看容器宽度，不看设备）：
     label 图标＋文字：容器宽度 ≥ 图标＋文字版宽度的 3 倍（行很宽，本控件只占一小段）；
     icon  只留图标：放得下只有图标的版本；
     menu  退回：连只有图标的版本都放不下 → 文字胶囊「当前视图 ⌄」＋菜单。纯文字分段没有 icon 这一档，直接退回。 */
(function(){
'use strict';
var SVG=function(d){return '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true">'+d+'</svg>'};
var DEF={down:SVG('<path d="m6 9 6 6 6-6"/>'),check:SVG('<path d="M20 6 9 17l-5-5"/>')};
function esc(s){return String(s==null?'':s).replace(/[&<>"]/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
function reduced(){return matchMedia('(prefers-reduced-motion: reduce)').matches}
var uid=0;
window.DQViewSwitch=function(host,o){
  o=Object.assign({label:'视图',options:[]},o||{});
  var IC=Object.assign({},DEF,o.icons||{}),id='dqv'+(++uid),api={mode:''};
  var textOnly=!o.options.some(function(x){return x.icon});
  var wrap=document.createElement('div');wrap.className='dq-vs-wrap';
  var g=document.createElement('div');g.className='dq-vs glass cap'+(textOnly?' text-only':'');g.setAttribute('role','radiogroup');g.setAttribute('aria-label',o.label);
  var mb=document.createElement('button');mb.type='button';mb.className='dq-vs-mbtn glass cap txt press';
  mb.setAttribute('aria-haspopup','menu');mb.setAttribute('aria-expanded','false');mb.setAttribute('aria-controls',id+'m');
  wrap.append(g,mb);host.append(wrap);
  var menu=null,tip=null,W={};
  function cur(){return o.options.find(function(x){return x.id===o.value})||o.options[0]}
  function paint(){
    if(!o.options.some(function(x){return x.id===o.value}))o.value=o.options[0].id;
    g.innerHTML='<i class="dq-vs-pill" aria-hidden="true"></i>'+o.options.map(function(x){var on=x.id===o.value;
      return '<button type="button" role="radio" class="dq-vs-o press" data-id="'+esc(x.id)+'" aria-checked="'+on+'" tabindex="'+(on?0:-1)+'" aria-label="'+esc(x.label)+'" title="'+esc(x.label)+'">'+(x.icon||'')+'<span>'+esc(x.label)+'</span></button>'}).join('');
    var c=cur();mb.innerHTML=(c.icon||'')+'<span>'+esc(c.label)+'</span><i class="dq-vs-chev" aria-hidden="true">'+IC.down+'</i>';
    mb.setAttribute('aria-label',o.label+'：'+c.label);
    measure();layout();}
  function measure(){var keep=g.dataset.vs;
    g.dataset.vs='label';W.label=g.scrollWidth;g.dataset.vs=textOnly?'label':'icon';W.icon=g.scrollWidth;g.dataset.vs=keep||'label'}
  function pill(anim){var b=g.querySelector('[aria-checked=true]'),p=g.querySelector('.dq-vs-pill');if(!b||!p)return;
    if(!anim||reduced())p.style.transition='none';p.style.width=b.offsetWidth+'px';p.style.setProperty('--x',b.offsetLeft+'px');
    if(!anim||reduced()){p.offsetWidth;p.style.transition=''}}
  function choose(v,focus){if(v==null||v===o.value&&!focus)return;var changed=v!==o.value;o.value=v;
    g.querySelectorAll('.dq-vs-o').forEach(function(b){var on=b.dataset.id===v;b.setAttribute('aria-checked',on);b.tabIndex=on?0:-1;if(on&&focus)b.focus()});
    var c=cur();mb.innerHTML=(c.icon||'')+'<span>'+esc(c.label)+'</span><i class="dq-vs-chev" aria-hidden="true">'+IC.down+'</i>';mb.setAttribute('aria-label',o.label+'：'+c.label);
    pill(true);if(changed&&o.onChange)o.onChange(v)}
  /* 点、键盘 */
  var longFired=false;
  g.addEventListener('click',function(e){var b=e.target.closest('.dq-vs-o');if(!b)return;if(longFired){longFired=false;return}choose(b.dataset.id)});
  g.addEventListener('keydown',function(e){var all=[].slice.call(g.querySelectorAll('.dq-vs-o')),i=all.indexOf(document.activeElement);if(i<0)return;
    var n={ArrowRight:i+1,ArrowLeft:i-1,Home:0,End:all.length-1}[e.key];if(n==null)return;e.preventDefault();choose(all[(n+all.length)%all.length].dataset.id,true)});
  /* 长按显示名字（触屏没有悬停）；松手不切换 */
  var lt=0;
  function hideTip(){clearTimeout(lt);if(tip){tip.remove();tip=null}}
  g.addEventListener('pointerdown',function(e){var b=e.target.closest('.dq-vs-o');if(!b||e.pointerType==='mouse')return;longFired=false;
    lt=setTimeout(function(){longFired=true;tip=document.createElement('div');tip.className='dq-vs-tip glass menu';tip.setAttribute('aria-hidden','true');
      tip.textContent=b.getAttribute('aria-label');tip.style.left=(b.offsetLeft+b.offsetWidth/2)+'px';g.append(tip)},450)});
  ['pointerup','pointercancel','pointerleave'].forEach(function(t){g.addEventListener(t,hideTip)});
  g.addEventListener('contextmenu',function(e){if(e.pointerType!=='mouse')e.preventDefault()});
  /* 退回态菜单 */
  var downOut=false;
  function outDown(e){downOut=!(menu&&(menu.contains(e.target)||mb.contains(e.target)))}
  document.addEventListener('pointerup',function(e){if(menu&&downOut&&!menu.contains(e.target)&&!mb.contains(e.target))closeMenu(false);downOut=false},true);
  function closeMenu(focus){if(!menu)return;menu.remove();menu=null;mb.setAttribute('aria-expanded','false');document.removeEventListener('pointerdown',outDown,true);if(focus)mb.focus()}
  mb.addEventListener('click',function(){if(menu)return closeMenu(true);
    menu=document.createElement('div');menu.id=id+'m';menu.className='dq-vs-menu glass menu';menu.setAttribute('role','menu');menu.setAttribute('aria-label',o.label);
    menu.innerHTML=o.options.map(function(x){return '<button type="button" role="menuitemradio" aria-checked="'+(x.id===o.value)+'" data-id="'+esc(x.id)+'"><span class="mk" aria-hidden="true">'+IC.check+'</span><span class="mi" aria-hidden="true">'+(x.icon||'')+'</span><span class="mt">'+esc(x.label)+'</span></button>'}).join('');
    wrap.append(menu);mb.setAttribute('aria-expanded','true');
    var r=menu.getBoundingClientRect();if(r.left<8){menu.style.right='auto';menu.style.left='0'}   /* 左边放不下就改成左对齐 */document.addEventListener('pointerdown',outDown,true);
    (menu.querySelector('[aria-checked=true]')||menu.querySelector('button')).focus();
    menu.addEventListener('click',function(e){var b=e.target.closest('button');if(!b)return;choose(b.dataset.id);closeMenu(true)});
    menu.addEventListener('keydown',function(e){var all=[].slice.call(menu.querySelectorAll('button')),i=all.indexOf(document.activeElement);
      if(e.key==='Escape'){e.preventDefault();closeMenu(true)}else if(e.key==='ArrowDown'||e.key==='ArrowUp'){e.preventDefault();all[(i+(e.key==='ArrowDown'?1:-1)+all.length)%all.length].focus()}else if(e.key==='Tab')closeMenu(false)})});
  /* 形态 */
  var fit=o.fit||host.parentElement||host;
  function layout(){var w=fit.clientWidth;if(!w)return;
    var m=w>=W.label*3?'label':w>=(textOnly?W.label:W.icon)?(textOnly?'label':'icon'):'menu';
    if(m!==api.mode){api.mode=m;wrap.dataset.vs=m;g.dataset.vs=m==='menu'?(textOnly?'label':'icon'):m;if(m!=='menu')closeMenu(false);if(o.onMode)o.onMode(m)}
    pill(false)}
  var raf=0,ro=new ResizeObserver(function(){cancelAnimationFrame(raf);raf=requestAnimationFrame(layout)});ro.observe(fit);
  if(document.fonts&&document.fonts.ready)document.fonts.ready.then(function(){measure();api.mode='';layout()});
  api.set=function(v){choose(v)};api.update=function(n){Object.assign(o,n);textOnly=!o.options.some(function(x){return x.icon});paint()};
  api.destroy=function(){ro.disconnect();closeMenu(false);wrap.remove()};api.el=wrap;
  paint();return api};
})();
