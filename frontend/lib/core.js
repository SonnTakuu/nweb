
/* 控件右置（竖栏）。只在折叠屏竖向启用：Duo 内屏 669×951、Fold 8 外屏 554×827、Fold 8 内屏 821×1049（都是真机或模拟器实测的网页尺寸）。
   iPad 排除在外（iPad mini 竖向 744×1133 更瘦，另按设备再排一次）。
   实测 Duo 外屏（网页 382，右 84 归系统）和内屏横向（网页 891，右 60 归系统）那一列能画不能点，所以不放控件。
   ?dqgap=84 只给外壳的「画进右列」预览用。 */
(function(){var sf=(new URLSearchParams(location.search).get("dqsafe")||"").split(",");if(sf.length===4)["t","r","b","l"].forEach(function(k,i){document.documentElement.style.setProperty("--sim-"+k,(+sf[i]||0)+"px")})})();
(function(){var Q=matchMedia("(orientation:portrait) and (min-width:500px) and (max-width:700px) and (min-aspect-ratio:5/8), (orientation:portrait) and (min-width:701px) and (max-width:840px) and (min-aspect-ratio:74/100)"),R=document.documentElement,
  pad=/iPad/.test(navigator.userAgent)||(/Macintosh/.test(navigator.userAgent)&&navigator.maxTouchPoints>1),
  sim=+(new URLSearchParams(location.search).get("dqgap")||0);
 function upd(){R.style.setProperty("--total",(innerWidth+sim)+"px");var fp=Q.matches&&!pad;R.classList.remove("rail");R.classList.toggle("fp",fp);   /* 这套骨架不用右侧竖栏：折叠屏竖向＝底部标签栏＋左上角边栏按钮（照 Duo 上的「文件」） */R.classList.remove("away");R.classList.toggle("short",innerHeight<850);
  /* 644：「文件」App 窗口从上方栏变回底部栏时的宽度。890：横向时能固定边栏的宽度（Duo 内屏横向 891 算） */
  var tb=!fp&&innerWidth>644,pin=tb&&innerWidth>innerHeight&&innerWidth>=890,was=R.classList.contains("pin");
  R.classList.toggle("topbar",tb);R.classList.toggle("pin",pin);R.classList.toggle("sidecap",tb||fp);
  if(pin!==was||!(tb||fp))R.classList.toggle("side-open",pin)}   /* 进入固定模式默认展开；离开就收起 */
 upd();addEventListener("resize",upd);if(Q.addEventListener)Q.addEventListener("change",upd);
 /* 矮屏让位 */
 var m=document.querySelector("main"),last=0;
 m.addEventListener("scroll",function(){var y=m.scrollTop,d=y-last;
  if(!R.classList.contains("short")||R.classList.contains("rail")||R.classList.contains("topbar")){last=y;R.classList.remove("away");return}
  if(d<0||y<=24){last=y;R.classList.remove("away")}          /* 向上哪怕 1 点，立刻回来 */
  else if(d>=8){last=y;R.classList.add("away")}},{passive:true})})();
/* 折射：只在 Chromium 上做（backdrop-filter 引用 SVG 滤镜）。Safari 不支持，保持普通毛玻璃，不绕路。
   每块玻璃按自己的宽、高、圆角生成一张位移图：边缘约 12 点宽的一圈把背景往里折，中间不动。 */
