/* Digitaq Kit：ui.scope-chips 横向选项条（2026-11-30 登记；同日产品负责人定稿方案 A）。纯原生，无依赖。
   用法：
     var bar = DQScopeChips(host, {
       label: '项目',                       // 读屏名：「项目」单选组；退回时菜单按钮读「项目：Inbox」
                                            // 外观：缺省方案 A 同底玻璃·滑动选中底；plain:true＝无玻璃底（T-346，见下）
       options: [{id, label, dot, icon, count}],   // dot：圆点颜色；icon：一段 <svg class="ic">；count：数字
       value: 'inbox',
       actions: [{id, label, icon}],        // 末尾的动作项（如「新项目」），和选项分开，不进单选组
       companions: [{el, place}],           // 伴随控件，place：lead 左侧｜follow 紧随其后｜trail 靠右｜below 下一行
       min: 3,                              // 一行放不下这么多枚就退回成菜单（默认 3）
       plain: false,                        // true＝无玻璃底：选项直接放在页面底上（字色 --ink、选中项一块 --sel 底随选择滑动），不带玻璃胶囊、不渐隐、没有「›」；
                                            //   给「标题下一行、跟着内容滚走」的窄档分类条用（T-346，产品负责人通过）；宽档并进顶行仍用缺省玻璃
       bleed: 'host',                       // 配 plain：条的滚动区铺过宿主内边距到屏幕边（同横向 ScrollView[data-bleed=host]，读宿主的 --dq-host-start／--dq-host-end），
                                            //   首尾选项仍和正文对齐（起点＝宿主内边距＋--dq-inset-leading）；不写＝不铺
       onChange: function(id){}, onAction: function(id){},
       icons: {right, down, check}          // 产品里的 Lucide 图标（IC.right、IC.chk…）；不给用内置的
     });
     bar.set('main'); bar.update({options, value}); bar.mode  // 'chips' | 'wrap' | 'menu'
   布局只看容器宽度（ResizeObserver），不判断设备。 */
