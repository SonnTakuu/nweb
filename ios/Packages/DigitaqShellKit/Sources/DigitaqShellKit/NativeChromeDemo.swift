import Foundation

/// 原生控件桥（约定 31）的调试声明页：`nweb-offline://chrome-demo/?preset=<名>`。
/// 不依赖任何网页：按钮切换几套声明，页面记下每条回执和 chrome.tap／chrome.layout 事件，内容按 insets 留白。
/// 打开方式：启动参数 `-NWEBChromeDemo <预设>`（full / card / overflow / hidden / none），或调试菜单「原生控件演示页」。
public enum NativeChromeDemo {
    public static let host = "chrome-demo"
    public static func url(preset: String) -> URL { URL(string: "nweb-offline://\(host)/?preset=\(preset)")! }

    public static let html = #"""
<!doctype html><html lang="zh"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>原生控件演示</title>
<style>
:root{color-scheme:light dark;--t:0px;--r:0px;--b:0px;--l:0px}
body{margin:0;font:15px -apple-system,system-ui;min-height:100vh;background:repeating-linear-gradient(135deg,rgba(0,0,0,.28) 0 6px,transparent 6px 22px),linear-gradient(160deg,#ff9a62 0%,#e2557a 35%,#6a5cff 70%,#1fb6ff 100%);background-attachment:fixed}
main{padding:calc(var(--t) + 12px) calc(var(--r) + 14px) calc(var(--b) + 14px) calc(var(--l) + 14px);transition:padding .2s}
.card{background:rgba(255,255,255,.82);border-radius:18px;padding:12px 14px;margin:0 0 12px;color:#111}
@media (prefers-color-scheme:dark){.card{background:rgba(20,20,24,.8);color:#eee}}
h1{font-size:20px;margin:0 0 6px}#st{word-break:break-all;font-size:13px}
button{font:inherit;border:0;border-radius:12px;padding:8px 12px;margin:3px;background:#111;color:#fff}
#log{font:12px ui-monospace,Menlo,monospace;white-space:pre-wrap;word-break:break-all;max-height:42vh;overflow:auto}
.stripes{height:900px;background:repeating-linear-gradient(0deg,rgba(255,255,255,.25) 0 40px,transparent 40px 80px);border-radius:18px}
</style></head><body><main>
<div class="card"><h1>原生控件演示</h1><div id="st">caps.chrome：…</div>
<div><button data-p="full">整套</button><button data-p="card">卡片窗口</button><button data-p="overflow">溢出</button><button data-p="hidden">暂时收起</button><button data-p="none">clear 交还</button></div></div>
<div class="card"><b>最近的回执与事件</b><div id="log"></div></div>
<div class="stripes"></div>
</main><script>
var logEl=document.getElementById('log'),st=document.getElementById('st'),cur='full',sel='home',lines=[];
function log(s){lines.unshift(new Date().toTimeString().slice(0,8)+' '+s);lines=lines.slice(0,14);logEl.textContent=lines.join('\n')}
var tabs={items:[{id:'home',icon:'house',label:'首页',badge:null},{id:'photos',icon:'photo.on.rectangle',label:'照片',badge:3},{id:'video',icon:'play.rectangle',label:'视频',badge:true},{id:'me',icon:'person.crop.circle',label:'我的',badge:'•'}]};
var TINT=(location.search.match(/tint=([0-9a-fA-F]{6})/)||[])[1];
function decl(p){var d=decl0(p);if(TINT)d.tint='#'+TINT;return d}
function decl0(p){
 if(p==='card')return{v:1,page:'demo.card',nav:{id:'close',role:'close',label:'关闭'},items:[],tabs:null,hidden:false};
 var items=[
  {id:'project',icon:'square.stack.3d.up',label:'项目',group:1,priority:90,style:'glass',selected:false,disabled:false,badge:null,menu:[{id:'p-nweb',label:'NWEB',icon:'square.stack.3d.up',destructive:false,checked:true},{id:'settings',label:'设置',icon:'gearshape',destructive:false}]},
  {id:'idea',icon:'lightbulb',label:'灵感',group:2,priority:70,style:'prominent',selected:false,disabled:false,badge:true,menu:null},
  {id:'chat',icon:'bubble.left.and.bubble.right',label:'聊天',group:2,priority:60,style:'glass',selected:false,disabled:false,badge:2,menu:null}];
 if(p==='overflow')items.splice(1,0,{id:'filter',icon:'line.3.horizontal.decrease',label:'筛选',group:1,priority:40,style:'glass',selected:true,disabled:false,badge:null,menu:null});
 if(p==='overflow')items=items.concat([
  {id:'share',icon:'square.and.arrow.up',label:'分享',group:3,priority:20,style:'glass',selected:false,disabled:false,badge:null,menu:null},
  {id:'ctx',icon:'gauge.with.dots.needle.50percent',label:'上下文用量',group:3,priority:10,style:'glass',selected:false,disabled:false,badge:null,menu:[{id:'rename',label:'重命名',icon:'pencil',destructive:false,checked:true},{id:'del',label:'删除',icon:'trash',destructive:true}]},
  {id:'bad',icon:'no.such.symbol.x',label:'找不到的图标',group:3,priority:5,style:'glass',selected:false,disabled:true,badge:null,menu:null},
  {id:'call',icon:'video',label:'视频通话',group:4,priority:30,style:'glass',selected:false,disabled:false,badge:null,menu:null},
  {id:'pin',icon:'pin',label:'置顶',group:4,priority:15,style:'glass',selected:false,disabled:false,badge:null,menu:null}]);
 return{v:1,page:'demo.'+p,nav:{id:'back',role:'back',label:'返回'},items:items,tabs:{items:tabs.items,selected:sel},hidden:p==='hidden'};
}
function apply(p){cur=p;
 if(!window.NWEB_NATIVE_CALL){log('没有 NWEB_NATIVE_CALL');return}
 var call=p==='none'?NWEB_NATIVE_CALL('chrome.clear',{}):NWEB_NATIVE_CALL('chrome.set',decl(p));
 call.then(function(r){log((p==='none'?'clear':'set '+p)+' → '+JSON.stringify(r));document.documentElement.classList.toggle('natchrome',p!=='none')},function(e){log('失败 '+e.message)})}
function insets(i){var s=document.documentElement.style;i=i||{};s.setProperty('--t',(i.top||0)+'px');s.setProperty('--r',(i.right||0)+'px');s.setProperty('--b',(i.bottom||0)+'px');s.setProperty('--l',(i.left||0)+'px')}
addEventListener('nwebnative',function(e){var d=e.detail||{};if(d.type!=='chrome.tap'&&d.type!=='chrome.layout')return;
 log(d.type+' '+JSON.stringify(d.payload));
 if(d.type==='chrome.layout')insets(d.payload.insets);
 if(d.type==='chrome.tap'&&d.payload.id==='tab'){sel=d.payload.tab;apply(cur)}
 if(d.type==='chrome.tap'&&d.payload.id==='close')apply('full')});
[].forEach.call(document.querySelectorAll('button[data-p]'),function(b){b.onclick=function(){apply(b.dataset.p)}});
function caps(){var c=window.NWEB_NATIVE&&NWEB_NATIVE.caps&&NWEB_NATIVE.caps.chrome;
st.textContent='caps.chrome：'+(c?JSON.stringify(c):'没有（旧外壳或已关）')+' · column '+JSON.stringify(window.NWEB_NATIVE&&NWEB_NATIVE.column);return c}
var c=caps();addEventListener('nwebnativechange',caps);
var q=(location.search.match(/preset=(\w+)/)||[])[1]||'full';if(c&&q!=='none')apply(q);
</script></body></html>
"""#
}