(function(){var ua=navigator.userAgent;if(!/Chrome\/|Chromium\//.test(ua)||/iPhone|iPad/.test(ua)||!window.ResizeObserver)return;
 if(matchMedia("(prefers-reduced-transparency:reduce)").matches)return;
 var NS="http://www.w3.org/2000/svg",svg=document.createElementNS(NS,"svg");svg.setAttribute("width","0");svg.setAttribute("height","0");svg.style.position="absolute";
 var defs=document.createElementNS(NS,"defs");svg.appendChild(defs);document.body.appendChild(svg);var made={};
 function map(w,h,r){var K=2,B=Math.min(12,r,w/2,h/2),W=w*K,Hh=h*K,c=document.createElement("canvas");c.width=W;c.height=Hh;var x=c.getContext("2d"),im=x.createImageData(W,Hh),d=im.data;
  for(var j=0;j<Hh;j++)for(var i=0;i<W;i++){var px=(i+.5)/K,py=(j+.5)/K,qx=Math.abs(px-w/2)-(w/2-r),qy=Math.abs(py-h/2)-(h/2-r),nx=0,ny=0,dist;
    if(qx>0&&qy>0){var l=Math.sqrt(qx*qx+qy*qy)||1;dist=r-l;nx=qx/l;ny=qy/l}else if(qx>qy){dist=r-qx;nx=1}else{dist=r-qy;ny=1}
    var t=dist<0?1:dist>=B?0:1-dist/B,k=t*t*t;nx*=px<w/2?1:-1;ny*=py<h/2?1:-1;
    var o=(j*W+i)*4;d[o]=128+nx*k*127;d[o+1]=128+ny*k*127;d[o+2]=128;d[o+3]=255}
  x.putImageData(im,0,0);return c.toDataURL()}
 function N(f,e,o){var n=document.createElementNS(NS,e);for(var k in o)n.setAttribute(k,o[k]);f.appendChild(n);return n}
 function apply(el){var w=Math.round(el.offsetWidth),h=Math.round(el.offsetHeight);if(!w||!h)return;var r=Math.min(parseFloat(getComputedStyle(el).borderTopLeftRadius)||0,w/2,h/2),id="dq-lens-"+w+"-"+h+"-"+Math.round(r);
  if(!made[id]){made[id]=1;var f=N(defs,"filter",{id:id,filterUnits:"userSpaceOnUse",primitiveUnits:"userSpaceOnUse",x:0,y:0,width:w,height:h,"color-interpolation-filters":"sRGB"});
   /* 先铺一层中性灰（=不位移），位移图盖在上面：图没盖到的地方也不会把背景整块搬走 */
   N(f,"feFlood",{"flood-color":"rgb(128,128,128)",result:"n"});N(f,"feImage",{href:map(w,h,r),x:0,y:0,width:w,height:h,preserveAspectRatio:"none",result:"i"});
   var mg=N(f,"feMerge",{result:"m"});N(mg,"feMergeNode",{"in":"n"});N(mg,"feMergeNode",{"in":"i"});
   N(f,"feDisplacementMap",{"in":"SourceGraphic",in2:"m",scale:22,xChannelSelector:"R",yChannelSelector:"G"})}
  el.style.backdropFilter="blur(calc(var(--blur)*.35)) saturate(190%) url(#"+id+")"}
 var ro=new ResizeObserver(function(es){es.forEach(function(e){apply(e.target)})});
 [].forEach.call(document.querySelectorAll(".glass"),function(el){ro.observe(el)});
 window.dqLens=function(el){ro.observe(el)}})();
/* 字和图标按背景明暗自动切换：每块玻璃看自己正下方的内容，暗就用白字（.on-dark），亮就用黑字。
   取色顺序：元素上的 data-tone="dark|light" → 同源图片取样 → 背景色或渐变里各颜色的平均。滚动和尺寸变化时重算。 */
(function(){var cv=document.createElement("canvas");cv.width=cv.height=1;var cx=cv.getContext("2d",{willReadFrequently:true});
 function lum(r,g,b){return (.2126*r+.7152*g+.0722*b)/255}
 function of(el,x,y){for(var e=el;e&&e!==document.documentElement;e=e.parentElement){
   var t=e.getAttribute&&e.getAttribute("data-tone");if(t)return t==="dark"?0:1;
   if(e.tagName==="IMG"&&e.complete&&e.naturalWidth){try{var r=e.getBoundingClientRect();cx.drawImage(e,(x-r.left)/r.width*e.naturalWidth-8,(y-r.top)/r.height*e.naturalHeight-8,16,16,0,0,1,1);var d=cx.getImageData(0,0,1,1).data;return lum(d[0],d[1],d[2])}catch(_){}}
   var c=getComputedStyle(e),bi=c.backgroundImage||"",m=bi.match(/rgba?\([^)]+\)(\s+[\d.]+%)?/g);
   if(m&&m.length){   /* 渐变：算出取样点落在渐变的哪个位置，取那一处的颜色，而不是整块平均（一块上暗下亮的图，顶上其实是暗的） */
    var st=m.map(function(v){var k=v.match(/[\d.]+/g),pc=/%\s*$/.test(v)?+k[k.length-1]/100:null;return{c:[+k[0],+k[1],+k[2]],p:pc}}),N=st.length;
    if(st[0].p==null)st[0].p=0;if(st[N-1].p==null)st[N-1].p=1;
    for(var i=1;i<N-1;i++)if(st[i].p==null){var j=i;while(st[j].p==null)j++;for(var q2=i;q2<j;q2++)st[q2].p=st[i-1].p+(st[j].p-st[i-1].p)*(q2-i+1)/(j-i+1);i=j}
    var t=.5,ag=bi.match(/linear-gradient\(\s*(-?[\d.]+)deg/),R=e.getBoundingClientRect();
    if(/^linear-gradient/.test(bi)){var th=(ag?+ag[1]:180)*Math.PI/180,dx=Math.sin(th),dy=-Math.cos(th),len=Math.abs(R.width*dx)+Math.abs(R.height*dy)||1;
     t=((x-(R.left+R.width/2))*dx+(y-(R.top+R.height/2))*dy)/len+.5}
    t=Math.max(0,Math.min(1,t));var A=st[0],B=st[N-1];for(var i2=0;i2<N-1;i2++)if(t>=st[i2].p&&t<=st[i2+1].p){A=st[i2];B=st[i2+1];break}
    var f=(B.p-A.p)?(t-A.p)/(B.p-A.p):0;return lum(A.c[0]+(B.c[0]-A.c[0])*f,A.c[1]+(B.c[1]-A.c[1])*f,A.c[2]+(B.c[2]-A.c[2])*f)}
   var n=(c.backgroundColor||"").match(/[\d.]+/g);if(n&&(n.length<4||+n[3]>.5))return lum(+n[0],+n[1],+n[2])}
  return matchMedia("(prefers-color-scheme:dark)").matches?0:1}
 function run(){[].forEach.call(document.querySelectorAll(".glass:not(.on-photo):not(.side):not(.side .glass),.tone"),function(g){var r=g.getBoundingClientRect();if(!r.width)return;
   /* 横向取三点（左、中、右）平均：一个按钮可能同时压在两张图上 */
   var y=r.top+r.height/2,sum=0,cnt=0;[.25,.5,.75].forEach(function(k){var x=r.left+r.width*k,els=document.elementsFromPoint(x,y),u=null;
    for(var i=0;i<els.length;i++){if(!els[i].closest(".glass")&&!els[i].contains(g)){u=els[i];break}}   /* 跳过玻璃自己和包着它的容器，只看它底下的内容 */
    if(u){sum+=of(u,x,y);cnt++}});
   if(!cnt)return;var L=sum/cnt,dark=g.classList.contains("on-dark");
   /* 尽量保持白字，分界线在亮度 .05（试用值）：过 .05 换黑字，回到 .03 以下换回白。两个门槛之间不动，免得来回闪。第一次直接按 .78 判 */
   if(!g.dataset.tn){g.dataset.tn=1;g.classList.toggle("on-dark",L<=.05)}else if(L<.03&&!dark)g.classList.add("on-dark");else if(L>.05&&dark)g.classList.remove("on-dark")})}
 var q=0;function later(){if(!q)q=requestAnimationFrame(function(){q=0;run()})}
 document.addEventListener("scroll",later,{capture:true,passive:true});addEventListener("resize",later);addEventListener("load",later);later();window.dqTone=later})();