(function(){
'use strict';
var SVG=function(d){return '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true">'+d+'</svg>'};
var DEF={right:SVG('<path d="m9 18 6-6-6-6"/>'),down:SVG('<path d="m6 9 6 6 6-6"/>'),check:SVG('<path d="M20 6 9 17l-5-5"/>')};
function esc(s){return String(s==null?'':s).replace(/[&<>"]/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
var uid=0;
function reduced(){return matchMedia('(prefers-reduced-motion: reduce)').matches}

window.DQScopeChips=function(host,o){
  o=Object.assign({min:3,actions:[],companions:[],options:[],label:''},o||{});
  var IC=Object.assign({},DEF,o.icons||{});
  var id='dqs'+(++uid),api={mode:''};
  var row=document.createElement('div');row.className='dq-scope-row';
  var bar=document.createElement('div');bar.className=o.plain?'dq-scope':'dq-scope glass cap';bar.dataset.look=o.plain?'plain':'glass';
  if(o.plain&&o.bleed==='host')row.dataset.bleed='host';
  var sc=document.createElement('div');sc.className='dq-scope-sc';sc.setAttribute('role','radiogroup');sc.setAttribute('aria-label',o.label);
  var more=document.createElement('button');more.type='button';more.className='dq-scope-more press';
  more.tabIndex=-1;more.setAttribute('aria-hidden','true');more.innerHTML=IC.right;
  bar.append(sc,more);
  var mb=document.createElement('button');mb.type='button';mb.className='dq-scope-mbtn glass cap txt press';
  mb.setAttribute('aria-haspopup','menu');mb.setAttribute('aria-expanded','false');mb.setAttribute('aria-controls',id+'m');
  var menu=null,br=document.createElement('i');br.className='dq-scope-br';br.setAttribute('aria-hidden','true');
  var places={lead:[],follow:[],trail:[],below:[]};
  o.companions.forEach(function(c){var p=places[c.place]?c.place:'trail';c.el.dataset.place=p;places[p].push(c.el)});
  row.append.apply(row,places.lead.concat([bar,mb,br],places.follow,places.trail));
  host.append(row);
  if(places.below.length){var b2=document.createElement('div');b2.className='dq-scope-below';b2.append.apply(b2,places.below);host.append(b2)}

  function cur(){return o.options.find(function(x){return x.id===o.value})||o.options[0]||{}}
  function inner(x){return (x.dot?'<i class="dq-scope-dot" style="--c:'+esc(x.dot)+'"></i>':'')+(x.icon||'')+'<span>'+esc(x.label)+'</span>'+(x.count!=null?'<span class="dq-scope-n">'+esc(x.count)+'</span>':'')}
  function mbPaint(){var c=cur();
    mb.innerHTML=(c.dot?'<i class="dq-scope-dot" style="--c:'+esc(c.dot)+'"></i>':(c.icon||''))+'<span>'+esc(c.label)+'</span><i class="dq-scope-chev" aria-hidden="true">'+IC.down+'</i>';
    mb.setAttribute('aria-label',o.label+'：'+c.label)}
  function paint(){
    sc.innerHTML='<i class="dq-scope-pill" aria-hidden="true"></i>'+o.options.map(function(x){var on=x.id===o.value;
      return '<button type="button" role="radio" class="dq-scope-o press" data-id="'+esc(x.id)+'" aria-checked="'+on+'" tabindex="'+(on?0:-1)+'"'+
        (x.count!=null?' aria-label="'+esc(x.label+'，'+x.count)+'"':'')+'>'+inner(x)+'</button>'}).join('')+
      (o.actions.length?'<i class="dq-scope-sep" aria-hidden="true"></i>'+o.actions.map(function(a){
        return '<button type="button" class="dq-scope-act press" data-act="'+esc(a.id)+'" aria-label="'+esc(a.label)+'" title="'+esc(a.label)+'">'+(a.icon||'')+'</button>'}).join(''):'');
    if(!o.options.some(function(x){return x.id===o.value})&&o.options[0]){o.value=o.options[0].id;var f=sc.querySelector('.dq-scope-o');f.setAttribute('aria-checked','true');f.tabIndex=0}
    mbPaint();
    widths=null;layout();pill(false);reveal(false);
  }
  /* ---- 选中底滑动 ---- */
  function pill(anim){var b=sc.querySelector('[aria-checked=true]'),p=sc.querySelector('.dq-scope-pill');if(!b||!p)return;
    if(!anim||reduced())p.style.transition='none';
    p.style.width=b.offsetWidth+'px';p.style.setProperty('--x',b.offsetLeft+'px');p.style.top=b.offsetTop+'px';
    if(!anim||reduced()){p.offsetWidth;p.style.transition=''}}
  function reveal(anim){var b=sc.querySelector('[aria-checked=true]');if(!b||api.mode==='menu')return;
    var l=b.offsetLeft-12,r=b.offsetLeft+b.offsetWidth+(bar.classList.contains('l-more')?44:12);
    if(l<sc.scrollLeft)sc.scrollTo({left:l,behavior:anim&&!reduced()?'smooth':'auto'});
    else if(r>sc.scrollLeft+sc.clientWidth)sc.scrollTo({left:r-sc.clientWidth,behavior:anim&&!reduced()?'smooth':'auto'})}
  function edges(){var m=sc.scrollWidth-sc.clientWidth;
    bar.classList.toggle('l-more',sc.scrollLeft<m-2);bar.classList.toggle('l-less',sc.scrollLeft>2)}
  /* ---- 选择 ---- */
  function choose(v,focus){if(v==null)return;var changed=v!==o.value;o.value=v;
    sc.querySelectorAll('.dq-scope-o').forEach(function(b){var on=b.dataset.id===v;b.setAttribute('aria-checked',on);b.tabIndex=on?0:-1;if(on&&focus)b.focus({preventScroll:true})});
    mbPaint();
    pill(true);reveal(true);if(changed&&o.onChange)o.onChange(v)}
  sc.addEventListener('click',function(e){var b=e.target.closest('button');if(!b)return;
    if(b.dataset.act){if(o.onAction)o.onAction(b.dataset.act,b);return}choose(b.dataset.id)});
  sc.addEventListener('keydown',function(e){var all=[].slice.call(sc.querySelectorAll('.dq-scope-o')),i=all.indexOf(document.activeElement);if(i<0)return;
    var n={ArrowRight:i+1,ArrowLeft:i-1,Home:0,End:all.length-1}[e.key];if(n==null)return;e.preventDefault();
    n=(n+all.length)%all.length;choose(all[n].dataset.id,true)});
  sc.addEventListener('scroll',edges,{passive:true});
  more.addEventListener('click',function(){sc.scrollBy({left:Math.max(120,sc.clientWidth-80),behavior:reduced()?'auto':'smooth'})});
  /* 长按不出系统菜单、不选中文字 */
  bar.addEventListener('contextmenu',function(e){if(e.pointerType!=='mouse')e.preventDefault()});

  /* ---- 退回态的菜单（ui.menu 的行：勾列｜图标列｜文字） ---- */
  function closeMenu(focus){if(!menu)return;menu.remove();menu=null;mb.setAttribute('aria-expanded','false');
    document.removeEventListener('pointerdown',outDown,true);if(focus)mb.focus()}
  var downOut=false;
  function outDown(e){downOut=!(menu&&(menu.contains(e.target)||mb.contains(e.target)))}
  document.addEventListener('pointerup',function(e){if(menu&&downOut&&!menu.contains(e.target)&&!mb.contains(e.target))closeMenu(false);downOut=false},true);
  function openMenu(){if(menu)return closeMenu(true);
    menu=document.createElement('div');menu.id=id+'m';menu.className='dq-scope-menu glass menu';menu.setAttribute('role','menu');menu.setAttribute('aria-label',o.label);
    menu.innerHTML=o.options.map(function(x){var on=x.id===o.value;
      return '<button type="button" role="menuitemradio" aria-checked="'+on+'" data-id="'+esc(x.id)+'"><span class="mk" aria-hidden="true">'+IC.check+'</span><span class="mi" aria-hidden="true">'+
        (x.dot?'<i class="dq-scope-dot" style="--c:'+esc(x.dot)+'"></i>':(x.icon||''))+'</span><span class="mt">'+esc(x.label)+(x.count!=null?'<small>'+esc(x.count)+'</small>':'')+'</span></button>'}).join('')+
      (o.actions.length?'<hr>'+o.actions.map(function(a){return '<button type="button" role="menuitem" data-act="'+esc(a.id)+'"><span class="mk"></span><span class="mi" aria-hidden="true">'+(a.icon||'')+'</span><span class="mt">'+esc(a.label)+'</span></button>'}).join(''):'');
    menu.style.left=mb.offsetLeft+'px';menu.style.top=(mb.offsetTop+mb.offsetHeight+6)+'px';
    row.append(menu);mb.setAttribute('aria-expanded','true');
    var r=menu.getBoundingClientRect(),vw=document.documentElement.clientWidth;if(r.right>vw-8)menu.style.left=Math.max(0,mb.offsetLeft+mb.offsetWidth-r.width)+'px';   /* 右边放不下就和按钮右缘对齐 */
    document.addEventListener('pointerdown',outDown,true);
    var f=menu.querySelector('[aria-checked=true]')||menu.querySelector('button');if(f)f.focus();
    menu.addEventListener('click',function(e){var b=e.target.closest('button');if(!b)return;
      if(b.dataset.act){closeMenu(true);if(o.onAction)o.onAction(b.dataset.act,mb);return}choose(b.dataset.id);closeMenu(true)});
    menu.addEventListener('keydown',function(e){var all=[].slice.call(menu.querySelectorAll('button')),i=all.indexOf(document.activeElement);
      if(e.key==='Escape'){e.preventDefault();closeMenu(true)}
      else if(e.key==='ArrowDown'||e.key==='ArrowUp'){e.preventDefault();all[(i+(e.key==='ArrowDown'?1:-1)+all.length)%all.length].focus()}
      else if(e.key==='Tab')closeMenu(false)})}
  mb.addEventListener('click',openMenu);

  /* ---- 按容器宽度定形态 ----
     chips：本条前 min 枚＋全部伴随控件放得进一行；
     wrap ：放不下伴随控件，但本条前 min 枚放得下 → 伴随控件挪到下一行（紧随的在左、靠右的在右）；
     menu ：本条一行连 min 枚都放不下 → 退回文字胶囊＋菜单，伴随控件回到同一行（再放不下自然折行）。
            例外：row 在 .dqh-scope-host（页首窄档「标题下一行」，T-314）里时永不退菜单，按 wrap 摆、条在整行里横向滑。 */
  var widths=null,GAP=10;
  function need(){
    if(!widths)widths=[].map.call(sc.querySelectorAll('.dq-scope-o'),function(b){return b.offsetWidth});
    var k=Math.min(o.min,widths.length),w=0;for(var i=0;i<k;i++)w+=widths[i];
    var g=2;w+=g*Math.max(0,k-1);
    w+=6;
    if(widths.length>k||o.actions.length)w+=38+g;   // 还有更多时给「›」留位
    return w}
  function side(list){return list.reduce(function(s,el){return el.offsetWidth?s+el.offsetWidth+GAP:s},0)}   /* 藏起来的伴随控件（display:none）不占宽也不占缝 */
  /* 退回菜单时：文字胶囊和伴随控件一行放不下，就让伴随控件整组到下一行（同 wrap），胶囊独占第一行、名字不截断；
     不再一颗一颗地自然折行（narrow-fix 12-01：Sora 任务页 400 宽以下「只看现在能做的」单独掉行、长列表名被截断） */
  function brk(m,W,lead){
    if(m!=='menu'){row.classList.remove('dq-scope-brk');return}
    row.classList.remove('dq-scope-brk');var nat=mb.offsetWidth,rest=side(places.follow)+side(places.trail);
    row.classList.toggle('dq-scope-brk',nat+lead+rest>W+.5)}
  function layout(){
    var W=row.clientWidth;if(!W)return;
    var n=need(),lead=side(places.lead),rest=side(places.follow)+side(places.trail);
    var m=n+lead+rest<=W+.5?'chips':n+lead<=W+.5?'wrap':'menu';
    if(m==='menu'&&row.closest('.dqh-scope-host'))m='wrap';   /* 页首「标题下一行」的整行选项条（ui.page-head，T-314）：整行宽度都不够 3 枚也不退菜单，条自己横向滑 */
    if(m!==api.mode){api.mode=m;row.dataset.mode=m;if(m!=='menu')closeMenu(false);if(o.onMode)o.onMode(m)}
    brk(m,W,lead);
    edges();pill(false)}
  var raf=0,ro=new ResizeObserver(function(){cancelAnimationFrame(raf);raf=requestAnimationFrame(layout)});ro.observe(row);ro.observe(mb);o.companions.forEach(function(c){ro.observe(c.el)});   /* 伴随控件自己变宽变窄（如视图切换显示／隐藏文字）也要重算 */
  if(document.fonts&&document.fonts.ready)document.fonts.ready.then(function(){widths=null;layout();pill(false)});

  api.set=function(v){choose(v)};
  api.update=function(n){Object.assign(o,n);paint()};
  api.destroy=function(){ro.disconnect();closeMenu(false);row.remove()};
  api.row=row;
  paint();
  return api};
})();
