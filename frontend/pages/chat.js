/*@@seg:core*/
/* ================= 聊天（Chat）：两块列表（上面 Agent，下面成员与群）、对话、资料页 =================
   数据一律经 API.chat（真实模式＝后端 /api/chat/*，演示模式＝下面的 DC 假后端，形状和后端一样），实时事件经 chev(event, data)（真实＝SSE，演示＝DC 直接调）。
   界面状态 CH：
     cv   会话表 key → 后端的 Conversation（key＝会话 id；还没有会话的单聊＝"~u"+对方用户 id，即虚拟行）
     sec  两块列表 {agents, people}：{keys 顺序, next 游标, busy, done, err}；flt＝0 全部 / 1 未读（未读时两块都由 filter=unread 的结果拆出来）
     ms   消息表 key → {items（seq 升序；发送中的本地消息排在最后，_l=1）, before 还有更早, after 还有更新, busy, ok}
     cur  当前会话 key；mode 摆法（w 宽 / m 中 / n 窄，和导航骨架同一套判定）
     me   /api/chat/me 的 assistant 能力；ty 正在输入 {key: {who, state, until}}；dl 助手流式文字 {key: {rid, text}}
   画法：imDraw() 整个重画；imPaintRows() 两块列表；imPaintMsgs() 消息；impatch(m) 只换一条消息（流式编辑原地更新）；imPaintIn() 输入条。 */
function at(days,h,m){var d=new Date();d.setDate(d.getDate()-days);d.setHours(h,m,0,0);return d.getTime()}
function ago(min){return Date.now()-min*60000}
/*@data*/
var DCN={u1:"#ff9f0a",u2:"#64d2ff",u3:"#30d158",u4:"#bf5af2",u5:"#ff6482",u6:"#5e5ce6",u7:"#ffd60a"},
 DCX={replies:["好的，收到。","哈哈可以","晚点回你","没问题，就这么定了"],stt:"帮我看看明天的天气，要不要带伞。",stt2:"我这边刚忙完，晚点给你回电话。",
  bot:function(s){return/天气|下雨|伞/.test(s)?"明天Sample City多云转小雨，最高 **17 度**，出门记得带伞。":/提醒|闹钟|叫我/.test(s)?"好的，已经设好提醒，到时间我会在这里告诉你。":/买|购物|超市|牛奶/.test(s)?"已加到购物清单：\n\n- 牛奶\n- 鸡蛋\n\n要我顺便看看附近超市今天的特价吗？":/垃圾/.test(s)?"可燃垃圾是每周二、五，资源垃圾是周三。明早 7:30 我会提醒你。":"收到，我先记下来了。需要的话可以帮你排进家庭日程。"},
  botVoice:"好的，明天早上 7:30 提醒你倒可燃垃圾。",notifyRe:"收到你的回复，我来处理。"};
function dcSeed(){var D={n:0,convs:[],files:{},allow:"all",online:true};
 function at(days,h,m){var d=new Date();d.setDate(d.getDate()-days);d.setHours(h,m,0,0);return d.getTime()}
 function ago(min){return Date.now()-min*60000}
 function cv(type,title,uids,owner){var c={id:"dc"+(++D.n)+"x"+Math.random().toString(36).slice(2,8),type:type,title:title||null,cr:ago(60*24*30),mem:{},m:[],seq:0,aread:0,creator:owner||null};
  uids.forEach(function(u){c.mem[u]={role:u===owner?"owner":"member",read:0,mu:false,hid:false,clr:0,left:false,join:0,act:c.cr,mk:false}});D.convs.push(c);return c}
 function msg(c,o){c.seq++;var m={id:"dm"+(++D.n),seq:c.seq,kind:o.k||"text",st:o.st||"user",sid:o.f||null,text:o.x==null?null:o.x,t:o.t,ed:null,ec:0,rc:null,rp:o.rp||null,file:o.file||null,vo:o.vo||null,card:o.card||null,sys:o.sys||null,cid:null,hid:{},fx:o.fx||null};
  c.m.push(m);for(var u in c.mem){var me=c.mem[u];if(!me.left)me.act=Math.max(me.act,o.t);if(o.f===u)me.read=c.seq}return m}
 function voice(sec,tr,heardBy){return{ms:sec*1000,wf:dcwave(sec*7+3),mime:"audio/wav",url:null,tr:tr||null,heard:heardBy||{}}}
 var nt=cv("notify",null,["u1"]);
 msg(nt,{st:"system",k:"card",t:at(4,10,0),card:{source:"users",title:"新成员加入",body:"DemoMemberC 加入了 workspace「家」。",action:null}});
 msg(nt,{st:"system",k:"card",t:at(1,21,30),card:{source:"storage",title:"存储空间快满了",body:"家庭相册已用 92%，建议清理「最近删除」。",action:{url:"/settings/",label:null}}});
 msg(nt,{st:"system",k:"card",t:ago(300),card:{source:"backup",title:"备份完成",body:"昨晚的照片备份已完成，共 128 张。详情见 https://dev.example.invalid/backup",action:{url:"https://dev.example.invalid/backup",label:"查看"}}});
 nt.mem.u1.read=2;
 var a1=cv("assistant","倒垃圾提醒",["u1"]);
 msg(a1,{f:"u1",t:at(1,19,0),x:"明天早上提醒我倒垃圾"});msg(a1,{st:"assistant",k:"voice",t:at(1,19,1),vo:voice(3,DCX.botVoice,{u1:1})});
 msg(a1,{st:"assistant",t:ago(400),x:"提醒：今天是**可燃垃圾日**，记得 8 点前拿出去。"});a1.aread=1;
 var a2=cv("assistant","周末去哪儿",["u1"]);a2.icon={name:"compass",color:"teal"};msg(a2,{f:"u1",t:at(3,9,10),x:"周末带Shared outing example"});msg(a2,{st:"assistant",t:at(3,9,11),x:"可以考虑：\n\n1. Sample Park动物园（上午人少）\n2. Sample Park野餐\n3. 海游馆（建议提前买票）"});a2.aread=1;a2.mem.u1.read=2;
 var pj=cv("assistant","NWEB",["u1"]);pj.bot="pm";pj.icon={name:"code",color:"indigo"};var pjq={};PJDX.seedMsgs.forEach(function(x){var mm=msg(pj,{f:x[0]==="u1"?"u1":null,st:x[0]==="u1"?"user":"assistant",t:ago(-x[2]),x:x[1]});if(x[3])pjq[x[3]]=mm.id});pj.aread=pj.seq;pj.mem.u1.read=pj.seq-1;PJDC.seed={id:pj.id,q1:pjq.q1};
 var g=cv("group","Weekend group",["u1","u5","u6","u7"],"u5");
 msg(g,{st:"system",k:"system",t:at(6,20,0),sys:{code:"group_created",actorId:"u5",userIds:[],title:null}});
 msg(g,{f:"u5",t:ago(190),x:"周六早上七点集合，车站北口。"});msg(g,{f:"u5",t:ago(189),x:"带好水和雨衣，山上可能下雨。"});msg(g,{f:"u1",t:ago(150),x:"收到，我带一点吃的"});
 msg(g,{f:"u6",k:"voice",t:ago(96),vo:voice(5,"我可能晚到十分钟，你们先走，我在第一个休息点追上。")});
 msg(g,{f:"u7",k:"image",t:ago(90),file:{id:"df1",kind:"image",mime:"image/jpeg",filename:"IMG_0421.JPG",size:1830000,url:null,width:1200,height:900,thumbnailUrl:null,n:21}});
 msg(g,{f:"u7",t:ago(89),x:"上次拍的，这次争取看到日出"});msg(g,{f:"u6",k:"voice",t:ago(80),vo:Object.assign(voice(3,"收到，我带相机。"),{ts:"pending"})});
 g.mem.u1.read=4;
 var k=cv("dm",null,["u1","u4"]);
 msg(k,{f:"u4",t:at(3,20,11),x:"周末的咖啡豆到了，你要不要分一包？"});msg(k,{f:"u1",t:at(3,20,14),x:"要！留一包浅烘的给我"});msg(k,{f:"u1",t:at(3,20,15),x:"多少钱我转你"});
 msg(k,{f:"u4",t:at(1,9,19),x:"不用啦。店的地址 https://maps.example.invalid/place ，到了打 000-0000-0000"});
 msg(k,{f:"u4",k:"voice",t:at(1,9,20),vo:Object.assign(voice(7,"我周六上午都在店里，你十点以后过来就行，到了给我打个电话。"),{ts:"failed"})});
 msg(k,{f:"u4",k:"image",t:at(1,9,21),file:{id:"df2",kind:"image",mime:"image/jpeg",filename:"IMG_0388.JPG",size:2210000,url:null,width:900,height:1200,thumbnailUrl:null,n:8}});
 k.mem.u1.read=3;k.mem.u4.read=3;
 var mk=cv("dm",null,["u1","u2"]);
 msg(mk,{f:"u2",t:at(5,18,2),x:"Sample City下雨了，你那边呢？"});msg(mk,{f:"u1",k:"voice",t:at(5,18,5),vo:Object.assign(voice(4,"这边也在下，听得到雨声吗？",{u2:1}),{tx:""})});
 msg(mk,{f:"u2",t:at(5,18,6),x:"哈哈听到了"});msg(mk,{f:"u2",t:at(5,18,10),x:"生日快乐！🎂",fx:{kind:"screen",name:"confetti"}});msg(mk,{f:"u2",t:at(5,18,11),x:"猜猜我给你寄了什么？",fx:{kind:"bubble",name:"invisible"}});msg(mk,{f:"u2",k:"image",t:at(5,18,12),file:{id:"df9",kind:"image",mime:"image/jpeg",filename:"IMG_0500.JPG",size:1500000,url:null,width:1200,height:900,thumbnailUrl:null,n:13},fx:{kind:"bubble",name:"invisible"}});msg(mk,{f:"u1",t:at(5,18,20),x:"太好了！谢谢！",fx:{kind:"bubble",name:"slam"}});msg(mk,{f:"u1",t:at(5,18,30),x:"明天一起去看展吗？详情在 www.example.com/expo"});mk.mem.u1.read=8;mk.mem.u2.read=8;
 return D}
/*@end*/
function dcwave(seed){var r=rng(seed*977+13),a=[];for(var i=0;i<48;i++)a.push(Math.round(255*Math.max(.08,Math.min(1,.25+.75*Math.abs(Math.sin(i*.55+seed))*(.45+.55*r())))));return a}
/* 演示用的一小段提示音（WAV，0.6 秒），给演示里的语音条当真实可播的音频 */
function dcwav(){if(dcwav.u)return dcwav.u;var sr=8000,n=4800,b=new ArrayBuffer(44+n),v=new DataView(b),w=function(o,s){for(var i=0;i<s.length;i++)v.setUint8(o+i,s.charCodeAt(i))};
 w(0,"RIFF");v.setUint32(4,36+n,true);w(8,"WAVEfmt ");v.setUint32(16,16,true);v.setUint16(20,1,true);v.setUint16(22,1,true);v.setUint32(24,sr,true);v.setUint32(28,sr,true);v.setUint16(32,1,true);v.setUint16(34,8,true);w(36,"data");v.setUint32(40,n,true);
 for(var i=0;i<n;i++){var e=i<400?i/400:i>n-800?(n-i)/800:1;v.setUint8(44+i,128+Math.round(Math.sin(i*2*Math.PI*440/sr)*40*e*(i<1600?1:.15)))}
 dcwav.b=new Blob([b],{type:"audio/wav"});return(dcwav.u=URL.createObjectURL(dcwav.b))}
/* ---- 演示假后端：接口形状照 05-聊天.md §4、§17（会话、消息、虚拟单聊、资料页、搜索、未读），事件照 §6.3 ---- */
var DC=(function(){var D=null,O={},CAP=99;
 function st(){if(!D)D=dcSeed();return D}
 function me(){return ME_ID}
 function now(){return Date.now()}
 function iso(ms){return ms==null?null:new Date(ms).toISOString()}
 function er(s,c){return Promise.reject(aerr(s,c))}
 function ok(x,ms){return new Promise(function(res){setTimeout(function(){res(x)},ms==null?60:ms)})}
 function usr(id){for(var i=0;i<USERS.length;i++)if(USERS[i].id===id)return USERS[i];return null}
 function uv(id){var u=usr(id);return u?{id:u.id,username:u.un,displayName:u.dn,avatarUrl:"",disabled:!!u.off}:{id:id,username:"",displayName:null,avatarUrl:"",disabled:true}}
 function allowed(uid){var a=st().allow,u=usr(uid);if(a==="all")return true;if(a==="admins")return!!u&&u.role==="admin";return Array.isArray(a)&&a.indexOf(uid)>=0}
 function conv(id){var L=st().convs;for(var i=0;i<L.length;i++)if(L[i].id===id)return L[i];return null}
 function mem(c,uid){var m=c&&c.mem[uid];return m&&!m.left?m:null}
 function vis(c,m,uid){var x=c.mem[uid];return!!x&&m.seq>Math.max(x.join,x.clr)&&!m.hid[uid]}
 function acc(uid,id){if(id==="notify")id=ntf(uid).id;var c=conv(id),x=mem(c,uid);if(!c||!x)return null;if(c.bot==="pm"&&!pjdOk(uid))return null;if(c.type==="assistant"&&!allowed(uid))return"forbid";return c}
 function ntf(uid){var L=st().convs;for(var i=0;i<L.length;i++)if(L[i].type==="notify"&&L[i].mem[uid])return L[i];
  var c={id:"dc"+(++D.n)+"n",type:"notify",title:null,cr:now(),mem:{},m:[],seq:0,aread:0};c.mem[uid]={role:"member",read:0,mu:false,hid:false,clr:0,left:false,join:0,act:c.cr,mk:false};D.convs.push(c);return c}
 function dmOf(a,b){var L=st().convs;for(var i=0;i<L.length;i++){var c=L[i];if(c.type==="dm"&&c.mem[a]&&c.mem[b])return c}return null}
 function lastVis(c,uid){for(var i=c.m.length-1;i>=0;i--)if(vis(c,c.m[i],uid))return c.m[i];return null}
 function unreadN(c,uid){var x=c.mem[uid],n=0;c.m.forEach(function(m){if(m.seq>x.read&&vis(c,m,uid)&&m.sid!==uid&&m.kind!=="system"&&!m.rc)n++});return n}
 function snip(m){if(m.rc)return null;if(m.kind==="text")return mdplain(m.text).slice(0,120);if(m.kind==="card")return m.card.title;if(m.kind==="voice")return m.vo.tr?m.vo.tr.slice(0,120):null;return null}
 function sumOf(m){if(!m)return null;var u=m.sid?usr(m.sid):null;return{id:m.id,seq:m.seq,kind:m.kind,senderType:m.st,senderId:m.sid,senderName:u?u.dn:null,snippet:m.fx&&m.fx.name==="invisible"?null:snip(m),preview:m.fx&&m.fx.name==="invisible"&&!m.rc?{kind:"effect",name:"invisible"}:null,recalled:!!m.rc,createdAt:iso(m.t),system:m.kind==="system"?m.sys.code:undefined}}
 function peerOf(c,uid){if(c.type!=="dm")return null;for(var u in c.mem)if(u!==uid)return u;return null}
 function cview(c,uid,full){var x=c.mem[uid],p=peerOf(c,uid),pu=p?usr(p):null,n=unreadN(c,uid),L=lastVis(c,uid),others=Object.keys(c.mem).filter(function(u){return u!==uid&&!c.mem[u].left}),
   all=Object.keys(c.mem).filter(function(u){return!c.mem[u].left}),send=c.type==="assistant"?allowed(uid):c.type==="dm"?!!pu&&!pu.off:true;
  return{id:c.id,type:c.type,bot:c.bot||undefined,agentKind:c.bot?"project":undefined,work:c.bot==="pm"?pjdWork(c.id):undefined,icon:c.type==="assistant"&&c.icon?c.icon:null,title:c.type==="group"||c.type==="assistant"?c.title:null,peer:p?uv(p):null,peerUserId:p,virtual:false,hasMessages:!!L,
   members:(full?all:others.slice(0,5)).map(uv),memberCount:all.length,lastMessage:sumOf(L),unread:n>0||x.mk,unreadCount:Math.min(n,CAP),more:n>CAP,markedUnread:x.mk,liveLocation:dllConv(c,uid),
   muted:c.type==="notify"?!!(DCS.set["chat.notify_mute"]):x.mu,lastSeq:c.seq,readSeq:x.read,peerReadSeq:c.type==="dm"?c.mem[p].read:c.type==="assistant"?c.aread:null,role:x.role,
   activityAt:iso(x.act),createdAt:iso(c.cr),available:c.type==="assistant"?allowed(uid):c.type==="dm"?send:true,
   can:{send:send,rename:c.type==="group"||c.type==="assistant",delete:true,addMembers:c.type==="group",removeMembers:c.type==="group"&&x.role==="owner",leave:c.type==="group"}}}
 function vview(pid){var pu=usr(pid);return{id:null,type:"dm",title:null,peer:uv(pid),peerUserId:pid,virtual:true,hasMessages:false,members:[uv(pid)],memberCount:2,lastMessage:null,unread:false,unreadCount:0,more:false,markedUnread:false,muted:false,
   lastSeq:0,readSeq:0,peerReadSeq:0,role:"member",activityAt:null,createdAt:null,available:!pu.off,can:{send:!pu.off,rename:false,delete:false,addMembers:false,removeMembers:false,leave:false}}}
 function mview(c,m,uid){var mine=m.st==="user"&&m.sid===uid,su=m.sid?usr(m.sid):null,pr=c.type==="dm"?c.mem[peerOf(c,uid)].read:c.type==="assistant"?c.aread:null,rp=null,t0=now();
  if(m.rp){var r=null;c.m.forEach(function(z){if(z.id===m.rp)r=z});rp=r&&vis(c,r,uid)?{id:r.id,seq:r.seq,kind:r.kind,sender:{type:r.st,id:r.sid,displayName:r.sid?uv(r.sid).displayName:null,avatarUrl:""},recalled:!!r.rc,snippet:r.fx&&r.fx.name==="invisible"?null:snip(r),preview:r.fx&&r.fx.name==="invisible"&&!r.rc?{kind:"effect",name:"invisible"}:null,available:true}:{id:m.rp,available:false}}
  var f=m.file;if(f&&f.n!=null&&!f.url){f=Object.assign({},f,{cls:c&&("c"+(1+((f.n*7+Math.floor(f.n/3))%9+9)%9))})}
  return{id:m.id,seq:m.seq,conversationId:c.id,kind:m.kind,sender:m.st==="user"?{type:"user",id:m.sid,displayName:su?su.dn:null,avatarUrl:"",disabled:!!(su&&su.off)}:{type:m.st,id:null,displayName:null,avatarUrl:""},
   mine:mine,clientId:mine?m.cid:undefined,effect:m.rc?null:m.fx||null,text:m.rc?null:m.kind==="voice"?null:m.text,createdAt:iso(m.t),editedAt:iso(m.ed),editCount:m.ec,recalled:!!m.rc,replyTo:rp,
   file:m.rc||m.kind==="voice"?null:f,voice:m.kind==="voice"&&!m.rc?{durationMs:m.vo.ms,waveform:m.vo.wf,mime:m.vo.mime,url:m.vo.url||dcwav(),size:m.vo.size||4844,heard:mine||!!m.vo.heard[uid],playedByPeer:mine&&c.type==="dm"?Object.keys(m.vo.heard).some(function(u){return u!==uid}):undefined,}:null,transcript:m.kind==="voice"&&!m.rc?{state:m.vo.ts||"done",text:(m.vo.ts||"done")==="done"?(m.vo.tx!=null?m.vo.tx:m.vo.tr||""):null,lang:null,reason:m.vo.ts==="failed"?"stt_http_error":m.vo.ts==="skipped"?"too_long":null}:null,
   card:m.kind==="card"&&!m.rc?{source:m.card.source,title:m.card.title,body:m.card.body||"",action:m.card.action||null}:null,system:m.kind==="system"?{code:m.sys.code,actorId:m.sys.actorId||null,userIds:m.sys.userIds||[],title:m.sys.title||null}:null,
   status:mine?(pr!=null&&m.seq<=pr?"read":"delivered"):null,can:{edit:mine&&!m.rc&&m.kind==="text"&&t0-m.t<=9e5&&m.ec<5,recall:mine&&!m.rc&&t0-m.t<=12e4,transcribe:m.kind==="voice"&&!m.rc&&/^(none|failed|skipped)$/.test(m.vo&&m.vo.ts||"")}}}
 /* 事件：只发给当前演示身份（和真实模式「按接收者生成」一样，按 ME_ID 现算视图） */
 function emit(uids,ev,fn){setTimeout(function(){var u=me();if(!u||uids.indexOf(u)<0||!O.on)return;var d=fn(u);if(d)O.on(ev,d)},0)}
 function act(c){return Object.keys(c.mem).filter(function(u){return!c.mem[u].left})}
 function pubNew(c,m,ev){emit(act(c),ev||"message.new",function(u){if(!vis(c,m,u))return null;return{conversationId:c.id,message:mview(c,m,u)}});pubUnread(c);emit(act(c),"conversation.update",function(u){return{conversation:cview(c,u)}})}
 function pubUnread(c){emit(act(c),"unread",function(u){return A0.unreadOf(u)})}
 function add(c,o){c.seq++;var m={id:"dm"+(++D.n),seq:c.seq,kind:o.kind||"text",st:o.st||"user",sid:o.sid||null,text:o.text==null?null:o.text,t:now(),ed:null,ec:0,rc:null,rp:o.rp||null,file:o.file||null,vo:o.vo||null,card:o.card||null,sys:o.sys||null,cid:o.cid||null,hid:{},fx:o.fx||null};
  c.m.push(m);act(c).forEach(function(u){var x=c.mem[u];x.act=m.t;x.hid=false;if(u===o.sid){x.read=c.seq;x.mk=false}});return m}
 function find(c,id){for(var i=0;i<c.m.length;i++)if(c.m[i].id===id)return c.m[i];return null}
 var A0={
  on:function(f){O.on=f},
  pjSay:function(cid,text){var c=conv(cid);if(!c)return null;var r=add(c,{st:"assistant",text:text});pubNew(c,r);return r.id},
  me:function(){var u=me(),pm=pjdMe(u);return ok(Object.assign(pm?{projects:pm}:{},{assistant:{allowed:allowed(u),available:allowed(u),mode:"channel",online:st().online,name:CFG.chat&&CFG.chat.assistant?CFG.chat.assistant.name:null,maxConversations:50,conversations:st().convs.filter(function(c){return c.type==="assistant"&&c.mem[u]}).length}}))},
  unreadOf:function(u){var a={count:0,unread:false},p={count:0,unread:false};st().convs.forEach(function(c){var x=mem(c,u);if(!x||x.hid||c.type==="assistant"&&!allowed(u))return;var v=cview(c,u);if(!v.unread)return;var s=c.type==="notify"||c.type==="assistant"?a:p;s.count++;s.unread=true});
   return{count:a.count+p.count,more:false,agents:{count:a.count,more:false,unread:a.unread},people:{count:p.count,more:false,unread:p.unread}}},
  unread:function(){return ok(A0.unreadOf(me()),20)},
  list:function(sec,cur,lim,flt){var u=me();lim=lim||30;var L=[];
   if(flt==="unread"){st().convs.forEach(function(c){var x=mem(c,u);if(!x||x.hid||c.type==="assistant"&&!allowed(u))return;var v=cview(c,u);if(v.unread&&(!sec||imsec(v)===sec))L.push(v)});L.sort(function(a,b){return Date.parse(b.activityAt)-Date.parse(a.activityAt)})}
   else if(sec==="agents"){var n=ntf(u);L.push(cview(n,u));st().convs.filter(function(c){return c.type==="assistant"&&mem(c,u)&&(c.bot==="pm"?pjdOk(u):allowed(u))}).map(function(c){return cview(c,u)}).sort(function(a,b){return Date.parse(b.activityAt)-Date.parse(a.activityAt)}).forEach(function(v){L.push(v)})}
   else{var A1=[],B1=[];st().convs.forEach(function(c){var x=mem(c,u);if(!x)return;if(c.type==="group"&&!x.hid)A1.push(cview(c,u));if(c.type==="dm"){var v=cview(c,u);if(v.hasMessages&&!x.hid)A1.push(v);else B1.push(v)}});
    USERS.forEach(function(x){if(x.id===u||x.off||dmOf(u,x.id))return;B1.push(vview(x.id))});
    A1.sort(function(a,b){return Date.parse(b.activityAt)-Date.parse(a.activityAt)});B1.sort(function(a,b){var x=(a.peer.displayName||a.peer.username).toLowerCase(),y=(b.peer.displayName||b.peer.username).toLowerCase();return x<y?-1:x>y?1:0});L=A1.concat(B1)}
   var i=cur?+cur:0;return ok({items:L.slice(i,i+lim),nextCursor:i+lim<L.length?String(i+lim):null},120)},
  get:function(id){var u=me(),c=acc(u,id);if(c==="forbid")return er(403,"assistant_forbidden");if(!c)return er(404,"not_found");return ok({conversation:cview(c,u,true)})},
  dm:function(pid){var u=me(),pu=usr(pid);if(!pu||pid===u)return er(404,"user_not_found");var c=dmOf(u,pid);if(c)return ok({conversation:cview(c,u,true)});if(pu.off)return er(404,"user_not_found");return ok({conversation:vview(pid)})},
  contacts:function(){var u=me();return ok({items:USERS.filter(function(x){return x.id!==u&&!x.off}).map(function(x){return uv(x.id)})})},
  profile:function(pid){var u=me(),pu=usr(pid);if(!pu)return er(404,"user_not_found");var c=dmOf(u,pid);
   return ok({user:{id:pu.id,username:pu.un,displayName:pu.dn,avatarUrl:"",role:pu.role==="admin"?"admin":"user",isAdmin:pu.role==="admin",disabled:!!pu.off},dm:{conversationId:c?c.id:null},
    commonGroups:st().convs.filter(function(g){return g.type==="group"&&mem(g,u)&&mem(g,pid)}).map(function(g){return{id:g.id,title:g.title,memberCount:act(g).length}})})},
  create:function(b){var u=me();
   if(b.type==="project"){if(!pjdOk(u))return er(400,"bad_request");b={type:"assistant",bot:"pm",title:b.title}}else if(b.bot)b={type:b.type,title:b.title};
   if(b.type==="assistant"){if(b.bot!=="pm"&&!allowed(u))return er(403,"assistant_forbidden");if(st().convs.filter(function(c){return c.type==="assistant"&&c.mem[u]}).length>=50)return er(409,"assistant_limit");
    var c={id:"dc"+(++D.n)+"a",type:"assistant",title:b.title||null,cr:now(),mem:{},m:[],seq:0,aread:0};if(b.bot==="pm"){c.bot="pm";PJD.nw(c.id)}c.mem[u]={role:"owner",read:0,mu:false,hid:false,clr:0,left:false,join:0,act:now(),mk:false};D.convs.push(c);
    emit([u],"conversation.update",function(x){return{conversation:cview(c,x)}});return ok({conversation:cview(c,u,true)},150)}
   var ids=(b.userIds||[]).filter(function(x){return x!==u});if(!ids.length||ids.some(function(x){var z=usr(x);return!z||z.off}))return er(400,"bad_members");
   var g={id:"dc"+(++D.n)+"g",type:"group",title:b.title||null,cr:now(),mem:{},m:[],seq:0,aread:0};[u].concat(ids).forEach(function(x){g.mem[x]={role:x===u?"owner":"member",read:0,mu:false,hid:false,clr:0,left:false,join:0,act:now(),mk:false}});D.convs.push(g);
   add(g,{st:"system",kind:"system",sys:{code:"group_created",actorId:u,userIds:ids}});pubNew(g,g.m[0]);return ok({conversation:cview(g,u,true)},150)},
  seticon:function(id,icon){var u=me(),c=acc(u,id);if(!c||c==="forbid")return er(404,"not_found");if(c.type!=="assistant"||icon&&SESN.indexOf(icon.name)<0)return er(400,"bad_icon");c.icon=icon?{name:icon.name,color:icon.color||null}:null;emit(act(c),"conversation.update",function(x){return{conversation:cview(c,x)}});return ok({conversation:cview(c,u,true)})},
  suggest:function(id,fields){var u=me(),c=acc(u,id);if(!c||c==="forbid")return er(404,"not_found");if(c.type!=="assistant")return er(400,"bad_request");
   setTimeout(function(){if(fields.indexOf("title")>=0){var f=c.m.filter(function(x){return x.x&&x.f})[0];c.title=String(f&&f.x||c.title||"").replace(/\s+/g," ").slice(0,10)}if(fields.indexOf("icon")>=0)c.icon={name:SESN[Math.floor(Math.random()*SESN.length)],color:SESK[Math.floor(Math.random()*8)]};
    emit(act(c),"conversation.update",function(x){return{conversation:cview(c,x)}});emit([u],"conversation.suggest",function(){return{conversationId:c.id,requestId:"demo",status:"done"}})},900);return ok({requestId:"demo"},120)},
  patch:function(id,title){var u=me(),c=acc(u,id);if(!c||c==="forbid")return er(404,"not_found");if(c.type!=="group"&&c.type!=="assistant")return er(400,"not_group");title=String(title||"").trim();if(title.length>64)return er(400,"bad_title");c.title=title||null;
   if(c.type==="group"){add(c,{st:"system",kind:"system",sys:{code:"group_renamed",actorId:u,title:c.title}});pubNew(c,c.m[c.m.length-1])}else emit(act(c),"conversation.update",function(x){return{conversation:cview(c,x)}});return ok({conversation:cview(c,u,true)})},
  remove:function(id){var u=me(),c=acc(u,id);if(!c||c==="forbid")return er(404,"not_found");
   if(c.type==="assistant"){D.convs.splice(D.convs.indexOf(c),1);emit([u],"conversation.remove",function(){return{conversationId:c.id}});return ok({ok:true,purged:true})}
   var x=c.mem[u];x.hid=true;x.clr=c.seq;x.mk=false;x.read=c.seq;
   emit([u],c.type==="dm"?"conversation.update":"conversation.remove",function(z){return c.type==="dm"?{conversation:cview(c,z)}:{conversationId:c.id}});pubUnread(c);return ok({ok:true})},
  batch:function(ids,a){var u=me(),n=0,sk=[];ids.forEach(function(id){var c=acc(u,id);if(!c||c==="forbid"){sk.push(id);return}var x=c.mem[u];n++;
    if(a==="read"){x.read=c.seq;x.mk=false}else if(a==="unread")x.mk=true;else if(a==="mute"||a==="unmute"){if(c.type==="notify")DCS.set["chat.notify_mute"]=a==="mute";else x.mu=a==="mute"}
    else if(a==="delete"){if(c.type==="assistant"){D.convs.splice(D.convs.indexOf(c),1);emit([u],"conversation.remove",function(){return{conversationId:c.id}});return}x.hid=true;x.clr=c.seq;x.read=c.seq;x.mk=false}
    emit([u],a==="delete"&&c.type!=="dm"?"conversation.remove":"conversation.update",function(z){return a==="delete"&&c.type!=="dm"?{conversationId:c.id}:{conversation:cview(c,z)}});pubUnread(c)});return ok({updated:n,skipped:sk})},
  members:function(id,ids){var u=me(),c=acc(u,id);if(!c||c==="forbid")return er(404,"not_found");if(c.type!=="group")return er(400,"not_group");var ad=[];
   ids.forEach(function(x){var z=usr(x);if(!z||z.off)return;var m=c.mem[x];if(m&&!m.left)return;c.mem[x]={role:"member",read:c.seq,mu:false,hid:false,clr:0,left:false,join:c.seq,act:now(),mk:false};ad.push(x)});
   if(ad.length){add(c,{st:"system",kind:"system",sys:{code:"members_added",actorId:u,userIds:ad}});pubNew(c,c.m[c.m.length-1])}return ok({conversation:cview(c,u,true),added:ad})},
  kick:function(id,pid){var u=me(),c=acc(u,id);if(!c||c==="forbid")return er(404,"not_found");if(c.type!=="group")return er(400,"not_group");var x=c.mem[pid];if(!x||x.left)return er(404,"member_not_found");
   if(pid!==u&&c.mem[u].role!=="owner")return er(403,"forbidden");var was=act(c);add(c,{st:"system",kind:"system",sys:{code:pid===u?"member_left":"member_removed",actorId:u,userIds:[pid]}});x.left=true;
   if(x.role==="owner"){x.role="member";var nx=act(c)[0];if(nx)c.mem[nx].role="owner"}var m=c.m[c.m.length-1];
   emit(was.filter(function(z){return z!==pid}),"message.new",function(z){return{conversationId:c.id,message:mview(c,m,z)}});emit([pid],"conversation.remove",function(){return{conversationId:c.id}});
   emit(act(c),"conversation.update",function(z){return{conversation:cview(c,z)}});return ok({ok:true})},
  mute:function(id,v){var u=me(),c=acc(u,id);if(!c||c==="forbid")return er(404,"not_found");if(c.type==="notify")DCS.set["chat.notify_mute"]=v;else c.mem[u].mu=v;emit([u],"conversation.update",function(z){return{conversation:cview(c,z)}});return ok({conversation:cview(c,u)})},
  read:function(id,seq){var u=me(),c=acc(u,id);if(!c||c==="forbid")return er(404,"not_found");var x=c.mem[u];x.read=Math.max(x.read,Math.min(seq,c.seq));x.mk=false;
   emit(act(c),"read",function(){return{conversationId:c.id,userId:u,seq:x.read}});pubUnread(c);return ok({conversationId:c.id,readSeq:x.read},20)},
  markUnread:function(id){var u=me(),c=acc(u,id);if(!c||c==="forbid")return er(404,"not_found");c.mem[u].mk=true;pubUnread(c);return ok({conversation:cview(c,u)})},
  typing:function(){return ok({ok:true,sent:true},10)},
  messages:function(id,o){var u=me(),c=acc(u,id);if(c==="forbid")return er(403,"assistant_forbidden");if(!c)return er(404,"not_found");var L=c.m.filter(function(m){return vis(c,m,u)}),lim=o.limit||30,a,b,hb,ha;
   if(o.after!=null){a=L.filter(function(m){return m.seq>o.after});ha=a.length>lim;a=a.slice(0,lim);hb=L.length&&a.length?L[0].seq<a[0].seq:L.some(function(m){return m.seq<=o.after})}
   else{b=o.before!=null?L.filter(function(m){return m.seq<o.before}):L;hb=b.length>lim;a=b.slice(Math.max(0,b.length-lim));ha=o.before!=null&&L.some(function(m){return m.seq>=o.before})}
   return ok({items:a.map(function(m){return mview(c,m,u)}),hasMoreBefore:hb,hasMoreAfter:!!ha,conversation:{id:c.id,lastSeq:c.seq,readSeq:c.mem[u].read,peerReadSeq:cview(c,u).peerReadSeq}},140)},
  send:function(id,b,peer){var u=me(),c;
   if(peer!=null){var pu=usr(peer);if(!pu||pu.off||peer===u)return er(404,"user_not_found");c=dmOf(u,peer);
    if(!c){c={id:"dc"+(++D.n)+"d",type:"dm",title:null,cr:now(),mem:{},m:[],seq:0,aread:0};[u,peer].forEach(function(x){c.mem[x]={role:"member",read:0,mu:false,hid:false,clr:0,left:false,join:0,act:now(),mk:false}});D.convs.push(c);
     emit([u,peer],"conversation.update",function(z){return{conversation:cview(c,z)}})}}
   else{c=acc(u,id);if(c==="forbid")return er(403,"assistant_forbidden");if(!c)return er(404,"not_found")}
   if(!/^[A-Za-z0-9_-]{8,64}$/.test(b.clientId||""))return er(400,"bad_client_id");
   var dup=null;c.m.forEach(function(m){if(m.cid===b.clientId&&m.sid===u)dup=m});if(dup)return ok({message:mview(c,dup,u)});
   if(c.type==="dm"){var pr=usr(peerOf(c,u));if(!pr||pr.off)return er(403,"peer_disabled")}
   var tx=b.kind==="text"?String(b.text||"").trim():null;if(b.kind==="text"&&!tx)return er(400,"empty_message");if(tx&&Array.from(tx).length>4000)return er(400,"message_too_long");
   var f=b.fileId?st().files[b.fileId]:null;if(b.kind!=="text"&&!f)return er(400,"bad_file");
   if(b.kind==="voice"&&(!b.voice||b.voice.durationMs<300||b.voice.durationMs>300000))return er(400,"bad_voice_duration");
   if(b.effect!=null){var ef=b.effect;if(typeof ef!=="object"||Object.keys(ef).sort().join()!=="kind,name"||!(ef.kind==="bubble"&&FXB.indexOf(ef.name)>=0||ef.kind==="screen"&&FXS.indexOf(ef.name)>=0))return er(400,"bad_effect");if(fxAllowed(b.kind).indexOf(ef.kind)<0)return er(400,"effect_not_allowed")}
   var m=add(c,{fx:b.effect?{kind:b.effect.kind,name:b.effect.name}:null,sid:u,kind:b.kind,text:tx,rp:b.replyTo||null,cid:b.clientId,file:b.kind==="voice"?null:f,vo:b.kind==="voice"?{ms:b.voice.durationMs,wf:b.voice.waveform||null,mime:f.mime,url:f.url,size:f.size,tr:null,ts:"pending",heard:{}}:null});
   if(m.kind==="voice")setTimeout(function(){m.vo.ts="done";m.vo.tx=DCX.stt2;pubNew(c,m,"message.update")},1500);
   if(f)delete st().files[b.fileId];
   if(c.type==="assistant"&&!c.title&&tx){var tt=tx.replace(/\s+/g," ").trim(),cp=Array.from(tt);c.title=cp.length>24?cp.slice(0,24).join("")+"…":tt}
   pubNew(c,m);dcSim(c,m,u);return ok({message:mview(c,m,u)},220)},
  edit:function(id,mid,text){var u=me(),c=acc(u,id);if(!c||c==="forbid")return er(404,"not_found");var m=find(c,mid);if(!m||!vis(c,m,u))return er(404,"not_found");if(m.sid!==u)return er(403,"forbidden");
   if(m.kind!=="text"||m.rc)return er(400,"not_editable");if(now()-m.t>9e5)return er(400,"edit_window_passed");if(m.ec>=5)return er(400,"edit_limit");text=String(text||"").trim();if(!text)return er(400,"empty_message");
   m.text=text;m.ec++;m.ed=now();pubNew(c,m,"message.update");return ok({message:mview(c,m,u)})},
  treat:function(){return er(404,"not_found")},   /* 演示数据里没有要猫条消息 */
  del:function(id,mid,all){var u=me(),c=acc(u,id);if(!c||c==="forbid")return er(404,"not_found");var m=find(c,mid);if(!m||!vis(c,m,u))return er(404,"not_found");
   if(all){if(m.sid!==u)return er(403,"forbidden");if(now()-m.t>12e4)return er(400,"recall_window_passed");m.rc=now();m.text=null;m.file=null;m.fx=null;if(m.vo){m.vo.tr=null}pubNew(c,m,"message.update")}
   else{m.hid[u]=1;emit([u],"message.hide",function(){return{conversationId:c.id,messageId:m.id}})}return ok({ok:true})},
  heard:function(id,mid){var u=me(),c=acc(u,id);if(!c||c==="forbid")return er(404,"not_found");var m=find(c,mid);if(!m||m.kind!=="voice")return er(400,"not_voice");m.vo.heard[u]=1;
   emit(act(c),"voice.heard",function(){return{conversationId:c.id,messageId:m.id,userId:u}});return ok({ok:true,heard:true},20)},
  transcribe:function(id,mid){var u=me(),c=null;st().convs.forEach(function(x){if(find(x,mid))c=x});if(!c||!acc(u,c.id)||acc(u,c.id)==="forbid")return er(404,"not_found");var m=find(c,mid);if(!m||m.kind!=="voice"||m.rc)return er(400,"not_voice");
   var st0=m.vo.ts||"done";if(st0==="done"||st0==="pending")return ok({transcript:mview(c,m,u).transcript,queued:false},30);
   m.vo.ts="pending";pubNew(c,m,"message.update");setTimeout(function(){m.vo.ts="done";m.vo.tx=m.vo.tr||(m.sid===u?DCX.stt2:DCX.stt);pubNew(c,m,"message.update")},1500);return ok({transcript:mview(c,m,u).transcript,queued:true},120)},
  upload:function(id,file,kind,peer,prog){var u=me(),c=null;if(peer!=null){c=dmOf(u,peer)}else{c=acc(u,id);if(!c||c==="forbid")return{p:er(404,"not_found"),abort:noop}}
   var tm,f=0,ab=false,p=new Promise(function(res,rej){tm=setInterval(function(){if(ab){clearInterval(tm);rej(aerr(0,"aborted"));return}f=Math.min(1,f+.34);prog&&prog(f);
    if(f>=1){clearInterval(tm);var url=URL.createObjectURL(file),fid="du"+(++D.n),o={id:fid,kind:kind,mime:file.type||"application/octet-stream",filename:file.name||"file",size:file.size,url:url,width:null,height:null,thumbnailUrl:kind==="image"?url:null};
     var fin=function(){st().files[fid]=o;res({file:o})};if(kind==="image"){var im=new Image();im.onload=function(){o.width=im.naturalWidth;o.height=im.naturalHeight;fin()};im.onerror=fin;im.src=url}else fin()}},110)});
   return{p:p,abort:function(){ab=true}}},
  search:function(q){var u=me(),ql=q.toLowerCase(),cs=[],ms=[];st().convs.forEach(function(c){var x=mem(c,u);if(!x||c.type==="assistant"&&!allowed(u))return;
    var nm=c.type==="group"?c.title||"":c.type==="dm"?(usr(peerOf(c,u))||{}).dn||"":c.type==="assistant"?c.title||"":"";if(nm&&nm.toLowerCase().indexOf(ql)>=0)cs.push(cview(c,u));
    c.m.forEach(function(m){if(!vis(c,m,u)||m.rc||m.kind==="system")return;var hh=dsrhit(m,ql);if(hh){var mv=mview(c,m,u);mv.hit=hh.hit;ms.push(mv)}})});
   ms.sort(function(a,b){return Date.parse(b.createdAt)-Date.parse(a.createdAt)});return ok({conversations:cs,messages:{items:ms.slice(0,20),nextCursor:null},engine:Array.from(q).length<3?"like":"fts5"},160)},
  allow:function(v){if(v!==undefined){st().allow=v;return ok({allow:v})}return ok({allow:st().allow})},
  conv:conv,find:find,add:add,pubNew:pubNew,emit:emit,act:act,mview:mview,cview:cview,usr:usr,st:st,reset:function(){D=null}};
 /* 演示里对方和助手的反应：单聊对方 1.4 秒后已读、2.6 秒后回一句；群里有人回；助手先「正在输入」，再流式写出（同一条消息原地编辑），语音进语音出 */
 function dcSim(c,m,u){
  if(c.type==="assistant"||c.type==="notify"){if(c.type==="notify"&&!allowed(u))return;
   emit([u],"assistant.status",function(){return{conversationId:c.id,stage:"queued",online:true}});
   setTimeout(function(){c.aread=m.seq;emit([u],"read",function(){return{conversationId:c.id,userId:null,agent:true,seq:m.seq}});emit([u],"typing",function(){return{conversationId:c.id,sender:{type:"assistant"},state:m.kind==="voice"?"recording":"typing",ttlMs:6000}})},400);
   if(c.type==="notify"){setTimeout(function(){var r=add(c,{st:"assistant",text:DCX.notifyRe,rp:m.id});pubNew(c,r);emit([u],"assistant.status",function(){return{conversationId:c.id,stage:"done"}})},1300);return}
   if(m.kind==="voice"){setTimeout(function(){var r=add(c,{st:"assistant",kind:"voice",rp:m.id,vo:{ms:600,wf:[30,80,160,220,160,90,40,20],mime:"audio/wav",url:dcwav(),size:4844,tr:DCX.botVoice,heard:{}}});pubNew(c,r);
     emit([u],"typing",function(){return{conversationId:c.id,sender:{type:"assistant"},state:"idle",ttlMs:0}});emit([u],"assistant.status",function(){return{conversationId:c.id,stage:"done"}})},1500);return}
   var full=c.bot==="pm"?pjdReply(c,m):DCX.bot((m.text||"")+""),parts=[full.slice(0,Math.ceil(full.length/3)),full.slice(0,Math.ceil(full.length*2/3)),full];
   setTimeout(function(){var r=add(c,{st:"assistant",text:parts[0],rp:m.id});pubNew(c,r);
    setTimeout(function(){r.text=parts[1];r.ec++;pubNew(c,r,"message.update");
     setTimeout(function(){r.text=parts[2];r.ec++;pubNew(c,r,"message.update");emit([u],"typing",function(){return{conversationId:c.id,sender:{type:"assistant"},state:"idle",ttlMs:0}});emit([u],"assistant.status",function(){return{conversationId:c.id,stage:"done"}})},700)},700)},1100);return}
  if(c.type==="dm"){var p=peerOf(c,u);setTimeout(function(){if(!conv(c.id))return;c.mem[p].read=c.seq;emit([u],"read",function(){return{conversationId:c.id,userId:p,seq:c.seq}})},1400);
   setTimeout(function(){if(!conv(c.id))return;emit([u],"typing",function(){return{conversationId:c.id,sender:{type:"user",id:p,displayName:usr(p).dn},ttlMs:6000}})},1700);
   setTimeout(function(){if(!conv(c.id))return;var r=add(c,{sid:p,text:DCX.replies[c.seq%DCX.replies.length]});pubNew(c,r)},2800)}
  else if(c.type==="group"){var q=act(c).filter(function(x){return x!==u})[0];if(q)setTimeout(function(){if(!conv(c.id))return;var r=add(c,{sid:q,text:DCX.replies[3]});pubNew(c,r)},2800)}}
 return A0})();
/* 演示模式下聊天的用户设置（真实模式在后端 /api/settings 的 chat.* 键） */
var DCS={set:{"chat.notify_mute":false}};
var IMSEL=function(){return'<button data-act="read">'+IC.mailo+t("chat.markRead")+'</button><button data-act="mute">'+IC.belloff+t("chat.mute")+'</button><button class="red" data-act="del">'+IC.trash+t("common.delete")+"</button>"},
    SELB=function(){var px=phxSelB();if(px!=null)return px;if(API.live&&S.g<2)return'<button data-act="fav">'+IC.heart+t("common.favorite")+'</button><button data-act="read">'+IC.okc+t(S.g?"video.markWatched":"photos.markRead")+"</button>";return'<button data-act="share">'+IC.share+t("common.share")+'</button><button data-act="fav">'+IC.heart+t("common.favorite")+'</button><button class="red" data-act="del">'+IC.trash+t("common.delete")+"</button>"},
    IMFLT=[[K("common.all"),"msg"],[K("chat.flt.unread"),"mailu"]];
function imS0(){return{keys:[],next:null,busy:false,done:false,err:null}}
var CH={cv:{},sec:{agents:imS0(),people:imS0()},su:imS0(),flt:0,ms:{},cur:null,mode:null,me:null,q:"",fnd:false,sr:null,rp:null,ed:null,rec:null,pl:null,draft:{},ty:{},dl:{},sw:null,lp:null,eat:0,mic:null,
    out:[],gen:0,un:null,sttOff:false,seen:{},rd:{},conn:null,es:null,lastId:"",bo:0,hid:0,loaded:false};
function imesc(s){return String(s==null?"":s).replace(/[&<>"]/g,function(ch){return{"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[ch]})}
function imd0(t){var d=new Date(t);d.setHours(0,0,0,0);return d.getTime()}
function imdd(t){return Math.round((imd0(Date.now())-imd0(t))/864e5)}
function hm(ts){return fdate(ts,{hour:"numeric",minute:"2-digit"})}
function imlt(ts){var n=imdd(ts);return n<=0?hm(ts):n===1?frel(-1,"day"):n<7?fdate(ts,{weekday:"long"}):fdate(ts,{year:"numeric",month:"numeric",day:"numeric"})}
function imsepT(ts){var n=imdd(ts);return"<b>"+(n<=0?frel(0,"day"):n===1?frel(-1,"day"):n<7?fdate(ts,{weekday:"long"}):fdate(ts,{month:"long",day:"numeric"}))+"</b> "+hm(ts)}
function imms0(x){return typeof x==="number"?x:x?Date.parse(x):0}
/* 文字里的网址、电话变成链接 */
function imlink(s){return imesc(s).replace(/(https?:\/\/[\w\-.~:\/?#@!$&;%=+]*[\w\/=#]|www\.[\w\-.~:\/?#@!$&;%=+]*[\w\/=#]|\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:link|com|jp|net|org)(?:\/[\w\-.\/]*)?|(?:\+\d{1,3} ?)?0\d{1,4}-\d{2,4}-\d{3,4})/gi,function(u){
  var tel=/^[+0-9]/.test(u)&&!/[a-z]/i.test(u);return'<a href="'+(tel?"tel:"+u.replace(/[ -]/g,""):/^https?:/i.test(u)?u:"https://"+u)+'"'+(tel?"":' target="_blank" rel="noopener"')+">"+u+"</a>"})}
function imhl(t,q){t=String(t==null?"":t);if(!q)return imesc(t);var lo=t.toLowerCase(),ql=q.toLowerCase(),h="",i=0,j;while((j=lo.indexOf(ql,i))>=0){h+=imesc(t.slice(i,j))+"<mark>"+imesc(t.slice(j,j+q.length))+"</mark>";i=j+q.length}return h+imesc(t.slice(i))}
function imsnip(t,q){t=String(t||"");var i=t.toLowerCase().indexOf(q.toLowerCase());return i>14?"…"+t.slice(i-8):t}
function imuuid(){try{if(crypto.randomUUID)return crypto.randomUUID()}catch(_){}var s="";for(var i=0;i<4;i++)s+=Math.random().toString(36).slice(2,10);return s.slice(0,32)}
/* ---- 会话：key、名字、头像、所在的块 ---- */
function ck(v){return v.id?String(v.id):"~u"+v.peerUserId}
function imc(k){return k?CH.cv[k]||null:null}
function imsec(v){return v.type==="notify"||v.type==="assistant"?"agents":"people"}
function imMe(){var u=meU();return u?u.id:null}
function imMine(id){var me=imMe();return me!=null&&String(id)===String(me)}
function imBotName(){return asstNm()}
function imuname(u){return u?(u.displayName||u.username||t("chat.unknownUser")):t("chat.unknownUser")}
function imname(v){if(!v)return"";if(v.type==="notify")return t("chat.notice.name");if(v.type==="assistant")return v.title||t("chat.agent.untitled");
 if(v.type==="group")return v.title||fjoin((v.members||[]).filter(function(u){return!imMine(u.id)}).map(imuname))||t("chat.kind.groupName");return imuname(v.peer)}
/* 头像渐变取素材库 token.color 的 --av1a…--av7b（橙蓝绿紫红靛黄），白色首字 ≥4.5:1 */var IMG=[1,2,3,4,5,6,7].map(function(n){return["var(--av"+n+"a)","var(--av"+n+"b)"]});
function imhash(x){x=String(x);var h=0;for(var i=0;i<x.length;i++)h=(h*31+x.charCodeAt(i))|0;return Math.abs(h)}
function imuav(u){if(!u)return'<i class="imav gp">'+IC.users+"</i>";var g=IMG[imhash(u.id)%IMG.length];
 return'<i class="imav'+(u.disabled?" off":"")+'" style="background:linear-gradient(160deg,'+g[0]+","+g[1]+')">'+(u.avatarUrl?'<img src="'+imesc(u.avatarUrl)+'" alt="">':imesc(Array.from(imuname(u))[0]||"?"))+"</i>"}
var SIC={"calendar":{{I:calendar}},"clock":{{I:clock}},"list-todo":{{I:list-todo}},"shopping-bag":{{I:shopping-bag}},"shopping-cart":{{I:shopping-cart}},"coffee":{{I:coffee}},"utensils":{{I:utensils}},"cooking-pot":{{I:cooking-pot}},"plane":{{I:plane}},"train":{{I:train}},"car":{{I:car}},"map":{{I:map}},"compass":{{I:compass}},"book":{{I:book}},"book-open":{{I:book-open}},"graduation-cap":{{I:graduation-cap}},"wallet":{{I:wallet}},"piggy-bank":{{I:piggy-bank}},"house":{{I:house}},"washing-machine":{{I:washing-machine}},"sprout":{{I:sprout}},"heart":{{I:heart}},"heart-pulse":{{I:heart-pulse}},"baby":{{I:baby}},"paw-print":{{I:paw-print}},"cat":{{I:cat}},"dog":{{I:dog}},"code":{{I:code}},"terminal":{{I:terminal}},"pencil":{{I:pencil}},"notebook-pen":{{I:notebook-pen}},"music":{{I:music}},"headphones":{{I:headphones}},"film":{{I:film}},"camera":{{I:camera}},"image":{{I:image}},"sun":{{I:sun}},"cloud":{{I:cloud}},"gift":{{I:gift}},"lightbulb":{{I:lightbulb}},"sparkles":{{I:sparkles}},"star":{{I:star}},"briefcase":{{I:briefcase}},"dumbbell":{{I:dumbbell}},"palette":{{I:palette}},"gamepad-2":{{I:gamepad-2}},"globe":{{I:globe}},"leaf":{{I:leaf}}},SESN=["calendar", "clock", "list-todo", "shopping-bag", "shopping-cart", "coffee", "utensils", "cooking-pot", "plane", "train", "car", "map", "compass", "book", "book-open", "graduation-cap", "wallet", "piggy-bank", "house", "washing-machine", "sprout", "heart", "heart-pulse", "baby", "paw-print", "cat", "dog", "code", "terminal", "pencil", "notebook-pen", "music", "headphones", "film", "camera", "image", "sun", "cloud", "gift", "lightbulb", "sparkles", "star", "briefcase", "dumbbell", "palette", "gamepad-2", "globe", "leaf"],SESC={rose:"#f0527a",orange:"#f2812f",amber:"#d99a16",green:"#2fa85c",teal:"#1f9e9e",blue:"#2f7df0",indigo:"#5b62e6",violet:"#9a57e0"},SESK=["rose","orange","amber","green","teal","blue","indigo","violet"];
function sesCol(v){if(v.icon&&SESC[v.icon.color])return v.icon.color;var h=2166136261,s=String(v.id||v.key||""),i;for(i=0;i<s.length;){var c=s.codePointAt(i);h=Math.imul(h^c,16777619);i+=c>65535?2:1}return SESK[(h>>>0)%8]}
function sesTxt(tl){tl=String(tl||"").trim();if(!tl)return"";var cp=Array.from(tl),c0=cp[0].codePointAt(0);if(c0>=0x2E80)return cp.slice(0,3).join("");var m=/^[A-Za-z0-9\u00C0-\u024F]+/.exec(tl);return m?m[0].slice(0,4):cp.slice(0,2).join("")}
function sesAv(v){var col=SESC[sesCol(v)];if(v.icon&&SIC[v.icon.name])return'<i class="imav ai ses" style="background:'+col+'">'+SIC[v.icon.name]+"</i>";var tx=sesTxt(v.title);if(tx)return'<i class="imav ai ses txt n'+Array.from(tx).length+(tx.charCodeAt(0)<0x2E80?" lt":"")+'" style="background:'+col+'">'+imesc(tx)+"</i>";return""}
function imav(v){if(v.type==="assistant"){var sv=v.icon||!asstAv()?sesAv(v):"";if(sv)return sv}if(v.type==="notify")return'<i class="imav nt">'+IC.bell+"</i>";if(v.type==="assistant"){var au=asstAv();return au?'<i class="imav ai img"><img src="'+mdesc(au)+'" alt=""></i>':'<i class="imav ai">'+IC.spark+"</i>"}if(v.type==="group")return'<i class="imav gp">'+IC.users+"</i>";return imuav(v.peer)}
function imAsst(){return CH.me&&CH.me.assistant||{allowed:false,available:false,online:false,mode:"off"}}
function imCanNew(){var a=imAsst();return!!(a.allowed&&a.available)}
function imOffline(v){var a=imAsst();return v&&v.type==="assistant"&&a.mode==="channel"&&!a.online}
/* 列表行的摘要：发送者、内容（图片 / 文件 / 语音按种类出字典词）、系统消息按 code */
function imsys(s,v){if(!s)return"";var code=s.code||s,who=function(id){if(imMine(id))return t("chat.you");var u=(v&&v.members||[]).filter(function(x){return String(x.id)===String(id)})[0];return u?imuname(u):t("chat.someone")};
 var names=function(L){return fjoin((L||[]).map(who))};
 if(code==="group_created")return t("chat.sys.created",{name:who(s.actorId)});if(code==="group_renamed")return s.title?t("chat.sys.renamed",{name:who(s.actorId),title:s.title}):t("chat.sys.renamedOff",{name:who(s.actorId)});
 if(code==="members_added")return t("chat.sys.added",{name:who(s.actorId),who:names(s.userIds)});if(code==="member_left")return t("chat.sys.left",{name:who(s.actorId)});
 if(code==="member_removed")return t("chat.sys.removed",{name:who(s.actorId),who:names(s.userIds)});if(code==="assistant_no_response")return t("chat.sys.noResponse");if(code==="mediation_on"||code==="mediation_off")return t(code==="mediation_on"?"chat.sys.medOn":"chat.sys.medOff",{name:imMine(s.actorId)?t("chat.med.you"):who(s.actorId)});if(code==="live_location_started")return t("chat.live.system.started",{name:who(s.actorId)});if(code==="live_location_ended")return s.reason==="turned_off"?t("chat.live.system.ended.turned_off"):tk("chat.live.system.ended."+(s.reason||""),t("chat.live.system.ended",{name:who(s.actorId)})).replace("{name}",who(s.actorId));return t("chat.sys.misc")}
function imkindw(kind,snip){return kind==="image"?t("chat.photo"):kind==="file"?t("chat.file"):kind==="voice"?(snip||t("chat.voice")):kind==="card"?(snip||t("chat.card")):snip||""}
/* Markdown → 纯文本（照后端 render-html.mjs 的 plainText：去掉标题井号、列表符号、强调、代码围栏、链接只留文字、引用、表格单元格用空格隔开、图片留 alt）。只给演示后端做摘要用 */
function mdplain(s){var L=String(s||"").replace(/\r\n?/g,"\n").split("\n"),out=[];L.forEach(function(l){if(/^\s{0,3}(`{3,}|~{3,})/.test(l))return;if(/^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(l)&&/-/.test(l)&&/\|/.test(l))return;
  l=l.replace(/^\s{0,3}#{1,6}\s+/,"").replace(/^\s{0,3}>\s?/,"").replace(/^\s*([-*+]|\d{1,9}[.)])\s+(\[[ xX]\]\s+)?/,"");if(/\|/.test(l))l=l.replace(/^\s*\|/,"").replace(/\|\s*$/,"").split("|").map(function(c){return c.trim()}).join(" ");
  l=l.replace(/!\[([^\]]*)\]\([^)]*\)/g,"$1").replace(/\[([^\]]*)\]\([^)]*\)/g,"$1").replace(/(\*\*|__|~~|==)(?=\S)([^\n]*?\S)\1/g,"$2").replace(/(\*|_)(?=\S)([^\n*_]*?\S)\1/g,"$2").replace(/`+([^`]*)`+/g,"$1");out.push(l)});
 return out.join(" ").replace(/\s+/g," ").trim()}
function implain(s){return String(s||"").replace(/!?\[([^\]]*)\]\([^)]*\)/g,"$1").replace(/[*_`~#>|]+/g,"").replace(/^\s*[-+]\s+/gm,"").replace(/\s+/g," ").trim()}
function impv(v){var L=v.lastMessage;if(!L)return null;if(L.kind==="system")return imsys(L.system,v);
 if(L.recalled)return L.senderId!=null&&imMine(L.senderId)?t("chat.recalledMine"):t("chat.recalledPv");
 var who=v.type==="group"&&L.senderType==="user"&&!imMine(L.senderId)&&L.senderName?t("chat.from",{name:L.senderName}):v.type!=="notify"&&L.senderType==="user"&&imMine(L.senderId)&&v.type!=="assistant"?t("chat.from",{name:t("chat.you")}):"";
 return who+(L.preview&&L.preview.kind==="effect"&&L.preview.name==="invisible"?t("chat.effect.preview.invisible"):imkindw(L.kind,L.snippet))}
function imtime(v){return imms0(v.lastMessage&&v.lastMessage.createdAt||v.activityAt)}
/* ---- 两块列表的数据 ---- */
function imput(v,keep){var k=ck(v),o=CH.cv[k];if(o&&keep&&o.members&&v.members&&v.members.length<v.memberCount&&o.members.length===v.memberCount)v.members=o.members;CH.cv[k]=v;return k}   /* 列表视图的成员只有前 5 个（不含自己）：已有完整成员（详情）且人数对得上时保留完整的 */
function imunkey(k){["agents","people"].forEach(function(s){var L=CH.sec[s].keys,i=L.indexOf(k);if(i>=0)L.splice(i,1)})}
/* 有新活动的会话挪到它那一块的最前（Agent 块里通知会话固定第一；成员块里没有消息的排在后面按名字） */
function imtop(k){var v=CH.cv[k];if(!v)return;var s=imsec(v),L=CH.sec[s].keys,i=L.indexOf(k);if(i>=0)L.splice(i,1);
 if(CH.flt&&!v.unread)return;var at=0;if(s==="agents"&&v.type!=="notify"&&L[0]&&imc(L[0])&&imc(L[0]).type==="notify")at=1;if(v.type==="notify")at=0;L.splice(at,0,k)}
function imreload(){CH.gen++;CH.sec.agents=imS0();CH.sec.people=imS0();CH.su=imS0();imload("agents",false);imload("people",false)}
function imload(sec,more){var S1=CH.sec[sec];if(S1.busy||more&&(S1.done||!S1.next))return;var g=CH.gen;S1.busy=true;S1.err=null;
 API.chat.list(sec,more?S1.next:null,CH.flt?"unread":null).then(function(r){if(g!==CH.gen)return;S1.busy=false;if(!more)S1.keys=[];
   (r.items||[]).forEach(function(v){var k=imput(v,true);if(S1.keys.indexOf(k)<0)S1.keys.push(k)});S1.next=r.nextCursor||null;S1.done=!S1.next;var first=!CH.loaded;CH.loaded=true;if(first&&!CH.cur&&CH.mode&&CH.mode!=="n"&&$("chat"))imDraw();else imPaintRows();imfill()},
  function(e){if(g!==CH.gen)return;S1.busy=false;S1.err=e;imPaintRows()})}
function imloadU(more){var S1=CH.su;if(S1.busy||more&&(S1.done||!S1.next))return;var g=CH.gen;S1.busy=true;
 API.chat.list(null,more?S1.next:null,"unread").then(function(r){if(g!==CH.gen)return;S1.busy=false;
   (r.items||[]).forEach(function(v){var k=imput(v,true),L=CH.sec[imsec(v)].keys;if(L.indexOf(k)<0)L.push(k)});S1.next=r.nextCursor||null;S1.done=!S1.next;CH.sec.agents.done=CH.sec.people.done=S1.done;imPaintRows();imfill()},
  function(e){if(g!==CH.gen)return;S1.busy=false;CH.sec.agents.err=CH.sec.people.err=e;imPaintRows()})}
function immore(sec){imload(sec,true)}
/* 一块没装满（没有滚动条）又还有下一页：接着取，直到能滚或取完 */
function imfill(){["agents","people"].forEach(function(k){var e=document.querySelector('[data-imsent="'+k+'"]'),S1=CH.sec[k];if(!e)return;e.toggleAttribute("data-busy",!!S1.busy);e.toggleAttribute("data-done",!!S1.done)})}   /* 翻页由哨兵 Sentinel 派发 dqnear（内容不满一屏也会自己再判），这里只把忙／没有更多了写到哨兵上 */
document.addEventListener("dqnear",function(e){var k=e.target&&e.target.dataset&&e.target.dataset.imsent;if(!k)return;if(k==="sr"){var R0=CH.sr;if(R0&&!R0.busy&&R0.next&&R0.emp<IMSRMAX)imfindMore();return}var S1=CH.sec[k];if(S1&&!S1.busy&&!S1.done)immore(k)});
/* ---- 列表行 ---- */
function imrow(k){var v=CH.cv[k];if(!v)return"";if(v.liveLocation&&v.liveLocation.count>0&&llAvail(v))return imrow0(k).replace(/(<div class="imtl"><b>)/,'$1<span class="llrow'+(v.liveLocation.mine?" on":"")+'" aria-label="'+imesc(t("chat.live.countSharing",{count:v.liveLocation.count}))+'">'+IC.pinmap+"</span>");return imrow0(k)}
function imrow0(k){var v=CH.cv[k];if(!v)return"";var sel=R.classList.contains("sel"),on=!sel&&CH.mode!=="n"&&k===CH.cur,pv=impv(v),nm=!v.hasMessages&&v.type!=="notify"&&v.type!=="assistant",
  off=v.type==="dm"&&v.peer&&v.peer.disabled,acts="";
 if(!v.virtual)acts='<div class="imra"><button class="mu" data-imsw="mu">'+(v.muted?IC.bell:IC.belloff)+(v.muted?t("chat.unmute"):t("chat.mute"))+"</button>"+(v.type==="notify"?"":'<button class="dl" data-imsw="dl">'+IC.trash+t(v.type==="dm"?"chat.clear":"common.delete")+"</button>")+"</div>";
 return'<div class="imr'+(v.unread?" ud":"")+(on?" on":"")+(S.sel[k]?" pk":"")+(nm?" nm":"")+(off?" off":"")+(v.virtual?" vt":"")+'" data-cv="'+imesc(k)+'" role="button" tabindex="0">'+acts+
  '<div class="imrc"><span class="imud" aria-hidden="true"></span><span class="imck">'+IC.chk+"</span>"+imav(v)+'<div class="imtx"><div class="imtl"><b>'+imesc(imname(v))+"</b>"+(off?'<span class="sxbd off">'+t("chat.disabled")+"</span>":"")+
  "<time>"+(v.muted?IC.belloff:"")+(v.lastMessage?imlt(imtime(v)):"")+(CH.mode==="n"&&!sel?IC.right:"")+'</time></div><div class="impv">'+imesc(pv==null?t("chat.noMsgs"):pv)+"</div></div></div>"+(v.unread?'<span class="vh">'+t("chat.unreadAria")+"</span>":"")+"</div>"}
function imsecrows(sec){var S1=CH.sec[sec],h="",L=S1.keys.filter(function(k){var v=CH.cv[k];return v&&(!CH.flt||v.unread)});
 L.forEach(function(k){h+=imrow(k)});
 var busy=S1.busy,err=S1.err;
 if(sec==="agents"&&!CH.flt){var a=imAsst();if(CH.me&&!a.allowed)h+='<div class="imnote">'+t("chat.agent.noAccess")+"</div>";else if(CH.me&&!a.available)h+='<div class="imnote">'+t("chat.agent.notReady")+"</div>"}
 if(busy)h+='<div class="imld" aria-label="'+t("common.loading")+'"><i></i></div>';
 else if(err)h+='<div class="imnote err">'+imesc(errText(err))+' <button class="lnk" data-imretry="'+sec+'">'+t("common.retry")+"</button></div>";
 else if(!L.length)h+='<div class="imnote">'+t(CH.flt?"chat.empty.unread":sec==="agents"?"chat.empty.agents":"chat.empty.people")+"</div>";
 return h}
function imPaintRows(){var a=$("imAr"),p=$("imPr");if(!a||!p)return;try{var I0=VSWI["im-flt"];if(I0&&VSW["im-flt"]){VSW["im-flt"].value=String(CH.flt||0);I0.quiet=1;try{I0.api.set(String(CH.flt||0))}finally{I0.quiet=0}}}catch(_){}   /* T-293 ⑩：标题菜单里换了筛选，列表上方的「全部｜未读」跟着走 */
 imSwap(a,imsecrows("agents"));imSwap(p,imsecrows("people"));var b=$("imbn");if(b)b.innerHTML=imbanner();
 var n=$("imn");if(n)n.hidden=!imCanNew()||!!CH.flt;imsplit();imfill();imDot()}
/* 推送横幅：设备还没问过通知权限（c）或 iOS 还没装成 PWA（b）时，列表顶上提示一次；点 ✕ 本设备不再提示 */
function imbanner(){var st=pushState();if((st!=="c"&&st!=="b")||CH.q)return"";try{if(localStorage.getItem("dq-push-banner")==="0")return""}catch(_){}
 return'<div class="imbn" role="status">'+IC.bell+"<span>"+t(st==="c"?"push.banner.c":"push.banner.b")+"</span>"+(st==="c"?'<button class="on" data-impush="1">'+t("push.banner.on")+"</button>":"")+'<button class="x" data-impushx="1" aria-label="'+t("common.close")+'">'+IC.x+"</button></div>"}
/* ---- 两块的分配：上块按内容自适应高度，上限默认是可用高度的 40%；拖分隔条改上限，记在本机 ---- */
function imfrac(){var f=NaN;try{f=parseFloat(localStorage.getItem("nweb-chat-split"))}catch(_){}return f>=.12&&f<=.8?f:.4}
function imsplit(){var ls=$("imls"),A0=$("imA");if(!ls||!A0)return;var cs=getComputedStyle(ls),av=ls.clientHeight-parseFloat(cs.paddingTop)-parseFloat(cs.paddingBottom)-($("imbn")?$("imbn").offsetHeight:0)-18;
 A0.style.maxHeight=Math.max(96,Math.round(av*imfrac()))+"px"}
function imsplitDrag(e){var ls=$("imls"),A0=$("imA");if(!ls||!A0)return;var r=ls.getBoundingClientRect(),top=A0.getBoundingClientRect().top,cs=getComputedStyle(ls),av=ls.clientHeight-parseFloat(cs.paddingTop)-parseFloat(cs.paddingBottom)-18;
 var f=Math.max(.12,Math.min(.8,(e.clientY-top)/Math.max(1,av)));try{localStorage.setItem("nweb-chat-split",f.toFixed(3))}catch(_){}imsplit();void r}
/* 聊天列表的页头：和照片页同一套结构（.top 里「标题＋下拉箭头」、搜索圆钮、编辑胶囊；.find 搜索胶囊；矮屏 .edge）。标题＝当前筛选项，选「全部」时是聊天服务名 */
function imtitle(){var sel=R.classList.contains("sel"),n=Object.keys(S.sel).length;return sel?(n?t("sel.count",{n:n}):t("sel.title")):CH.flt?t(IMFLT[CH.flt][0]):t("svc.chat")}
function imHead(){var s=$("imtt");if(s)s.textContent=imtitle();var rf=$("imrf");if(rf)rf.classList.toggle("on",!!CH.flt);var e=$("ime");if(e)e.textContent=R.classList.contains("sel")?t("common.done"):t("common.edit")}
function imsearch(show){CH.fnd=show;R.classList.toggle("finding",show);var b=$("imfbtn");if(b)b.setAttribute("aria-expanded",show);
 if(show){setTimeout(function(){var i=$("imqi");if(i)i.focus({preventScroll:true})},180)}
 else{var i=$("imqi");if(i){i.value="";i.blur()}if(CH.q){CH.q="";CH.sr=null;imPaintSearch()}}setTimeout(function(){window.dqTone&&dqTone()},300)}
/* ---- 搜索：会话名（后端：群名、单聊对方；通知会话、助手会话的名字在这里自己匹配）与消息内容；点消息定位到那一条 ---- */
function imfind(q){clearTimeout(imfind.t);CH.q=q;q=q.trim();if(!q){CH.sr=null;imPaintSearch();return}
 imfind.t=setTimeout(function(){var g=++imfind.g;CH.sr={q:q,busy:true,cs:[],ms:[],next:null,engine:null};imPaintSearch();
  API.chat.search(q).then(function(r){if(g!==imfind.g)return;var cs=(r.conversations||[]).map(function(v){return imput(v,true)}),ql=q.toLowerCase();
   Object.keys(CH.cv).forEach(function(k){var v=CH.cv[k];if(v.type==="notify"&&imname(v).toLowerCase().indexOf(ql)>=0&&cs.indexOf(k)<0)cs.unshift(k)});
   CH.sr={q:q,busy:false,cs:cs,ms:r.messages&&r.messages.items||[],next:r.messages&&r.messages.nextCursor,engine:r.engine,emp:(r.messages&&r.messages.items||[]).length?0:1};imPaintSearch();imsrfill()},
   function(e){if(g!==imfind.g)return;CH.sr={q:q,busy:false,cs:[],ms:[],err:e};imPaintSearch()})},250)}
imfind.g=0;
/* 0.6.7 搜索结果的正文：hit.snippet ＋ hit.ranges 高亮；hit 为 null → 按类型占位；没有 hit（老后端 / 老数据）→ 原文上找 */
var IMSRMAX=8;
function imsrtx(m,tx,q){var h=m.hit;if(h===undefined)return imhl(imsnip(tx,q),q);
 if(h===null||typeof h!=="object"||typeof h.snippet!=="string")return'<span class="imsrph">'+imesc(m.effect&&m.effect.name==="invisible"?t("chat.effect.preview.invisible"):imkindw(m.kind,null))+"</span>";
 var s=h.snippet,R1=(Array.isArray(h.ranges)?h.ranges:[]).filter(function(r){return Array.isArray(r)&&r[0]>=0&&r[1]>r[0]&&r[1]<=s.length}).sort(function(a,b){return a[0]-b[0]}),o="",i=0;
 R1.forEach(function(r){if(r[0]<i)return;o+=imesc(s.slice(i,r[0]))+"<mark>"+imesc(s.slice(r[0],r[1]))+"</mark>";i=r[1]});return o+imesc(s.slice(i))}
/* 一页空但还有下一页 → 接着取（连续 IMSRMAX 页都空就停，等用户点「继续搜索」）；结果撑不满列表也接着取 */
function imsrfill(){var R0=CH.sr;if(!R0||R0.busy||!R0.next||R0.emp>=IMSRMAX)return;if(R0.emp)setTimeout(imfindMore,0)}   /* 结果撑不满列表的接着取，由哨兵判 */
document.addEventListener("click",function(e){var b=e.target.closest&&e.target.closest("[data-imsrmore]");if(!b||!CH.sr)return;CH.sr.emp=0;imfindMore()});
/* 演示后端：按 0.6.7 的规则命中（去掉 Markdown 记号的纯文本；隐形墨水、卡片、没转写的语音给 hit:null） */
function dsrhit(m,ql){var ink=m.fx&&m.fx.name==="invisible",tr=m.vo&&(m.vo.trDone||m.st==="assistant")&&m.vo.tr;
 if(m.kind==="card"){var cs=[m.card&&m.card.title,m.card&&m.card.body].join(" ").toLowerCase();return cs.indexOf(ql)>=0?{hit:null}:null}
 var p=m.kind==="voice"?String(tr||""):mdplain(m.text||""),lo=p.toLowerCase(),i=lo.indexOf(ql);if(i<0)return null;if(ink)return{hit:null};
 var st=Math.max(0,i-20);if(st>0&&/[\udc00-\udfff]/.test(p.charAt(st)))st--;var en=Math.min(p.length,st+120);if(en<p.length&&/[\ud800-\udbff]/.test(p.charAt(en-1)))en--;
 var pre=st>0?"…":"",sn=pre+p.slice(st,en)+(en<p.length?"…":""),R1=[],j=0,sl=sn.toLowerCase();while((j=sl.indexOf(ql,j))>=0&&ql){R1.push([j,j+ql.length]);j+=ql.length}return{hit:{snippet:sn,ranges:R1}}}
function imfindMore(){var R0=CH.sr;if(!R0||R0.busy||!R0.next)return;R0.busy=true;var g=imfind.g;API.chat.search(R0.q,R0.next).then(function(r){if(g!==imfind.g)return;R0.busy=false;var it=r.messages.items||[];R0.ms=R0.ms.concat(it);R0.next=r.messages.nextCursor;R0.emp=it.length?0:(R0.emp||0)+1;imPaintSearch();imsrfill()},function(){R0.busy=false})}
function imPaintSearch(){var el=$("imSR"),ls=$("imls");if(!el||!ls)return;var R0=CH.sr;ls.classList.toggle("srch",!!R0);if(!R0){el.innerHTML="";return}var q=R0.q,h="";
 if(R0.cs.length){h+='<div class="imsh2"><b>'+t("chat.sr.convs")+'</b></div><div class="imrows">'+R0.cs.map(function(k){var v=CH.cv[k];if(!v)return"";
   return'<div class="imr" data-cv="'+imesc(k)+'" role="button" tabindex="0"><div class="imrc"><span class="imud"></span>'+imav(v)+'<div class="imtx"><div class="imtl"><b>'+imhl(imname(v),q)+'</b></div><div class="impv">'+imesc(impv(v)||t("chat.noMsgs"))+"</div></div></div></div>"}).join("")+"</div>"}
 if(R0.ms.length){h+='<div class="imsh2"><b>'+t("chat.sr.msgs")+'</b></div><div class="imrows">'+R0.ms.map(function(m){var v=CH.cv[m.conversationId],nm=v?imname(v):"",tx=m.kind==="voice"?(imtrText(m)||""):m.kind==="card"?(m.card.title+" "+m.card.body):m.text||"";
   return'<div class="imr" data-cv="'+imesc(m.conversationId)+'" data-imloc="'+m.seq+'" role="button" tabindex="0"><div class="imrc"><span class="imud"></span>'+(v?imav(v):'<i class="imav gp">'+IC.msg+"</i>")+'<div class="imtx"><div class="imtl"><b>'+imesc(nm||imuname(m.sender))+"</b><time>"+imlt(imms0(m.createdAt))+'</time></div><div class="impv">'+(m.sender&&m.sender.type==="user"&&v&&v.type==="group"?imesc(t("chat.from",{name:imuname(m.sender)})):"")+imsrtx(m,tx,q)+"</div></div></div></div>"}).join("")+"</div>"}
 if(R0.busy)h+='<div class="imld"><i></i></div>';else if(R0.err)h+='<div class="imnote err">'+imesc(errText(R0.err))+"</div>";
 else if(R0.next&&R0.emp>=IMSRMAX)h+='<div class="imsrmore"><button type="button" class="imsrmb press" data-imsrmore="1">'+t("chat.sr.more")+"</button></div>";
 else if(!R0.cs.length&&!R0.ms.length)h+='<div class="empty">'+IC.find+"<b>"+t("common.noResults")+"</b><span>"+t("common.tryOther")+"</span></div>";
 if(R0.engine==="like"&&!R0.busy)h+='<div class="imnote">'+t("chat.sr.recentOnly")+"</div>";
 el.innerHTML=h+(R0.next&&R0.emp<IMSRMAX?'<i data-c="Sentinel" data-imsent="sr"></i>':"")}
/* 搜索结果里点了某条会话：没加载过的先取（GET 会话） */
function imensure(k){if(CH.cv[k])return Promise.resolve(CH.cv[k]);var p=k.indexOf("~u")===0?API.chat.dm(k.slice(2)):API.chat.get(k);return p.then(function(r){imput(r.conversation);return r.conversation})}
/* ---- 消息 ---- */
function imM(k){return CH.ms[k]||(CH.ms[k]={items:[],before:false,after:false,busy:false,ok:false})}
function imlastSeq(k){var L=imM(k).items,s=0;L.forEach(function(m){if(m.seq&&m.seq>s)s=m.seq});return s}
function imfm(k,id){var L=imM(k).items;for(var i=0;i<L.length;i++)if(L[i].id===id)return L[i];return null}
function imfmAny(id){for(var k in CH.ms){var m=imfm(k,id);if(m)return{k:k,m:m}}if(CH.rec&&id==="recp")return{k:CH.rec.k,m:CH.rec.pm};return null}
/* 合并一条后端消息：按 id 去重；自己的按 clientId 换掉乐观显示的那条；保持 seq 升序（本地还没落库的排在最后） */
function immerge(k,m){var B=imM(k),L=B.items,i,v0=CH.cv[k];if(m.mine&&m.status==="delivered"&&v0&&v0.type!=="group"&&m.seq&&(v0.peerReadSeq||0)>=m.seq)m.status="read";for(i=0;i<L.length;i++){var x=L[i];if(x.id===m.id||m.clientId&&x._l&&x.clientId===m.clientId){m._p=x._p;m._so=x._so;var tx=x.transcript,tm=m.transcript;if(tx&&tm&&tm.state==="pending"&&tx.state!=="pending"&&tx.state!=="none"){if(x._trq)m._trq=1;else{m.transcript=tx;if(x.can&&m.can)m.can.transcribe=x.can.transcribe}}L[i]=m;imsortM(L);return"upd"}}
 L.push(m);imsortM(L);return"new"}
function imsortM(L){L.sort(function(a,b){if(a._l!==b._l)return a._l?1:-1;return a._l?a._n-b._n:a.seq-b.seq})}
function imsender(m){var s=m.sender||{};if(s.type==="assistant")return imBotName();if(s.type==="system")return t("chat.notice.name");if(m.mine)return t("chat.you");return imuname(s)}
function imsttOpen(m){return m._so!=null?m._so:true}
function imvd(m){return((m.voice&&m.voice.durationMs)||0)/1000}
function improg(m){var d=imvd(m);return d?Math.min(1,(m._p||0)/d):0}
function implaying(m){return!!(CH.pl&&CH.pl.mid===m.id&&!CH.pl.paused)}
function imleft(m){var d=imvd(m);return m._p>0?Math.max(0,Math.ceil(d-m._p)):Math.max(1,Math.round(d))}
function imwf(m){var w=m.voice&&m.voice.waveform;if(!w||!w.length)w=dcwave(imhash(m.id||"x")%97);var n=Math.min(40,Math.max(14,Math.round(imvd(m)*4)));var a=[],k=w.length/n;
 for(var i=0;i<n;i++){var s=0,c2=0;for(var j=Math.floor(i*k);j<Math.max(Math.floor((i+1)*k),Math.floor(i*k)+1)&&j<w.length;j++){s+=w[j];c2++}a.push(c2?s/c2/255:.1)}var mx=Math.max.apply(null,a)||1;return a.map(function(x){return Math.max(.08,x/mx)})}
function imwv(m,id){var w=m._w||(m._w=imwf(m)),k=Math.round(improg(m)*w.length);return'<span class="imw" data-imw="'+id+'" role="slider" aria-label="'+t("video.progress")+'">'+w.map(function(a,j){return'<i class="'+(j<k?"on":"")+'" style="height:'+Math.round(16+a*84)+'%"></i>'}).join("")+"</span>"}
function impb(m,id){var p=implaying(m);return'<button class="impl" data-impl="'+id+'" data-s="'+p+'" aria-label="'+(p?t("common.pause"):t("common.play"))+'">'+(p?IC.pause:IC.play)+"</button>"}
function imcanplay(m){var mt=m.voice&&m.voice.mime;if(!mt)return!!(m.voice&&m.voice.url);try{return!!document.createElement("audio").canPlayType(mt)}catch(_){return false}}
var IMSRC={system:"bell",backup:"cloud",storage:"cloud",calendar:"cal",users:"users","example-team":"spark",assistant:"spark",security:"shield"},IMSRCC={system:"#ff9f0a",backup:"#30b0c7",storage:"#0a84ff",calendar:"#ff3b30",users:"#34c759","example-team":"#5e5ce6",assistant:"#5e5ce6",security:"#636366"};
/* T-140: a video sent as a file plays in the bubble (the file URL streams with Range); while it uploads, or without a URL, it stays the plain file card */
var IMVID=/^video\//i;
function imVideoBody(m,T){var f=m.file;if(!f||!IMVID.test(f.mime||"")||!f.url||m._l)return"";return'<div class="imb imvd'+T+'"><video controls playsinline preload="metadata" src="'+imesc(f.url)+'#t=0.1" aria-label="'+imesc(f.filename)+'"></video><a class="imvn" href="'+imesc(f.url)+'" download="'+imesc(f.filename)+'"><b>'+imesc(f.filename)+"</b><small>"+fsize(f.size)+"</small></a></div>"}
function imBody(m,tl){var T=tl?" tl":"";
 if(m.recalled)return'<div class="imb rc">'+imesc(m.mine?t("chat.recalledMine"):t("chat.recalledBy",{name:imsender(m)}))+"</div>";
 if(m.kind==="image"&&m.file){var f=m.file,a=f.width&&f.height?f.width/f.height:4/3,src=f.thumbnailUrl||f.url;
  return'<i class="imim'+(f.cls?" "+f.cls:"")+'" style="--a:'+a.toFixed(4)+'" data-imimg="'+imesc(m.id)+'" role="button" aria-label="'+t("chat.photo")+'">'+(src?'<img src="'+imesc(src)+'" alt="" loading="lazy" decoding="async">':f.cls?"":'<span class="imph" aria-hidden="true">'+IC.img+"</span>")+(m._l&&m._st!=="failed"?'<u class="improg" style="--p:'+(m._prog||0)+'"></u>':"")+"</i>"}
 if(m.kind==="file"&&m.file){var vb=imVideoBody(m,T);if(vb)return vb;var f2=m.file;return'<a class="imb imfl'+T+'" '+(f2.url&&!m._l?'href="'+imesc(f2.url)+'" download="'+imesc(f2.filename)+'"':"")+">"+IC.file+"<span><b>"+imesc(f2.filename)+"</b><small>"+fsize(f2.size)+(m._l&&m._st!=="failed"?" · "+Math.round((m._prog||0)*100)+"%":"")+"</small></span></a>"}
 if(m.kind==="card"&&m.card){var cd=m.card,ic=IMSRC[cd.source]||"bell";return'<div class="imcd"><i class="ico" style="background:'+(IMSRCC[cd.source]||"#8e8e93")+'">'+IC[ic]+"</i><div><b>"+imesc(cd.title)+"</b>"+(cd.body?"<p>"+imlink(cd.body)+"</p>":"")+"<small>"+hm(imms0(m.createdAt))+"</small>"+
   (cd.action?'<button data-imact="'+imesc(m.id)+'">'+imesc(cd.action.label||t("chat.card.open"))+"</button>":"")+"</div></div>"}
 if(m.kind==="voice"&&m.voice){var can=imcanplay(m);
  return'<div class="imb vo'+T+'">'+(can?'<div class="imvr">'+impb(m,m.id)+imwv(m,m.id)+'<span class="imdur">'+fmt(imleft(m))+"</span></div>":'<div class="imvr nop">'+IC.wave+"<span>"+t("chat.cantPlay")+'</span><span class="imdur">'+fmt(Math.round(imvd(m)))+"</span></div>")+
   imtrLine(m)+"</div>"}
 return imtxtb(m.text||"",T)}
/* 聊天文字：真用到 Markdown 才走 md(…,{chat:1})（.imb.md），否则原样走 imlink（观感和以前一模一样）。结果按原文缓存 */
var IMMD={},IMMDN=0;
function immd(s){s=String(s==null?"":s);if(Object.prototype.hasOwnProperty.call(IMMD,s))return IMMD[s];if(++IMMDN>600){IMMD={};IMMDN=1}
 var h=md(s,{chat:1}),ex="",g=[];s.replace(/\r\n?/g,"\n").split("\n").forEach(function(l){if(/^\s*$/.test(l)){if(g.length)ex+="<p>"+g.join("<br>")+"</p>";g=[]}else g.push(mdesc(l))});if(g.length)ex+="<p>"+g.join("<br>")+"</p>";
 return IMMD[s]=h.replace(/<a [^>]*>|<\/a>/g,"")===ex?null:h}
/* Hermes slash commands (messaging surface, https://hermes-agent.nousresearch.com/docs/reference/slash-commands) in assistant / project bubbles: a tap puts the command in the input box, never sends it */
var IMCMD="agents approvals approve busy bg blueprint branch btw bundles codex-runtime commands compress context curator debug deny diff discard egress fast footer goal heartbeat help init insights kanban learn login loop memory moa model new pause personality plan platform queue reasoning refine reload-mcp reload-skills restart resume retry review rollback save sessions sethome skills start status steer stop subgoal suggestions title topic topup undo update usage verbose version voice whoami yolo".split(" "),IMCMDRE=new RegExp("^\\/(?:"+IMCMD.join("|")+")(?:\\s[^\\n]*)?$");
function imcmds(h){var v=CH.cv[CH.cur];if(!v||v.type!=="assistant"&&!pjIs(v))return h;var skip=0,re=new RegExp("<(\\/?)(a|code|pre)\\b[^>]*>|<[^>]*>|(?<![^\\s>(\\uff08:\\uff1a,\\uff0c\\u3001])\\/("+IMCMD.join("|")+")(?![\\w\\/.-])","g");
 return h.replace(re,function(m,cl,tag,c){if(tag){skip=Math.max(0,skip+(cl?-1:1));return m}if(!c||skip)return m;return'<code class="cpc cps" role="button" tabindex="0">/'+c+"</code>"})}
function imFill(c){var ta=$("imta");if(!ta)return;ta.value=c;ta.dispatchEvent(new Event("input",{bubbles:true}));ta.focus();ta.setSelectionRange(c.length,c.length)}
function cpcAct(el){var s=el.classList.contains("mdcp")?"":el.textContent.trim();if(s&&el.closest(".imb")&&IMCMDRE.test(s)&&$("imta"))imFill(s);else cpcDo(el,el.classList.contains("mdcp")?el.parentNode.querySelector("pre code"):el)}
function imtxtb(s,T){var h=immd(s);return h==null?'<div class="imb'+T+'">'+imcmds(imlink(s))+"</div>":'<div class="imb md'+T+'">'+imcmds(h)+"</div>"}
function imstatus(m,v){if(m._l)return m._st==="failed"?'<button class="imstat bad" data-imretry2="'+imesc(m.clientId)+'">'+t("chat.st.failed")+"</button>":'<div class="imstat">'+t(m._st==="queued"?"chat.st.queued":"chat.st.sending")+"</div>";
 if(m.status==="held")return'<div class="imstat">'+imesc(t("chat.med.held",{name:medPeerName(CH.cur)}))+"</div>";if(!m.status)return"";if(v.type==="group")return'<div class="imstat">'+t("chat.st.delivered")+"</div>";return'<div class="imstat">'+t("chat.st."+m.status)+"</div>"}
/* T-085: one batch = his lines sent one after another (same user, each within 40 s of the previous: the PM bridge's grouping window).
   The PM takes a batch as one: its receipt shows once, under the last line. */
var IMBW=4e4,IMROW=null;
function imbatchOk(a,b){return!!(a&&b&&a.kind!=="system"&&b.kind!=="system"&&a.sender&&b.sender&&a.sender.type==="user"&&b.sender.type==="user"&&a.sender.id===b.sender.id&&imms0(b.createdAt)-imms0(a.createdAt)<=IMBW)}
function imbatch(M,i){var s=i,e=i;while(s>0&&imbatchOk(M[s-1],M[s]))s--;while(e<M.length-1&&imbatchOk(M[e],M[e+1]))e++;return M.slice(s,e+1)}
function imrowBatch(m){var r=IMROW;return r&&r.M[r.i]===m?imbatch(r.M,r.i):[m]}   /* the batch of the row imRowH is drawing */
function imRowH(v,M,i,lastMe){IMROW={M:M,i:i};var m=M[i],p=M[i-1],n=M[i+1],me=!!m.mine||medMine(m),ts=imms0(m.createdAt),pt=p?imms0(p.createdAt):0,sep=!p||ts-pt>36e5,sk=function(x){return x.kind==="system"?"sys":x.sender.type+":"+x.sender.id};
 if(m.kind==="system")return(sep?'<div class="imts">'+imsepT(ts)+"</div>":"")+'<div class="imrow sys" data-mid="'+imesc(m.id)+'" data-scroll-id="'+imesc(m.id)+'">'+(m.system&&m.system.code==="live_location_started"&&llAvail(v)?'<button type="button" class="imsys llsys" data-llopen="1">'+IC.pinmap+imesc(imsys(m.system,v))+"</button>":'<div class="imsys">'+imesc(imsys(m.system,v))+"</div>")+"</div>";
 var ub=m.sender.type==="user"&&pjIs(v),gs=sep||!p||sk(p)!==sk(m)||ts-pt>3e5||p.kind==="card"||p.kind==="system"||ub&&!imbatchOk(p,m),ge=!n||sk(n)!==sk(m)||imms0(n.createdAt)-ts>3e5||n.kind==="system"||ub&&!imbatchOk(m,n),tl=ge&&m.kind!=="image"&&m.kind!=="card"&&!m.recalled,grp=v.type==="group",oth=!me&&m.sender.type==="user";
 var rp=m.replyTo,q="";if(rp)q='<button class="imqt" data-imgoto="'+imesc(rp.id||"")+'"'+(rp.seq?' data-imseq="'+(+rp.seq)+'"':"")+(rp.available===false?' data-imgone="1"':"")+'>'+IC.reply+"<span>"+(rp.available===false?imesc(t(rp.id?"chat.quoteGone":"chat.quoteDeleted")):imesc(t("chat.from",{name:rp.sender?(rp.sender.type==="assistant"?imBotName():rp.sender.type==="system"?t("chat.notice.name"):imMine(rp.sender.id)?t("chat.you"):imuname(rp.sender)):""}))+imesc(rp.recalled?t("chat.recalledPv"):(rp.preview&&rp.preview.kind==="effect"?t("chat.effect.preview.invisible"):imkindw(rp.kind,rp.snippet))))+"</span></button>";
 return(sep?'<div class="imts">'+imsepT(ts)+"</div>":"")+'<div class="imrow'+(me?" me":"")+(gs?" gs":"")+(m._l?" pend":"")+(v.type==="assistant"?" ful":"")+'" data-mid="'+imesc(m.id)+'" data-scroll-id="'+imesc(m.id)+'">'+(grp&&oth?'<span class="imsm">'+(ge?imuav(m.sender):"")+"</span>":"")+
  '<div class="imcol'+(m.kind==="card"?" wd":"")+'">'+(grp&&oth&&gs?'<div class="imnm">'+imesc(imsender(m))+(m.sender.disabled?" · "+t("chat.disabled"):"")+"</div>":"")+q+(m.treat&&v.type==="assistant"&&!m.recalled?trtH(m,tl,M,i):m.treatThanks?trtThanksH(m,tl):fxBody(m,tl))+
  imButtons(v,m)+imtrBtn(m)+fxLine(m)+
  (m.editedAt&&!m.recalled&&m.sender.type==="user"?'<div class="imstat">'+t("chat.edited")+"</div>":"")+(i===lastMe||m._l?imstatus(m,v):"")+medNote(m)+"</div>"+
  (m.kind==="voice"&&!me&&m.voice&&!m.voice.heard&&!m.recalled?'<span class="imnew" aria-label="'+t("chat.unheard")+'"></span>':"")+"</div>"}
/* T-360 要猫条（素材库 ui.treat-request、token.icon.fish，提交 43b9b3b／4926192，同 Sora App）：助手把大活外派、自己等结果时，句尾带〔要猫条〕，服务端去标记、存成 treat。
   上：外派进度一行（喂前喂后一样，结果交回后才变「结果已交」）；下：气泡＋「喂猫条」圆钮。喂了：圆钮换勾、去玻璃底、只留一圈绿描边、禁用；下面多一条助手的开心回复。
   喂不喂都不交给助手、不影响它做事和交结果，不涉及钱或积分。括号里的猫式小动作用 .soact 小一号。 */
function trtAct(h){return String(h).replace(/\uff08[^\uff08\uff09<>\n]{1,30}\uff09/g,'<span class="soact">$&</span>')}   /* 全角括号里的猫式小动作 */
function trtDone(m,M,i){if(m.treat&&m.treat.done)return true;for(var j=i+1;j<M.length;j++){var x=M[j];if(x.sender&&x.sender.type==="assistant"&&x.kind==="text"&&!x.recalled&&!x.treat&&!x.treatThanks)return true}return false}
/* T-360 猫条三态插画（透明 SVG，亮暗共用，设计交接 tydd-treat-art/ask.svg·fed.svg·thanks.svg）：
   没喂=来要；刚点喂=喂了；停留一拍后=谢谢；重开已喂只看谢谢不重播。减弱动态本就不移动，静态换图。 */
var SOTIMG={ask:"data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNDAgMTI4Ij48ZWxsaXBzZSBjeD0iMTIwIiBjeT0iMTEzIiByeD0iNTciIHJ5PSI1IiBmaWxsPSIjQjNBN0E0IiBvcGFjaXR5PSIuMjIiLz48cGF0aCBkPSJNOTIgOTEgUTU1IDk0IDYxIDY1IiBmaWxsPSJub25lIiBzdHJva2U9IiNFQ0NBOUUiIHN0cm9rZS13aWR0aD0iMTQiIHN0cm9rZS1saW5lY2FwPSJyb3VuZCIvPjxlbGxpcHNlIGN4PSIxMTciIGN5PSI4NyIgcng9IjM2IiByeT0iMjUiIGZpbGw9IiNFQkNEQTgiLz48ZyBmaWxsPSIjRjdFMkMyIj48ZWxsaXBzZSBjeD0iOTYiIGN5PSIxMDgiIHJ4PSIxMiIgcnk9IjciLz48ZWxsaXBzZSBjeD0iMTI4IiBjeT0iMTA4IiByeD0iMTIiIHJ5PSI3Ii8+PC9nPjxnIHRyYW5zZm9ybT0idHJhbnNsYXRlKDcyIDcpIHJvdGF0ZSgtOCA1MCA2MCkiPgogIDxwYXRoIGQ9Ik0xOCA0NiBMMjIgMTIgTDQ0IDMwIFoiIGZpbGw9IiNGMkQzQTYiLz48cGF0aCBkPSJNODIgNDYgTDc4IDEyIEw1NiAzMCBaIiBmaWxsPSIjRjJEM0E2Ii8+CiAgPHBhdGggZD0iTTI0IDM4IEwyNiAyMCBMMzggMzEgWiIgZmlsbD0iI0Y0QTlBMCIvPjxwYXRoIGQ9Ik03NiAzOCBMNzQgMjAgTDYyIDMxIFoiIGZpbGw9IiNGNEE5QTAiLz4KICA8ZWxsaXBzZSBjeD0iNTAiIGN5PSI1OCIgcng9IjM2IiByeT0iMzAiIGZpbGw9IiNGN0UyQzIiLz4KICA8ZWxsaXBzZSBjeD0iNTAiIGN5PSI3MCIgcng9IjE1IiByeT0iMTEiIGZpbGw9IiNGRkY2RTgiLz4KICA8Y2lyY2xlIGN4PSIzNyIgY3k9IjU2IiByPSI1LjIiIGZpbGw9IiMzQTJFMjgiLz48Y2lyY2xlIGN4PSI2MyIgY3k9IjU2IiByPSI1LjIiIGZpbGw9IiMzQTJFMjgiLz4KICA8Y2lyY2xlIGN4PSIzOC42IiBjeT0iNTQuMyIgcj0iMS43IiBmaWxsPSIjZmZmIi8+PGNpcmNsZSBjeD0iNjQuNiIgY3k9IjU0LjMiIHI9IjEuNyIgZmlsbD0iI2ZmZiIvPgogIDxwYXRoIGQ9Ik00Ni41IDY0IGg3IGwtMy41IDQgeiIgZmlsbD0iI0U5OEM4NiIvPgogIDxwYXRoIGQ9Ik01MCA2OCBxLTMgNCAtNyAyIE01MCA2OCBxMyA0IDcgMiIgc3Ryb2tlPSIjM0EyRTI4IiBzdHJva2Utd2lkdGg9IjEuOCIgZmlsbD0ibm9uZSIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIi8+CjwvZz48ZyB0cmFuc2Zvcm09InRyYW5zbGF0ZSgxNjggNDQpIHJvdGF0ZSgtMTIpIHNjYWxlKC42OCkiPjxwYXRoIGQ9Ik02IDIwIFExNiA2IDMwIDEyIEw0MiA0IFE0MCAyMCA0MiAzNiBMMzAgMjggUTE2IDM0IDYgMjBaIiBmaWxsPSIjRkZDODZCIiBzdHJva2U9IiMzQTMwNDYiIHN0cm9rZS13aWR0aD0iMyIgc3Ryb2tlLWxpbmVqb2luPSJyb3VuZCIvPjxjaXJjbGUgY3g9IjE1IiBjeT0iMTgiIHI9IjIuNiIgZmlsbD0iIzNBMzA0NiIvPjxlbGxpcHNlIGN4PSIxNyIgY3k9IjI0IiByeD0iMyIgcnk9IjIiIGZpbGw9IiNGRjlGQjAiLz48cGF0aCBkPSJNMjQgMTQgUTI3IDIwIDI0IDI2IiBmaWxsPSJub25lIiBzdHJva2U9IiMzQTMwNDYiIHN0cm9rZS13aWR0aD0iMi4yIiBzdHJva2UtbGluZWNhcD0icm91bmQiLz48L2c+PGcgZmlsbD0iI0Y3REZDMCI+PGVsbGlwc2UgY3g9IjE1MyIgY3k9IjkwIiByeD0iMTQiIHJ5PSI5IiB0cmFuc2Zvcm09InJvdGF0ZSgtMjkgMTUzIDkwKSIvPjwvZz48L3N2Zz4=",
fed:"data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNDAgMTI4Ij48ZWxsaXBzZSBjeD0iMTIwIiBjeT0iMTEzIiByeD0iNTciIHJ5PSI1IiBmaWxsPSIjQjNBN0E0IiBvcGFjaXR5PSIuMjIiLz48cGF0aCBkPSJNOTIgOTIgUTU4IDExMCA1MiA4OCIgZmlsbD0ibm9uZSIgc3Ryb2tlPSIjRUNDQTlFIiBzdHJva2Utd2lkdGg9IjE0IiBzdHJva2UtbGluZWNhcD0icm91bmQiLz48ZWxsaXBzZSBjeD0iMTE3IiBjeT0iODciIHJ4PSIzNiIgcnk9IjI1IiBmaWxsPSIjRUJDREE4Ii8+PGcgZmlsbD0iI0Y3RTJDMiI+PGVsbGlwc2UgY3g9Ijk2IiBjeT0iMTA4IiByeD0iMTIiIHJ5PSI3Ii8+PGVsbGlwc2UgY3g9IjEyOCIgY3k9IjEwOCIgcng9IjEyIiByeT0iNyIvPjwvZz48ZyB0cmFuc2Zvcm09InRyYW5zbGF0ZSg3OCAxNikgcm90YXRlKDEyIDUwIDYwKSI+CiAgPHBhdGggZD0iTTE4IDQ2IEwyMiAxMiBMNDQgMzAgWiIgZmlsbD0iI0YyRDNBNiIvPjxwYXRoIGQ9Ik04MiA0NiBMNzggMTIgTDU2IDMwIFoiIGZpbGw9IiNGMkQzQTYiLz4KICA8cGF0aCBkPSJNMjQgMzggTDI2IDIwIEwzOCAzMSBaIiBmaWxsPSIjRjRBOUEwIi8+PHBhdGggZD0iTTc2IDM4IEw3NCAyMCBMNjIgMzEgWiIgZmlsbD0iI0Y0QTlBMCIvPgogIDxlbGxpcHNlIGN4PSI1MCIgY3k9IjU4IiByeD0iMzYiIHJ5PSIzMCIgZmlsbD0iI0Y3RTJDMiIvPgogIDxlbGxpcHNlIGN4PSI1MCIgY3k9IjcwIiByeD0iMTUiIHJ5PSIxMSIgZmlsbD0iI0ZGRjZFOCIvPgogIDxjaXJjbGUgY3g9IjM3IiBjeT0iNTYiIHI9IjUuMiIgZmlsbD0iIzNBMkUyOCIvPjxjaXJjbGUgY3g9IjYzIiBjeT0iNTYiIHI9IjUuMiIgZmlsbD0iIzNBMkUyOCIvPgogIDxjaXJjbGUgY3g9IjM4LjYiIGN5PSI1NC4zIiByPSIxLjciIGZpbGw9IiNmZmYiLz48Y2lyY2xlIGN4PSI2NC42IiBjeT0iNTQuMyIgcj0iMS43IiBmaWxsPSIjZmZmIi8+CiAgPHBhdGggZD0iTTQ2LjUgNjQgaDcgbC0zLjUgNCB6IiBmaWxsPSIjRTk4Qzg2Ii8+CiAgPHBhdGggZD0iTTUwIDY4IHEtMyA0IC03IDIgTTUwIDY4IHEzIDQgNyAyIiBzdHJva2U9IiMzQTJFMjgiIHN0cm9rZS13aWR0aD0iMS44IiBmaWxsPSJub25lIiBzdHJva2UtbGluZWNhcD0icm91bmQiLz4KPC9nPjxnIHRyYW5zZm9ybT0idHJhbnNsYXRlKDEyMSA3Nykgcm90YXRlKC0xNSkgc2NhbGUoLjgzKSI+PHBhdGggZD0iTTYgMjAgUTE2IDYgMzAgMTIgTDQyIDQgUTQwIDIwIDQyIDM2IEwzMCAyOCBRMTYgMzQgNiAyMFoiIGZpbGw9IiNGRkM4NkIiIHN0cm9rZT0iIzNBMzA0NiIgc3Ryb2tlLXdpZHRoPSIzIiBzdHJva2UtbGluZWpvaW49InJvdW5kIi8+PGNpcmNsZSBjeD0iMTUiIGN5PSIxOCIgcj0iMi42IiBmaWxsPSIjM0EzMDQ2Ii8+PGVsbGlwc2UgY3g9IjE3IiBjeT0iMjQiIHJ4PSIzIiByeT0iMiIgZmlsbD0iI0ZGOUZCMCIvPjxwYXRoIGQ9Ik0yNCAxNCBRMjcgMjAgMjQgMjYiIGZpbGw9Im5vbmUiIHN0cm9rZT0iIzNBMzA0NiIgc3Ryb2tlLXdpZHRoPSIyLjIiIHN0cm9rZS1saW5lY2FwPSJyb3VuZCIvPjwvZz48ZyBmaWxsPSIjRjdERkMwIj48ZWxsaXBzZSBjeD0iMTQ4IiBjeT0iOTYiIHJ4PSIxMiIgcnk9IjgiLz48L2c+PC9zdmc+",
thanks:"data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNDAgMTI4Ij48ZWxsaXBzZSBjeD0iMTIwIiBjeT0iMTEzIiByeD0iNTciIHJ5PSI1IiBmaWxsPSIjQjNBN0E0IiBvcGFjaXR5PSIuMjIiLz48cGF0aCBkPSJNOTIgOTYgUTYyIDk0IDYzIDYyIFE2NSA1MCA3NCA1NSIgZmlsbD0ibm9uZSIgc3Ryb2tlPSIjRUNDQTlFIiBzdHJva2Utd2lkdGg9IjE0IiBzdHJva2UtbGluZWNhcD0icm91bmQiLz48ZWxsaXBzZSBjeD0iMTE3IiBjeT0iODciIHJ4PSIzNiIgcnk9IjI1IiBmaWxsPSIjRUJDREE4Ii8+PGcgZmlsbD0iI0Y3RTJDMiI+PGVsbGlwc2UgY3g9Ijk2IiBjeT0iMTA4IiByeD0iMTIiIHJ5PSI3Ii8+PGVsbGlwc2UgY3g9IjEyOCIgY3k9IjEwOCIgcng9IjEyIiByeT0iNyIvPjwvZz48ZyB0cmFuc2Zvcm09InRyYW5zbGF0ZSg3MCAxNSkgcm90YXRlKC0xNCA1MCA2MCkiPgogIDxwYXRoIGQ9Ik0xOCA0NiBMMjIgMTIgTDQ0IDMwIFoiIGZpbGw9IiNGMkQzQTYiLz48cGF0aCBkPSJNODIgNDYgTDc4IDEyIEw1NiAzMCBaIiBmaWxsPSIjRjJEM0E2Ii8+CiAgPHBhdGggZD0iTTI0IDM4IEwyNiAyMCBMMzggMzEgWiIgZmlsbD0iI0Y0QTlBMCIvPjxwYXRoIGQ9Ik03NiAzOCBMNzQgMjAgTDYyIDMxIFoiIGZpbGw9IiNGNEE5QTAiLz4KICA8ZWxsaXBzZSBjeD0iNTAiIGN5PSI1OCIgcng9IjM2IiByeT0iMzAiIGZpbGw9IiNGN0UyQzIiLz4KICA8ZWxsaXBzZSBjeD0iNTAiIGN5PSI3MCIgcng9IjE1IiByeT0iMTEiIGZpbGw9IiNGRkY2RTgiLz4KICA8cGF0aCBkPSJNMzIgNTcgcTUgLTYgMTAgMCBNNTggNTcgcTUgLTYgMTAgMCIgZmlsbD0ibm9uZSIgc3Ryb2tlPSIjM0EyRTI4IiBzdHJva2Utd2lkdGg9IjIuOCIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIi8+CiAgPHBhdGggZD0iTTQ2LjUgNjQgaDcgbC0zLjUgNCB6IiBmaWxsPSIjRTk4Qzg2Ii8+CiAgPHBhdGggZD0iTTUwIDY4IHEtMyA0IC03IDIgTTUwIDY4IHEzIDQgNyAyIiBzdHJva2U9IiMzQTJFMjgiIHN0cm9rZS13aWR0aD0iMS44IiBmaWxsPSJub25lIiBzdHJva2UtbGluZWNhcD0icm91bmQiLz4KPC9nPjxwYXRoIGQ9Ik0xNjYgNDkgQzE1NSA0MCAxNjIgMzMgMTY3IDM5IEMxNzQgMzAgMTgyIDM5IDE2NiA0OVoiIGZpbGw9IiNENjk1OUMiLz48ZyBmaWxsPSIjRjdERkMwIj48ZWxsaXBzZSBjeD0iMTQ1IiBjeT0iMTAzIiByeD0iMTMiIHJ5PSI4Ii8+PC9nPjwvc3ZnPg=="};
var SOTPAUSE=1000,SOTFED={};   /* 喂了→谢谢 停留一拍 */
function trtImg(m){var fed=m.treat&&m.treat.fed,t=SOTFED[m.id];if(!fed)return SOTIMG.ask;return(t&&Date.now()-t<SOTPAUSE)?SOTIMG.fed:SOTIMG.thanks}
function trtH(m,tl,M,i){var fed=!!m.treat.fed,dn=trtDone(m,M,i),id=imesc(m.id);
 return'<div class="sotreat" data-kit="ui.treat-request"><div class="sotrprog"><span class="cbchip kit-tag kit-tag-badge"><i class="sotrdot'+(dn?" ok":"")+'" aria-hidden="true"></i>'+imesc(t(dn?"chat.treat.done":"chat.treat.working"))+"</span></div>"+
  '<i class="sotrimg" aria-hidden="true"><img src="'+trtImg(m)+'" alt=""></i>'+
   '<div class="sotrask">'+trtAct(imBody(m,tl)).replace(/^<div class="imb\b/,'<div class="imb sotrb')+
  (fed?'<button type="button" class="round sotrfeed done" data-imtreat="'+id+'" aria-label="'+imesc(t("chat.treat.fed"))+'" title="'+imesc(t("chat.treat.fedTip"))+'" disabled aria-disabled="true">'+IC.tck+"</button>"
      :'<button type="button" class="glass round press sotrfeed" data-imtreat="'+id+'" aria-label="'+imesc(t("chat.treat.feed"))+'" title="'+imesc(t("chat.treat.feed"))+'">'+IC.fish+"</button>")+"</div></div>"}
function trtThanksH(m,tl){return trtAct(imBody(m,tl))}
function imTreatClick(mid){var k=CH.cur,v=imc(k),m=imfm(k,mid);if(!v||v.type!=="assistant"||!m||!m.treat||m.treat.fed)return;
 m.treat=Object.assign({},m.treat,{fed:true});SOTFED[mid]=Date.now();impatch(k,m);setTimeout(function(){imPaintMsgs()},SOTPAUSE);   /* 先画成喂过（不能连点两次），服务端没收下再退回；停留一拍后换「谢谢」 */
 API.chat.treat(v.id,mid).then(function(r){if(r&&r.message)immerge(k,r.message);(r&&r.messages||[]).forEach(function(x){immerge(k,x)});imPaintMsgs(true)},
  function(e){var cur=imfm(k,mid);if(cur&&cur.treat){cur.treat=Object.assign({},cur.treat,{fed:false});impatch(k,cur)}toast(errText(e))})}
/* Assistant-only inline panels. A click submits one revision once; updates replace the same message. */
function imBtnLabel(b){var l=b.label;return typeof l==="string"?l:l&&(l[LANG]||l.en||l.zh||l.ja)||""}
function imButtons(v,m){var p=m.buttons;if(v.type!=="assistant"||m.sender.type!=="assistant"||m.kind!=="text"||m.recalled||!p)return"";
 var state=(p.status==="active"||p.status==="pending")&&p.expiresAt<=Date.now()?"expired":p.status,off=state!=="active"&&state!=="unknown",picked=p.selected||[],labels=[];
 var h='<div class="imbtns" data-panel="'+imesc(p.id)+'">';p.rows.forEach(function(row){h+='<div class="imbtnrow">';row.forEach(function(b){var chosen=picked.indexOf(b.id)>=0,label=imBtnLabel(b);if(chosen)labels.push(label);
 h+='<button type="button" class="glass cap txt press imbtn'+(off?' dim':'')+'" data-imbutton="'+imesc(b.id)+'" data-immsg="'+imesc(m.id)+'" data-impanel="'+imesc(p.id)+'" aria-disabled="'+off+'"'+(chosen?' aria-pressed="true"':'')+'>'+imesc(label)+'</button>'});h+='</div>'});
 if(state==="selected")h+='<div class="imstat" role="status">'+imesc(t("chat.buttons.selected",{choice:labels.join(" · ")}))+'</div>';
 else if(state==="pending"||state==="expired"||state==="unknown"||state==="checking")h+='<div class="imstat" role="status">'+imesc(t("chat.buttons."+state))+'</div>';
 return h+'</div>'}
function imButtonClick(mid,pid,bid){var k=CH.cur,v=imc(k),m=imfm(k,mid),p=m&&m.buttons;
 if(!v||v.type!=="assistant"||!m||m.sender.type!=="assistant"||!p||p.id!==pid)return;
 if(p.expiresAt<=Date.now()){toast(t("chat.buttons.expired"));return}
 if(p.status==="unknown"){imButtonCheck(k,m);return}
 if(p.status==="pending"||p.status==="checking")return;
 if(p.status!=="active"){toast(t("chat.buttons.expired"));return}
 if(!p.rows.some(function(row){return row.some(function(b){return b.id===bid})}))return;
 m.buttons=Object.assign({},p,{status:"pending",selected:[bid]});impatch(k,m);
 API.chat.button(v.id,mid,pid,bid).then(function(r){var cur=imfm(k,mid);if(cur&&cur.buttons&&cur.buttons.id===pid&&cur.buttons.status==="pending"){immerge(k,r.message);impatch(k,r.message)}},function(e){var cur=imfm(k,mid);if(cur&&cur.buttons&&cur.buttons.id===pid&&cur.buttons.status==="pending")imButtonCheck(k,cur);toast(e.code==="button_expired"?t("chat.buttons.expired"):errText(e))})}
/* Reconcile an uncertain click with a read, never replay its POST. Keep newer SSE state. */
function imButtonCheck(k,m){var v=imc(k),mid=m.id,p=Object.assign({},m.buttons,{status:"checking"});m.buttons=p;impatch(k,m);
 return API.chat.messages(v.id,{after:m.seq-1,limit:1}).then(function(r){var cur=imfm(k,mid);if(!cur||cur.buttons!==p)return;var fresh=(r.items||[]).find(function(x){return x.id===mid});if(fresh){immerge(k,fresh);impatch(k,fresh)}else{cur.buttons=Object.assign({},p,{status:"unknown"});impatch(k,cur)}},function(){var cur=imfm(k,mid);if(cur&&cur.buttons===p){cur.buttons=Object.assign({},p,{status:"unknown"});impatch(k,cur)}})}
function imtrOn(){return!CH.sttOff&&(API.live?!!(CFG.chat&&CFG.chat.transcription):true)}
function imtr(m){if(!imtrOn()||m.kind!=="voice"||m.recalled||!m.voice)return null;return m.transcript||null}
function imtrText(m){var tr=m&&m.transcript;return tr&&tr.state==="done"?tr.text:null}   /* 只有 done 才有文字（'' = 没有识别出内容） */
function imsttCan(m){var tr=imtr(m);return!!tr&&!!(m.can&&m.can.transcribe)}
function imtrLine(m){var tr=imtr(m);if(!tr||!imsttOpen(m))return"";var id=imesc(m.id),bt=function(k){return' <button class="imtxr" data-imtxr="'+id+'">'+t(k)+"</button>"};
 if(tr.state==="pending")return'<div class="imst pend" aria-live="polite"><span class="spin" aria-hidden="true"></span>'+t("chat.voice.transcript.pending")+"</div>";
 if(tr.state==="done")return tr.text?'<div class="imst">'+imlink(tr.text)+"</div>":'<div class="imst dim">'+t("chat.voice.transcript.empty")+"</div>";
 if(tr.state==="failed")return'<div class="imst dim">'+t("chat.voice.transcript.failed")+(m.can&&m.can.transcribe?bt("chat.voice.transcript.retry"):"")+"</div>";
 if(tr.state==="skipped")return'<div class="imst dim">'+t("chat.voice.transcript.skipped")+(m.can&&m.can.transcribe?bt("chat.voice.transcript.transcribe"):"")+"</div>";
 return""}
function imtrBtn(m){var tr=imtr(m);if(!tr)return"";var id=imesc(m.id);if(tr.state==="none")return"";
 return'<button class="imtg" data-imtg="'+id+'" aria-expanded="'+imsttOpen(m)+'">'+t(imsttOpen(m)?"chat.hideText":"chat.showText")+"</button>"}
function imlastMe(M){for(var i=M.length-1;i>=0;i--)if(M[i].mine&&!M[i]._l)return i;return-1}
function imMsgs(k){var v=CH.cv[k],B=imM(k),M=B.items.concat(medHeld(k)),h="",lastMe=imlastMe(M);if(!v)return"";
 if(B.before)h+='<div class="imld top" data-imolder="1"><i></i></div>';
 if(B.ok&&!M.length&&v.type==="assistant")h+='<div class="imaempty">'+imav(v)+"<b>"+imesc(imBotName())+"</b>"+(asstIntro()?"<p>"+imesc(asstIntro())+"</p>":"")+"</div>";
 if(B.ok&&medOn(k)&&!M.some(function(x){return x.kind!=="system"}))h+=medEmpty();else if(B.ok&&!M.length)h+='<div class="imts">'+t(v.type==="assistant"?"chat.agent.newHint":v.type==="notify"?"chat.empty.notices":"chat.newHint")+"</div>";
 if(!B.ok&&B.busy)h+='<div class="imld"><i></i></div>';if(B.err&&!M.length)h+='<div class="imnote err">'+imesc(errText(B.err))+"</div>";
 for(var i=0;i<M.length;i++)h+=imRowH(v,M,i,lastMe);
 var dl=CH.dl[k];if(dl&&dl.text)h+='<div class="imrow gs" data-mid="~delta"><div class="imcol">'+imtxtb(dl.text," tl")+"</div></div>";
 var ty=CH.ty[k];if(ty&&ty.until>Date.now())h+='<div class="imrow gs" data-ty="1"><div class="imcol">'+(ty.state==="recording"?'<div class="imb tl ty rec">'+IC.mic+"<span>"+t("chat.recordingNow",{name:ty.name})+"</span></div>":'<div class="imb tl ty" aria-label="'+t("chat.typingNow",{name:ty.name})+'"><i></i><i></i><i></i></div>')+"</div></div>";
 if(B.after)h+='<div class="imld" data-imnewer="1"><i></i></div>';
 return h}
function imms(){return $("imms")}
function imAtB(){return DQLayout.atEnd(imms(),40)}
function imBottom(smooth){var s=imms();if(s){if(smooth)s.scrollTo({top:1e9,behavior:"smooth"});else DQLayout.page(s,2)}var d=$("imdn");if(d)d.hidden=true}
/* T-085: repaint the thread in place. A row whose markup did not change keeps its node; a row that did change keeps its <img>s.
   Rebuilding it all (innerHTML) on every typing / read / receipt change re-created the photos' <img>, which paint blank
   until they decode again: the white flash. */
function imKeepImg(o,n){var L=[].slice.call(o.querySelectorAll("img"));if(L.length)[].forEach.call(n.querySelectorAll("img"),function(im){var s=im.getAttribute("src");
 for(var i=0;i<L.length;i++)if(L[i].getAttribute("src")===s){im.replaceWith(L.splice(i,1)[0]);return}})}
function imSwap(el,html){var w=document.createElement("div"),old={},key=function(n){var d=n.dataset||{};return d.mid?"m"+d.mid:d.cv?"c"+d.cv:d.ty?"ty":n.className+"\u0001"+n.textContent};w.innerHTML=html;
 [].forEach.call(el.children,function(n){var k=key(n);(old[k]=old[k]||[]).push(n)});
 var N=[].map.call(w.children,function(n){var q=old[key(n)],o=q&&q.shift();if(!o)return n;if(o.outerHTML===n.outerHTML)return o;imKeepImg(o,n);return n});
 [].slice.call(el.children).forEach(function(n){if(N.indexOf(n)<0)el.removeChild(n)});
 N.forEach(function(n,i){if(el.children[i]!==n)el.insertBefore(n,el.children[i]||null)})}
/* 缓存上限（T-112 D，先量再定：1500 条的会话页面里约 5300 个节点，切走后仍整段留在内存）：离开的会话只留最近 80 条，开着且贴底的最多 400 条；
   更早的上滑时 imolder 再取。没发出去的（_l）单独保留，不受上限。 */
var IMCAP={away:80,live:400};
function imTrim(k,keep){var B=CH.ms[k];if(!B||B.after||B.items.length<=keep)return;var d=B.items.filter(function(m){return!m._l});if(d.length<=keep)return;B.items=d.slice(-keep).concat(B.items.filter(function(m){return m._l}));B.before=true}
function imPaintMsgs(stick,na){var el=$("immi");if(!el||!CH.cur)return;var s=imms(),atb=!na&&imAtB(),y=s.scrollTop;if(atb||stick)imTrim(CH.cur,IMCAP.live);imSwap(el,imMsgs(CH.cur));if((stick||atb)&&!imM(CH.cur).after)imBottom();else{s.scrollTop=y;if(!atb)$("imdn").hidden=false}imseen()}
/* 只换一条消息（编辑、撤回、流式更新、转文字）：不整片重画，不跳动；贴底时继续贴底 */
function impatch(k,m){if(k!==CH.cur)return;var el=document.querySelector('#immi [data-mid="'+(window.CSS&&CSS.escape?CSS.escape(m.id):m.id)+'"]');if(!el){imPaintMsgs();return}
 var M=imM(k).items,i=M.indexOf(m);if(i<0){imPaintMsgs();return}var atb=imAtB(),w=document.createElement("div");w.innerHTML=imRowH(CH.cv[k],M,i,imlastMe(M));
 var nw=w.querySelector("[data-mid]");if(!nw){imPaintMsgs();return}imKeepImg(el,nw);el.replaceWith(nw);if(atb&&!imM(k).after)imBottom()}
/* 打开会话：取最新一页；上滑取更早（before）；从搜索定位来的取那一条附近（after），到底时接着取更新的 */
function imopenLoad(k,seq){var v=CH.cv[k],B=imM(k);if(!v)return;medLoad(k);if(v.virtual||!v.id){B.ok=true;B.items=B.items.filter(function(m){return m._l});imPaintMsgs(true);return}
 var anc=0;if(!seq&&!B.noanc&&v.unread&&(v.readSeq||0)>0&&(v.lastSeq||0)>v.readSeq)anc=v.readSeq;B.noanc=true;
 B.busy=true;B.err=null;var o=seq?{after:Math.max(0,seq-8),limit:30}:anc?{after:Math.max(0,anc-20),limit:50}:{limit:30},g=B.g=(B.g||0)+1;
 API.chat.messages(v.id,o).then(function(r){if(B.g!==g)return;B.busy=false;var pend=B.items.filter(function(m){return m._l});B.items=(r.items||[]).concat(pend);imsortM(B.items);B.before=!!r.hasMoreBefore;B.after=!!r.hasMoreAfter;B.ok=true;
   if(r.conversation&&v){v.lastSeq=r.conversation.lastSeq;v.peerReadSeq=r.conversation.peerReadSeq}
   if(CH.cur===k){imPaintMsgs(!seq&&!anc,!!anc);if(seq)imgoto(null,seq);else if(anc)imAnchor(anc)}},
  function(e){if(B.g!==g)return;B.busy=false;B.err=e;if(e.code==="not_found"||e.code==="assistant_forbidden"){toast(errText(e));if(CH.cur===k)imback();return}if(CH.cur===k)imPaintMsgs()})}
function imolder(){var k=CH.cur,v=imc(k),B=imM(k);if(!v||!v.id||B.busy||!B.before)return;var first=null;B.items.forEach(function(m){if(m.seq&&(first==null||m.seq<first))first=m.seq});if(!first)return;B.busy=true;
 API.chat.messages(v.id,{before:first,limit:30}).then(function(r){B.busy=false;if(CH.cur!==k)return;var s=imms();(r.items||[]).forEach(function(m){immerge(k,m)});B.before=!!r.hasMoreBefore;
   var el=$("immi");if(el&&s)DQLayout.keep(s,function(){imSwap(el,imMsgs(k))})},function(){B.busy=false})}
function imnewer(gap){var k=CH.cur,v=imc(k),B=imM(k);if(!v||!v.id||B.busy)return Promise.resolve();var last=imlastSeq(k);B.busy=true;
 return API.chat.messages(v.id,{after:last,limit:50}).then(function(r){B.busy=false;(r.items||[]).forEach(function(m){immerge(k,m)});B.after=!!r.hasMoreAfter;if(CH.cur===k)imPaintMsgs(!gap&&!B.after)},function(){B.busy=false})}
/* 定位一条消息（引用、搜索结果）：已在页上就滚过去并闪一下；不在就按 seq 取它附近 */
function imgoto(id,seq){var M=imM(CH.cur).items,m=null;M.forEach(function(x){if(id&&x.id===id||seq&&x.seq===seq)m=x});
 if(!m){if(seq&&!imM(CH.cur).busy)imopenLoad(CH.cur,seq);else if(id)toast(t("chat.quoteNotLoaded"));return}
 var el=document.querySelector('#immi [data-mid="'+CSS.escape(m.id)+'"]');if(!el)return;var sc=imms();if(sc)DQLayout.scrollTo(sc,m.id,"center");el.classList.add("hl");setTimeout(function(){el.classList.remove("hl")},1600);var d=$("imdn");if(d)d.hidden=imAtB()}
/* 看完了就标已读：会话开着、页面可见、贴底（没有更新的未取）时，读到最后一条 */
/* 打开有未读的会话：把最后一条已读放在视口中下部（下面紧跟着未读），不直接跳到底 */
function imAnchor(seq){var k=CH.cur,M=imM(k).items,m=null;M.forEach(function(x){if(x.seq&&x.seq<=seq)m=x});var sc=imms();if(!sc)return;
 if(m){var el=document.querySelector('#immi [data-mid="'+CSS.escape(m.id)+'"]');if(el)el.scrollIntoView({block:"center"})}else sc.scrollTop=0;
 var d=$("imdn");if(d)d.hidden=imAtB()&&!imM(k).after;imDnSync();imseen()}
function imDnSync(){var d=$("imdn"),v=imc(CH.cur);if(!d)return;var n=v&&v.unread?(v.unreadCount||0):0;if(n>0)d.dataset.n=v.more||n>=99?"99+":String(n);else delete d.dataset.n}
function imseen(){imDnSync();var k=CH.cur,v=imc(k);if(!v||!v.id||document.visibilityState!=="visible"||!$("immi")||imM(k).after||!imM(k).ok)return;if(CH.mode==="n"&&!R.classList.contains("chth"))return;if(!imAtB())return;
 var last=imlastSeq(k);if(!last)return;if(v.unread||v.markedUnread||last>(v.readSeq||0)){v.readSeq=Math.max(v.readSeq||0,last);var was=v.unread;v.unread=false;v.unreadCount=0;v.more=false;v.markedUnread=false;if(was)imPaintRowsSoon();
  clearTimeout(CH.rd[k]);CH.rd[k]=setTimeout(function(){API.chat.read(v.id,last).then(null,noop)},300)}}
function imPaintRowsSoon(){clearTimeout(imPaintRowsSoon.t);imPaintRowsSoon.t=setTimeout(imPaintRows,30)}
/* ---- 摆法 ---- */
var IMW2=680;   /* 双列的门槛：列表列至少 300 ＋ 对话列至少 360 ＋ 余量 */
function imcw(){var use=parseFloat(R.style.getPropertyValue("--use"))||dqTier().use;return use-(R.classList.contains("pin")&&R.classList.contains("side-open")?Math.min(300,dqTier().use*.34):0)}
var IMRAIL=560;   /* 头像窄栏的宽度下限：窄栏 76 ＋ 对话列至少约 480 */
function immode(){var tb=R.classList.contains("topbar"),c=imcw();return c>=IMW2?"w":(tb||c>=IMRAIL)?"m":"n"}
function imlayout(){var use=parseFloat(R.style.getPropertyValue("--use"))||innerWidth,cw=use-(R.classList.contains("pin")&&R.classList.contains("side-open")?Math.min(300,innerWidth*.34):0);
 R.style.setProperty("--imlw",Math.round(Math.max(300,Math.min(340,cw*.36)))+"px");imstack()}
function imstack(){var c=$("chat"),sd=$("side");if(!c||!sd)return;var sw=sd.offsetWidth,cw=c.clientWidth,w=Math.max(280,Math.min(Math.min(360,cw*.86),cw-sw-48));c.style.setProperty("--imsx",sw+"px");c.style.setProperty("--imsw",Math.round(w)+"px")}
/* 上方栏（居中的一级导航）挡住对话顶部的头像名称时，把那一行挪到上方栏下面 */
function imfit(){var t0=$("imt"),hd=$("imth");if(!t0||!hd)return;t0.classList.remove("low");if(!R.classList.contains("topbar")||R.classList.contains("chdr"))return;
 if(R.classList.contains("side-open")&&!R.classList.contains("pin"))return;var tb=$("tbar").getBoundingClientRect();if(!tb.width||getComputedStyle($("tbar")).opacity==="0")return;
 var h=hd.getBoundingClientRect();if(h.right+8>tb.left&&h.left<tb.right+8)t0.classList.add("low")}
/* ---- 整体 ---- */
function imfirst(){var a=CH.sec.agents.keys,p=CH.sec.people.keys,best=null,bt=-1;a.concat(p).forEach(function(k){var v=CH.cv[k];if(v&&v.hasMessages!==false&&imtime(v)>bt){bt=imtime(v);best=k}});return best||a[0]||null}
function imDraw(){var root=$("chat");if(!root)return;var mode=immode(),sel=R.classList.contains("sel");CH.mode=mode;R.classList.toggle("chw2",mode==="w");R.classList.toggle("chm2",mode==="m");imlayout();R.classList.remove("away");
 if(!CH.loaded&&!CH.sec.agents.busy&&!CH.sec.people.busy){imstart()}
 if(CH.cur&&CH.pendCur&&meU()&&!CH.pendGo){var pk=CH.cur;CH.pendGo=1;var fin=function(){CH.pendCur=false;CH.pendGo=0};if(imc(pk)){fin();imM(pk).ok=false;setTimeout(function(){imopenLoad(pk)},0)}else imensure(pk).then(function(){fin();if(CH.cur===pk){imM(pk).ok=false;imDraw();imopenLoad(pk)}},function(e){fin();if(CH.cur===pk){CH.cur=null;R.classList.remove("chth");toast(errText(e));imDraw()}})}
 if(CH.cur&&!imc(CH.cur)&&CH.loaded&&!CH.pendCur)CH.cur=null;if(mode==="m"&&!CH.cur&&CH.loaded){CH.cur=imfirst();if(CH.cur)imopenLoad(CH.cur)}
 R.classList.toggle("chth",mode==="n"&&!!CH.cur);if(mode!=="m")R.classList.remove("chdr");
 var A1=$("imAs"),P1=$("imPs"),ay=A1?A1.scrollTop:0,py=P1?P1.scrollTop:0,os=imms(),same=os&&os.dataset.cv===CH.cur,my=same?os.scrollTop:0,atb=same?imAtB():true,v=imc(CH.cur);
 root.className="imc m"+mode;
 /* T-112 D：两个块各自挂载。键（模式、会话、语言…）没变就只更新块里变了的行／消息，输入框、光标、输入法组合、两块列表的滚动都不动；
    键变了（换会话、换模式、换语言）只重画那一块，立即画对的那一个。项目看板挂在聊天根上（pjb / cbB 由各自的装饰重建），有它时整根重画。 */
 var LH=function(){return '<section class="iml" id="iml" aria-label="'+t("chat.list")+'"><div class="imls" id="imls"><div class="imseg">'+vsw({id:"im-flt",label:t("chat.list"),options:IMFLT.map(function(x,j){return{id:String(j),label:t(x[0])}}),value:String(CH.flt||0),on:function(v){var nf=+v;if(nf!==(CH.flt||0)){CH.flt=nf;imreload();imPaintRows()}imHead()}})+'</div><div id="imbn"></div>'+
   '<div class="imsec ag" id="imA"><div class="imsh2"><b>'+t("chat.sec.agents")+'</b><button class="glass round press imadd3" id="imn" aria-label="'+t("chat.agent.new")+'"'+(imCanNew()?"":" hidden")+">"+IC.plus+'</button></div><div class="imsc" id="imAs"><div class="imrows" id="imAr"></div><i data-c="Sentinel" data-imsent="agents"></i></div></div>'+
   '<div class="imsplit" id="imsp" role="separator" aria-orientation="horizontal" aria-label="'+t("chat.splitAria")+'" tabindex="0"><i></i></div>'+
   '<div class="imsec pp" id="imP"><div class="imsh2"><b>'+t("chat.sec.people")+'</b></div><div class="imsc" id="imPs"><div class="imrows" id="imPr"></div><i data-c="Sentinel" data-imsent="people"></i></div></div>'+
   '<div class="imsc imsr" id="imSR"></div></div><div class="edge"><i></i><i></i><i></i><i></i></div>'+
   (mode==="m"?'<button class="glass round press imrx" id="imdr" aria-label="'+t("chat.showList")+'">'+PNL+"</button><button class=\"glass round press imrx imrf\" id=\"imrf\" aria-haspopup=\"menu\" aria-label=\""+t("common.filter")+'">'+IC.lfilter+"</button>":"")+
   '<div class="top"><button class="glass round press imsb" data-side="1" aria-label="'+t("nav.showSidebar")+'" aria-controls="side">'+PNL+'</button><button class="tone ttl" id="imttl" data-chm="flt" aria-haspopup="menu" aria-expanded="false"><span id="imtt">'+imesc(imtitle())+"</span><i>"+CHD+'</i></button><span class="grow"></span>'+
   '<button class="glass round press" id="imfbtn" aria-label="'+t("common.search")+'" aria-expanded="'+!!CH.fnd+'" aria-controls="imfind">'+IC.find+'</button><button class="glass cap txt press" id="ime">'+(sel?t("common.done"):t("common.edit"))+"</button></div>"+
   '<div class="glass cap find" id="imfind" role="search">'+IC.find+'<input id="imqi" type="search" placeholder="'+t("common.search")+'" aria-label="'+t("chat.searchAria")+'" autocomplete="off" enterkeyhint="search" value="'+imesc(CH.q)+'"><button id="imqx" aria-label="'+t("nav.closeSearch")+'">'+IC.x+"</button></div></section>"},
  TH=function(){return '<section class="imt" id="imt" aria-label="'+t("chat.thread")+'">'+(v?'<div class="edge imte" aria-hidden="true"><i></i><i></i><i></i><i></i></div><div class="imms" id="imms" data-c="ScrollView" data-anchor="bottom-if-at-end" data-inset-bottom="safe" data-cv="'+imesc(CH.cur)+'"><div class="immi" id="immi"></div><div class="imin" id="imin" data-c="SafeAreaInset" data-edge="bottom"><button class="glass round press imdn" id="imdn" aria-label="'+t("chat.toBottom")+'" hidden>'+IC.down+'</button><div id="immdh" class="glass cap immdh" hidden></div><div id="imrpw"></div><div class="imir" id="imir"></div></div></div>'+
   '<div class="imth" id="imth">'+(mode==="n"?'<button class="glass round press" id="imbk" aria-label="'+t("chat.backList")+'">'+IC.back+"</button>":"")+
    '<button class="glass cap press imhd" id="imhd" aria-label="'+t("chat.details")+'">'+imav(v)+"<b>"+imesc(imname(v))+"</b>"+IC.right+'</button></div><div id="imbar"></div>'   :'<div class="empty">'+IC.msg+"<b>"+t(CH.loaded?"chat.pick":"common.loading")+"</b></div>")+'</section>'},
  lk=[mode,sel,imtitle(),imCanNew(),!!CH.fnd,t("chat.list")].join("|"),
  tk=[mode,CH.cur,v?imname(v)+"|"+v.type+"|"+imBotName()+"|"+imav(v):CH.loaded,t("chat.thread"),!!S.set.chatenter].join("|"),
  fresh=!$("iml")||!$("imt")||!$("imsh")||!!$("pjb")||!!$("cbB"),dl=fresh||root.dataset.lk!==lk,dt=fresh||root.dataset.tk!==tk;
 if(fresh)root.innerHTML=LH()+TH()+'<div class="imsh" id="imsh"></div>';else{if(dl)$("iml").outerHTML=LH();if(dt)$("imt").outerHTML=TH()}
 root.dataset.lk=lk;root.dataset.tk=tk;imMount();
 imPaintRows();imPaintSearch();
 if(dl){$("imAs").scrollTop=ay;$("imPs").scrollTop=py}else{var qi=$("imqi");if(qi&&document.activeElement!==qi&&qi.value!==CH.q)qi.value=CH.q}
 if(v){imPaintBar();imPaintIn();
  if(dt){$("immi").innerHTML=imMsgs(CH.cur);var s=imms();if(same&&!atb){s.scrollTop=my;$("imdn").hidden=false}else imBottom();imseen()}
  else imPaintMsgs(false)}
 glassUp();imfit();impres()}
function imPaintBar(){var b=$("imbar"),v=imc(CH.cur);if(!b)return;var h="";
 if(v&&imOffline(v))h='<div class="glass cap imbar">'+IC.cloud+"<span>"+t("chat.agent.offline")+"</span></div>";
 else if(v&&v.type==="assistant"&&!imAsst().available&&imAsst().allowed)h='<div class="glass cap imbar">'+IC.spark+"<span>"+t("chat.agent.notReady")+"</span></div>";
 else if(v&&llAvail(v)&&v.liveLocation&&v.liveLocation.count>0)h='<button type="button" class="glass cap imbar llbar'+(v.liveLocation.mine?" on":"")+'" data-llopen="1">'+IC.pinmap+"<span>"+imesc(v.liveLocation.mine?t("chat.live.sharingNow")+" · "+t("chat.live.countSharing",{count:v.liveLocation.count}):t("chat.live.countSharing",{count:v.liveLocation.count}))+"</span><b>"+t("chat.live.openMap")+"</b></button>";
 b.innerHTML=h;var t0=$("imt");if(t0)t0.classList.toggle("hasbar",!!h);glassUp()}
function imMount(){}function imUnmount(){}
function imOff(){imUnmount();if(CH.pl)imstop();if(CH.rec)vlAway("nav");R.classList.remove("chth","chdr","imkb","chm2");chmenu();impres()}
function imRefresh(){if(!$("chat"))return;imPaintRows();imPaintMsgs();imDot()}
function imDot(){llTab();var u=!!(CH.un&&(CH.un.count>0||CH.un.more));[].forEach.call(document.querySelectorAll('#tabs [data-g="3"],#tbar [data-g="3"],#tree [data-g="3"]'),function(b){b.classList.toggle("ud",u)})}
function imopen(k,seq){var v=imc(k);if(!v)return;var diff=k!==CH.cur;if(diff){if(CH.cur)imTrim(CH.cur,IMCAP.away);if(CH.pl)imstop();if(CH.rec)vlAway("nav");CH.rp=null;CH.ed=null}CH.cur=k;
 if(CH.mode==="m"&&R.classList.contains("chdr"))imdrawer(false);var B=imM(k);if(diff)B.noanc=false;if(diff||seq||!B.ok)B.ok=false;imDraw();if(!B.ok||seq)imopenLoad(k,seq);
 if(CH.mode==="n"){var t0=$("imt");t0.classList.add("in");setTimeout(function(){t0.classList.remove("in")},320)}imDot();rsync();impres()}
function imback(){if(CH.pl)imstop();if(CH.rec)vlAway("nav");CH.cur=null;CH.rp=null;CH.ed=null;R.classList.remove("chth");imDraw();rsync();impres()}

function imdrawer(on){if(!on&&CH.mode==="m"&&R.classList.contains("side-open")&&!R.classList.contains("pin"))side(false);R.classList.toggle("chdr",on);if(on){var r=document.querySelector(".imr.on");if(r)r.scrollIntoView({block:"nearest"})}setTimeout(function(){imfit();window.dqTone&&dqTone()},360)}
/* 第一次进聊天（或登录后）：读能力、两块列表、未读 */
function imstart(){if(!meU()||!API.caps.chat)return;CH.loaded=false;imreload();imcaps();imunread()}
function imcaps(){if(!meU()||!API.caps.chat)return Promise.resolve();CH.capsAt=Date.now();return API.chat.me().then(function(r){var was=CH.me?JSON.stringify(CH.me.assistant):"";CH.me=r;if(JSON.stringify(r.assistant)!==was&&$("chat")){imPaintRows();imPaintBar();imPaintIn()}},noop)}
function imunread(){if(!meU()||!API.caps.chat)return;API.chat.unread().then(function(r){CH.un=r;imDot()},noop)}
/* 换人、退出：清掉上一个人的聊天状态 */
function imreset(){chsse.close();CH.cv={};CH.sec={agents:imS0(),people:imS0()};CH.su=imS0();CH.ms={};CH.cur=null;CH.me=null;CH.un=null;CH.out=[];CH.ty={};CH.dl={};CH.seen={};CH.loaded=false;CH.gen++;CH.sr=null;CH.q="";imDot()}
/* ---- 菜单（筛选、＋、长按气泡）：同一个 #chm，行用 mrow() ---- */
function chmenu(h,anchor,d){var M=$("chm");if(!M)return;var tt=$("imttl");if(tt)tt.setAttribute("aria-expanded",!!h&&!!d&&d.k==="flt");if(!h){M.hidden=true;M.dataset.k="";M.dataset.mid="";return}
 M.innerHTML=h;M.dataset.k=d&&d.k||"";M.dataset.mid=d&&d.mid||"";M.style.visibility="hidden";M.hidden=false;
 DQLayout.anchor(M,anchor,{placement:"bottom"});M.style.visibility="";glassUp()}
/* 选项胶囊：几项的切换、排序、筛选都用它（设计规范 §5「选择规则」：几项到十来项 → 菜单；不再用分段按钮 .seg）。
   一枚标准文字胶囊（.glass.cap.txt.press）显示当前项，点开和标题菜单一样的菜单选一项。
   o={id:登记名, aria:无障碍名, cls:额外类, dis:整体不可点, opts:[{k:{属性名:值},ic:图标,t:文字,on:当前项,dis:该项不可选}]}。
   选一项＝把该项的属性写到胶囊上再对它点一下：各处挂在所在面板上的原点击处理（data-cpvis、data-sx、data-journal-mode …）照旧认得，不用改。 */
var SEGM={at:null,fire:0};
function segm(o){var cur=o.opts.filter(function(x){return x.on})[0]||o.opts[0];SEGM[o.id]=o.opts;
 return'<button type="button" class="glass cap txt press segm'+(o.cls?" "+o.cls:"")+'" data-segm="'+o.id+'" data-chm="1" aria-haspopup="menu" aria-expanded="false" aria-label="'+mdesc(o.aria)+'"'+(o.dis?" disabled":"")+">"+(cur.ic||"")+"<span>"+cur.t+"</span>"+IC.vb4down+"</button>"}
document.addEventListener("click",function(e){var b=e.target.closest&&e.target.closest("[data-segm],#chm[data-k=segm] [data-sgi]");if(!b||SEGM.fire)return;e.stopPropagation();e.preventDefault();var M=$("chm");
 if(b.dataset.segm!=null){if(M&&!M.hidden&&M.dataset.k==="segm"&&M.dataset.mid===b.dataset.segm){chmenu();b.setAttribute("aria-expanded","false");return}
  var O=SEGM[b.dataset.segm];if(!O)return;SEGM.at=b;chmenu(O.map(function(x,j){return mrow('role="menuitemradio" data-sgi="'+j+'" aria-checked="'+!!x.on+'"'+(x.dis?' class="dis" aria-disabled="true"':""),x.ic,x.t)}).join(""),b,{k:"segm",mid:b.dataset.segm,gap:6});b.setAttribute("aria-expanded","true");return}
 var at=SEGM.at,O=SEGM[M.dataset.mid]||[],x=at&&O[+b.dataset.sgi];if(!x||x.dis)return;chmenu();at.setAttribute("aria-expanded","false");
 O.forEach(function(y){y.on=y===x});for(var a in x.k)at.setAttribute(a,x.k[a]);at.innerHTML=(x.ic||"")+"<span>"+x.t+"</span>"+IC.vb4down;
 SEGM.fire=1;try{at.dispatchEvent(new MouseEvent("click",{bubbles:true,cancelable:true}))}finally{SEGM.fire=0}},true);
/*{{KIT:scope-chips.js}}*/
/*{{KIT:view-switch.js}}*/
/* 视图切换 ui.segment 的 .dq-vs 写法（素材库 components/view-switch，kit_pin.py sync 原样同步，构建时内联）。
   vsw(o)：o.id、o.label、o.options:[{id,label,icon}]、o.value、o.on(v)、o.fit（可选：按哪个容器定形态，选择器）。返回占位 <div class="dqvs">，挂到页面上时装上组件；同一个 id 复用同一个组件，选中底能滑过去。 */
var VSW={},VSWI={},VSWH=document.getElementsByClassName("dqvs");
function vsw(o){VSW[o.id]=o;var sig=JSON.stringify([o.label,o.value,o.options.map(function(x){return[x.id,x.label]})]);
 return'<div class="dqvs" data-dqvs="'+o.id+'" data-sig="'+mdesc(sig)+'"></div>'}
function vswMount(h){var o=VSW[h.dataset.dqvs],I=VSWI[h.dataset.dqvs];if(!o)return;
 if(I&&I.host===h&&I.api.el.parentNode===h&&I.sig===h.dataset.sig)return;
 var ls=JSON.stringify(o.options.map(function(x){return[x.id,x.label]}));
 if(I&&(I.host===h||!I.host.isConnected)){if(I.api.el.parentNode!==h)h.append(I.api.el);I.quiet=1;try{if(I.ls===ls)I.api.set(o.value);else{I.api.update({options:o.options,value:o.value});I.ls=ls}}finally{I.quiet=0}}
 else{if(I)I.api.destroy();I={quiet:0,ls:ls};var fit=o.fit&&h.closest(o.fit);
  I.api=DQViewSwitch(h,{label:o.label,options:o.options,value:o.value,fit:fit||undefined,icons:{down:IC.vb4down,check:CHK},onChange:function(v){if(I.quiet)return;var c=VSW[I.id];if(c&&c.on)c.on(v)}});
  I.id=h.dataset.dqvs;VSWI[I.id]=I}
 I.host=h;I.sig=h.dataset.sig}
new MutationObserver(function(){for(var i=0;i<VSWH.length;i++)if(VSWH[i].isConnected)vswMount(VSWH[i])}).observe(document.documentElement,{childList:true,subtree:true});
/* 横向选项条 ui.scope-chips（素材库 digitaq-kit components/scope-chips，kit_pin.py sync 按 frontend/kit/FILES 原样同步到 frontend/kit/web/，构建时内联；外观、退回下拉、键盘都在组件里）。
   scope(o) 和 segm(o) 同一套参数（id、aria、cls、opts:[{k,t,on}]），另可给 o.lead / o.follow / o.trail：伴随控件的 html，按组件规则放左侧／紧随／靠右。
   返回一个占位 <div class="dqsc">；它挂到页面上时由下面的观察器装上组件（同一个 id 复用同一个组件，选中底能滑过去）。
   每枚选项按钮带上该项的 k 属性：直接点选项＝点到带 data-chip、data-sea … 的按钮，各处原来的点击处理照旧认得；从退回菜单或键盘选的，替它点一下那枚选项。 */
var SCOPE={},SCOPEI=[],SCOPEH=document.getElementsByClassName("dqsc");
function scope(o){var sig=JSON.stringify([o.aria,!!o.plain,o.opts.map(function(x){return[x.t,!!x.on,x.k]})]);SCOPE[o.id]=o;
 return'<div class="dqsc'+(o.cls?" "+o.cls:"")+'" data-dqsc="'+o.id+'" data-sig="'+mdesc(sig)+'">'+["lead","follow","trail"].map(function(p){return o[p]?'<div class="dqsc-c" data-place="'+p+'">'+o[p]+"</div>":""}).join("")+"</div>"}
function scopeHtml(o){return scope(o)}   /* draw() 里有同名局部变量 scope（手记范围），从那里调用走这个名字 */
function scopeTxt(h){var d=document.createElement("textarea");d.innerHTML=h;return d.value}
function scopeAttrs(I,O){[].forEach.call(I.api.row.querySelectorAll(".dq-scope-o"),function(b){var x=O[+b.dataset.id];if(x)for(var a in x.k)b.setAttribute(a,x.k[a])})}
function scopeMount(h){var o=SCOPE[h.dataset.dqsc],I=h._dq;if(!o)return;
 if(I&&I.host===h&&I.api.row.parentNode===h&&I.sig===h.dataset.sig)return;
 var C=[].filter.call(h.children,function(c){return c.classList.contains("dqsc-c")}),key=C.map(function(c){return c.dataset.place}).join(),
  opts=o.opts.map(function(x,j){return{id:String(j),label:scopeTxt(x.t)}}),cur=o.opts.reduce(function(a,x,j){return x.on?String(j):a},"0");
 if(!I||I.host!==h)I=SCOPEI.filter(function(y){return y.id===o.id&&(y.host===h||!y.host.isConnected)})[0];
 if(I&&I.key!==key){I.api.destroy();SCOPEI.splice(SCOPEI.indexOf(I),1);I=null}
 if(I){C.forEach(function(c,j){var oc=I.comp[j];if(oc.innerHTML!==c.innerHTML)oc.innerHTML=c.innerHTML;c.remove()});
  if(I.api.row.parentNode!==h)h.append(I.api.row);
  I.quiet=1;try{if(JSON.stringify(opts)===I.ls)I.api.set(cur);else{I.api.update({options:opts,value:cur});I.ls=JSON.stringify(opts)}}finally{I.quiet=0}}
 else{I={id:o.id,key:key,comp:C,quiet:0,direct:false,ls:JSON.stringify(opts)};
  I.api=DQScopeChips(h,{label:scopeTxt(o.aria||""),options:opts,value:cur,plain:!!o.plain,bleed:o.plain?"host":"",companions:C.map(function(c){return{el:c,place:c.dataset.place}}),icons:{right:IC.right,down:IC.vb4down,check:CHK},
   onChange:function(v){if(I.quiet)return;if(I.direct){I.direct=false;return}var b=I.api.row.querySelector('.dq-scope-o[data-id="'+v+'"]');if(b)b.dispatchEvent(new MouseEvent("click",{bubbles:true,cancelable:true}))}});
  I.api.row.addEventListener("click",function(e){I.direct=e.isTrusted&&!!e.target.closest(".dq-scope-o")},true);
  I.api.row.addEventListener("click",function(){I.direct=false});
  SCOPEI.push(I)}
 I.host=h;I.sig=h.dataset.sig;h._dq=I;scopeAttrs(I,o.opts)}
new MutationObserver(function(){for(var i=0;i<SCOPEH.length;i++)if(SCOPEH[i].isConnected)scopeMount(SCOPEH[i])}).observe(document.documentElement,{childList:true,subtree:true});
function imfltmenu(b){   /* 和照片的标题菜单一样：筛选只留「全部 / 未读」，分组线后「设置」 */
 chmenu(IMFLT.map(function(x,j){return mrow('role="menuitemradio" data-imflt="'+j+'" aria-checked="'+(j===CH.flt)+'"',IC[x[1]],t(x[0]))}).join("")+"<hr>"+mrow('role="menuitem" data-open="settings"',IC.gear,t("settings.title")),b,{k:"flt",gap:2})}
function imaddmenu(b){chmenu(mrow('role="menuitem" data-imadd="image"',IC.img,t("common.photo"))+mrow('role="menuitem" data-imadd="file"',IC.file,t("common.file")),b,{k:"add"})}
function immsgmenu(mid,anchor){var k=CH.cur,m=imfm(k,mid);if(!m||m.kind==="system")return;var h="";
 if(m._l){h=(m._st==="failed"?mrow('role="menuitem" data-imm="retry"',IC.up,t("chat.retry")):"")+mrow('role="menuitem" class="red" data-imm="drop"',IC.trash,t("chat.cancelSend"));chmenu(h,anchor,{k:"msg",mid:mid});return}
 if(!m.recalled&&imc(k)&&imc(k).can.send)h+=mrow('role="menuitem" data-imm="rp"',IC.reply,t("chat.reply"));
 if(!m.recalled&&m.kind!=="image")h+=mrow('role="menuitem" data-imm="cp"',IC.copy,t("common.copy"));
 var trm=imtr(m);if(trm&&trm.state!=="none")h+=mrow('role="menuitem" data-imm="tx"',IC.capt,t(imsttOpen(m)?"chat.hideText":"chat.showText"));
 if(m.can&&m.can.edit)h+=mrow('role="menuitem" data-imm="ed"',IC.pencil||IC.pen,t("common.edit"));
 if(m.can&&m.can.recall)h+=mrow('role="menuitem" data-imm="rc"',IC.undo||IC.back,t("chat.recall"));
 h+="<hr>"+mrow('role="menuitem" class="red" data-imm="dl"',IC.trash,t("chat.delForMe"));chmenu(h,anchor,{k:"msg",mid:mid})}
/* ---- 输入条 ---- */
function imPaintRp(){var w=$("imrpw");if(!w)return;var k=CH.cur,r=CH.rp&&imfm(k,CH.rp),e=CH.ed&&imfm(k,CH.ed);if(!r)CH.rp=null;if(!e)CH.ed=null;
 w.innerHTML=e?'<div class="glass cap imrp">'+IC.pen+"<span>"+t("chat.editing")+'</span><button data-imedx="1" aria-label="'+t("chat.cancelEdit")+'">'+IC.x+"</button></div>":
  r?'<div class="glass cap imrp">'+IC.reply+"<span>"+t("chat.from",{name:"<b>"+imesc(imsender(r))+"</b>"})+imesc(imkindw(r.kind,r.effect&&r.effect.name==="invisible"?t("chat.effect.preview.invisible"):r.kind==="text"?mdplain(r.text):r.kind==="card"?r.card.title:imtrText(r)))+'</span><button data-imrpx="1" aria-label="'+t("chat.cancelReply")+'">'+IC.x+"</button></div>":medSlot(k);glassUp();iminh()}
function iminh(){var e=$("imin");if(e)R.style.setProperty("--inh",e.offsetHeight+"px")}
function imPaintIn(){var el=$("imir"),v=imc(CH.cur);if(!el||!v)return;var Rc=CH.rec;
 if(!v.can.send){el.innerHTML='<div class="glass cap imbox ro"><span>'+t(v.type==="dm"&&v.peer&&v.peer.disabled?"chat.peerDisabled":v.type==="assistant"?"chat.agent.noAccess":"chat.cantSend")+"</span></div>";CH.rp=null;imPaintRp();glassUp();iminh();return}
 var vlr=!!(Rc&&Rc.k===CH.cur&&(Rc.ph==="hold"||Rc.ph==="app"||Rc.ph==="prev")),vlo=$("vlov");   /* b96: recorder = overlay #vlov over the untouched bar */
 if(el.classList.contains("cbrec")){el.innerHTML=vlr?vlMark(Rc):"";if(vlr&&Rc.ph==="prev")VL.prevT=performance.now();glassUp();return}
 var sg=[v.type,imBotName(),!!S.set.chatenter,!!CH.ed,t("chat.placeholder")].join("|");   /* T-112 D：输入条只在缺输入框或影响它的设置变了才重建；后台重画不换掉输入框（光标、输入法组合、焦点都在） */
 if(vlr?!el.querySelector("#imta"):!(el.querySelector("#imta")&&el.dataset.sg===sg)){el.dataset.sg=sg;el.innerHTML='<button class="glass round press" id="imadd" aria-label="'+t("chat.attach")+'"'+(CH.ed?" disabled":"")+">"+IC.plus+'</button><input type="file" id="imfile" hidden><div class="glass cap imbox"><textarea id="imta" rows="1" data-autogrow placeholder="'+(v.type==="notify"?t("chat.replyNotice"):v.type==="assistant"?t("chat.agent.placeholder",{name:imBotName()}):t("chat.placeholder"))+'" aria-label="'+t("chat.msgAria")+'" enterkeyhint="'+(S.set.chatenter?"enter":"send")+'"></textarea><button type="button" class="imfxk" id="imfxk" data-imfxk="1" hidden>'+IC.spark+"<span>"+t("chat.effect.sendWith")+'</span></button><button class="imsend" id="imgo"></button><button type="button" class="vlhf" id="vlhf">'+t("chat.rec.handsfree")+'</button></div>'}
 if(vlr)vlOv(el,Rc);else{vlo=$("vlov");if(vlo)vlo.remove();el.classList.remove("vlon")}
 var ta=$("imta");if(ta){var tv=CH.ed?(imfm(CH.cur,CH.ed)||{}).text||"":CH.draft[CH.cur]||"";if(ta.value!==tv){ta.value=tv;imgrow()}}imbtn();imPaintRp();medPh();glassUp();iminh()}
function imgrow(){var ta=$("imta");if(!ta)return;DQLayout.grow(ta);iminh()}
function imbtn(){var b=$("imgo"),ta=$("imta");if(!b||!ta)return;var go=!!ta.value.trim()||!!CH.ed;if(b.dataset.go===String(go))return;b.dataset.go=go;b.classList.toggle("go",go);var fk=$("imfxk");if(fk)fk.hidden=!go||!!CH.ed;b.innerHTML=go?IC.up:IC.wave;b.setAttribute("aria-label",go?t("common.send"):t("chat.rec.holdToTalk"))}
function imsendText(){var ta=$("imta"),k=CH.cur,v=imc(k);if(!ta||!v)return;var tx=ta.value.replace(/\s+$/,"");
 if(CH.ed){var m=imfm(k,CH.ed);CH.ed=null;ta.value="";imbtn();imgrow();imPaintIn();if(!m||!tx.trim()||tx===m.text)return;var old=m.text;m.text=tx;impatch(k,m);
  API.chat.edit(v.id,m.id,tx).then(function(r){immerge(k,r.message);impatch(k,imfm(k,r.message.id))},function(e){m.text=old;impatch(k,m);toast(errText(e))});return}
 if(!tx.trim())return;ta.value="";CH.draft[k]="";imbtn();imgrow();immdhReset();medSend(k,v,tx)||imsend(k,{kind:"text",text:tx,effect:fxTake("text")})}
/* ---- T-372 聊天中间人模式（前端）：开关、输入条上方四种状态、转达气泡（看原话）、急事直发。
   只调后端 /api/chat/conversations/:cid/mediation*（开关、批状态 collecting/summarizing/confirming/asking/fallback、确认、放弃、revise 说哪里不对、answer 回答 Sora）；
   整理、计时、兜底全在后端，前端只显示。单聊、真后端才有；演示后端没有这些接口，开关不出现。 ---- */
var MED={fix:{},at:{},pref:{},batch:{},t0:{},open:{},urg:{},note:{},busy:{},tm:null},MEDURG=/^(\u6211\u5230\u4e86|\u5230\u4e86|\u5feb\u63a5\u7535\u8bdd|\u63a5\u7535\u8bdd|\u5feb\u56de\u7535\u8bdd|\u5728\u95e8\u53e3|\u5f00\u95e8)[\uff01!\u3002.]?$/;
try{MED.urg=JSON.parse(localStorage.getItem("med.urg")||"{}")}catch(_){}   /* 急事灰字只记在发出的这台设备上（后端没有这个标记），刷新后还在 */
function medUrgSet(id){MED.urg[id]=1;var L=Object.keys(MED.urg);if(L.length>200)delete MED.urg[L[0]];try{localStorage.setItem("med.urg",JSON.stringify(MED.urg))}catch(_){}}
function medV(k){var v=imc(k);return v&&v.type==="dm"&&v.id&&API.live?v:null}
function medOn(k){var p=MED.pref[k];return!!(medV(k)&&p&&p.enabled)}
function medPeerName(k){var v=imc(k),u=v&&v.peer;return u?imuname(u):""}
function medMS(s){return Math.floor(s/60)+":"+String(s%60).padStart(2,"0")}
function medLeft(b){return Math.max(0,Math.ceil((Date.parse(b.dueAt)-Date.now())/1e3))}
function medLoad(k,force){var v=medV(k);if(!v)return;var n=Date.now();if(!force&&MED.at[k]&&n-MED.at[k]<5e3)return;MED.at[k]=n;if(!MED.pref[k])MED.pref[k]={loading:true};
 API.chat.medPref(v.id).then(function(r){MED.pref[k]={enabled:!!r.enabled,pendingOff:!!r.pendingOff};medRefresh(k)},function(){delete MED.pref[k]});
 API.chat.medBatch(v.id).then(function(r){medSetBatch(k,r.batch)},noop)}
function medSetBatch(k,b){if(b&&(b.state==="sent"||b.state==="cancelled"))b=null;var o=MED.batch[k];MED.batch[k]=b||null;if(!b||b.state!=="confirming")delete MED.fix[k];
 if(b){if(!MED.t0[b.id])MED.t0[b.id]=Date.now();delete MED.note[k]}else if(o&&o.state==="fallback")MED.note[k]="failsent";medRefresh(k)}
function medRefresh(k){if(typeof IP!=="undefined"&&IP&&IP.k===k&&$("improf"))improfDraw();if(k!==CH.cur)return;imPaintMsgs();imPaintRp();medPh();medTick()}
function medTick(){clearInterval(MED.tm);MED.tm=null;var k=CH.cur,b=k&&MED.batch[k];if(!b||!b.dueAt||b.state!=="collecting"&&b.state!=="fallback")return;
 var f=function(){if(CH.cur!==k||MED.batch[k]!==b){clearInterval(MED.tm);return}var c=$("medcd");if(c)c.textContent=b.state==="fallback"?medLeft(b):medMS(medLeft(b))};f();MED.tm=setInterval(f,1000)}
function medSys(k,m){var c=m.kind==="system"&&m.system&&m.system.code;if(c!=="mediation_on"&&c!=="mediation_off")return;var p=MED.pref[k]=MED.pref[k]||{};p.loading=false;p.enabled=c==="mediation_on";p.pendingOff=false;medRefresh(k)}
/* 输入条「状态」参数（ui.input-bar status）：collecting／summarizing／fallback 一行两行字，confirming 是内容卡；失败发出后留一条说明 */
function medSlot(k){var b=MED.batch[k],n=MED.note[k],st=b&&b.state;if(!medV(k))return"";
 if(st==="collecting")return'<div class="glass cap imrp medst" role="status">'+IC.clock+"<span><b>"+t("chat.med.collect",{time:'<i id="medcd">'+medMS(medLeft(b))+"</i>"})+"</b><small>"+imesc(t("chat.med.collectSub"))+"</small></span></div>";
 if(st==="summarizing")return'<div class="glass cap imrp medst" role="status">'+IC.spark+"<span><b>"+imesc(t("chat.med.sum"))+"</b><small>"+imesc(t("chat.med.sumSub"))+"</small></span></div>";
 if(st==="confirming"){var bz=MED.busy[k]?" disabled":"";return'<div class="glass medc" role="group" aria-label="'+imesc(t("chat.med.confirm",{name:medPeerName(k)}))+'"><b>'+IC.spark+imesc(t("chat.med.confirm",{name:medPeerName(k)}))+"</b><p>"+imesc(b.summary||"")+"</p>"+(MED.fix[k]?'<p class="medhint">'+imesc(t("chat.med.fixHint"))+"</p>":"")+'<div class="medbt">'+(MED.fix[k]?"":'<button type="button" class="glass cap txt press" data-immed="fix"'+bz+">"+IC.pen+"<span>"+imesc(t("chat.med.notThis"))+'</span></button>')+'<button type="button" class="glass cap txt press pri" data-immed="send"'+bz+">"+IC.send+"<span>"+imesc(t("chat.med.send"))+"</span></button></div></div>"}
 if(st==="asking")return'<div class="glass medc" role="status"><b>'+IC.spark+imesc(t("chat.med.ask"))+"</b><p>"+imesc(b.question||"")+"</p></div>";
 if(st==="fallback")return'<div class="glass cap imrp medst" role="status">'+IC.cloud+"<span><b>"+t("chat.med.fail",{n:'<i id="medcd">'+medLeft(b)+"</i>"})+"</b><small>"+imesc(t("chat.med.failSub"))+"</small></span></div>";
 if(n==="failsent")return'<div class="glass cap imrp medst" role="status">'+IC.info2+"<span><b>"+imesc(t("chat.med.failSent"))+"</b><small>"+imesc(t("chat.med.failSentSub",{name:medPeerName(k)}))+"</small></span></div>";
 return""}
function medPh(){var ta=$("imta"),k=CH.cur,v=imc(k);if(!ta||!v||v.type!=="dm")return;var b=MED.batch[k],s=b&&b.state;
 ta.placeholder=t(!medOn(k)?"chat.placeholder":s==="asking"?"chat.med.phAsk":s==="confirming"&&MED.fix[k]?"chat.med.phFix":s==="collecting"||s==="summarizing"?"chat.med.phMore":"chat.med.phOn")}
/* 发送：开着时文字进批（后端回批状态，不回消息）；急事短句带 urgent 原话直发，并在气泡下留一行灰字 */
function medSend(k,v,tx){if(!medOn(k)||CH.ed)return 0;
 var b0=MED.batch[k],fx=b0&&b0.state==="confirming"&&MED.fix[k];
 if(fx||b0&&b0.state==="asking"){var rq=fx?API.chat.medRevise(v.id,tx):API.chat.medAnswer(v.id,tx);   /* 说哪里不对／回答 Sora：走批的接口，不当成消息发出 */
  rq.then(function(r){delete MED.fix[k];medSetBatch(k,r.mediation)},function(e){CH.draft[k]=tx;imPaintIn();toast(errText(e))});return 1}
 if(MEDURG.test(tx.trim())&&!MED.batch[k]){imsend(k,{kind:"text",text:tx,urgent:true});return 1}
 CH.rp=null;imPaintRp();
 API.chat.send(v.id,{kind:"text",text:tx,clientId:imuuid().replace(/[^A-Za-z0-9_-]/g,"")}).then(function(r){if(r.mediation)medSetBatch(k,r.mediation)},function(e){CH.draft[k]=tx;imPaintIn();toast(errText(e))});return 1}
function medHeld(k){var b=MED.batch[k];if(!b||!b.original)return[];var me=meU(),t0=MED.t0[b.id]||Date.now();
 return b.original.map(function(x,i){return{id:"~held"+i,kind:"text",mine:true,status:"held",sender:{type:"user",id:me&&me.id,displayName:me&&me.dn},text:x,createdAt:new Date(t0).toISOString(),replyTo:null,file:null,voice:null,effect:null,recalled:false,can:{},editedAt:null,card:null,transcript:null,seq:null}})}
function medEmpty(){return'<div class="empty medempty">'+IC.msg+"<b>"+imesc(t("chat.med.emptyT"))+"</b><small>"+imesc(t("chat.med.emptyN"))+"</small></div>"}
/* 消息气泡「转达」样式（ui.chat-bubble relay）：小字「Sora 替某某转达」、总结、「看原文（N 条）」、展开后原话一条一行 */
function medRelay(m){var x=m.mediation;return!!(x&&!x.fallback&&m.sender&&m.sender.type==="assistant"&&x.original)}
function medMine(m){var me=meU();return!!(medRelay(m)&&me&&String(m.mediation.senderUserId)===String(me.id))}
function medBody(m,tl){var x=m.mediation,op=!!MED.open[m.id],n=x.original.length,nm=x.senderName||"";
 return'<div class="imb medr'+(tl?" tl":"")+'"><small class="medby">'+IC.spark+imesc(t("chat.med.by",{name:nm}))+"</small>"+imesc(m.text||"")+"</div>"+
  '<button type="button" class="glass cap txt press medo" data-immed="o:'+imesc(m.id)+'" aria-expanded="'+op+'">'+(op?IC.up:IC.down)+"<span>"+imesc(t(op?"chat.med.hideOrig":"chat.med.showOrig",{n:n}))+"</span></button>"+
  (op?'<div class="medol" role="list"><b>'+imesc(t("chat.med.origTitle",{name:nm,n:n}))+"</b>"+x.original.map(function(o){return'<div role="listitem">'+imesc(o)+"</div>"}).join("")+"</div>":"")}
function medNote(m){if(m.mediation&&m.mediation.fallback)return'<div class="imstat medn'+(m.mine?"":" l")+'">'+imesc(t(m.mine?"chat.med.raw":"chat.med.rawPeer"))+"</div>";
 return MED.urg[m.id]?'<div class="imstat medn">'+imesc(t("chat.med.urgent"))+"</div>":""}
/* 联系人详情：提醒组下面一组「Sora」，一行开关＋一段说明；对方正在确认时开关保持开、多一行「正在关闭」 */
function medProf(k){var p=MED.pref[k];if(!medV(k)||!p)return"";
 var h='<div class="gt">'+imesc(t("chat.med.group"))+'</div><div class="grp medgrp">';
 if(p.loading)h+='<div class="li">'+t("common.loading")+"</div>";
 else h+=imsw('data-immed="sw"'+(MED.busy[k]?' aria-busy="true"':""),p.enabled,t("chat.med.switch"))+(p.pendingOff?'<div class="li medclosing">'+imesc(t("chat.med.closing"))+"<small>"+imesc(t("chat.med.closingNote",{name:medPeerName(k)}))+"</small></div>":"");
 return h+'</div><div class="gn">'+imesc(t("chat.med.note"))+"</div>"}
function medClick(a){var k=a==="sw"?IP.k:CH.cur,v=medV(k),p=MED.pref[k];if(!v)return;
 if(a==="sw"){if(!p||p.loading||MED.busy[k]||p.pendingOff)return;MED.busy[k]=1;improfDraw();
  API.chat.medSet(v.id,!p.enabled).then(function(r){MED.busy[k]=0;MED.pref[k]={enabled:!!r.enabled,pendingOff:!!r.pendingOff};medRefresh(k)},function(e){MED.busy[k]=0;improfDraw();toast(errText(e))});return}
 if(a.slice(0,2)==="o:"){var id=a.slice(2);MED.open[id]=!MED.open[id];var m=imfm(k,id);if(m)impatch(k,m);return}
 var b=MED.batch[k];if(!b||b.state!=="confirming"||MED.busy[k])return;MED.busy[k]=1;imPaintRp();
 if(a==="send")API.chat.medConfirm(v.id).then(function(r){MED.busy[k]=0;medSetBatch(k,r.mediation)},function(e){MED.busy[k]=0;imPaintRp();toast(errText(e))});
 else if(a==="fix"){MED.busy[k]=0;MED.fix[k]=1;medRefresh(k);var ta=$("imta");if(ta)ta.focus()}}
/* ---- 发送：乐观显示 → 排队按序发出（断线时排着，恢复后再发；重试用同一个 clientId） ---- */
var IMN=0;
function imsend(k,b,file){var v=imc(k);if(!v)return;var cid=imuuid().replace(/[^A-Za-z0-9_-]/g,""),rp=CH.rp&&imfm(k,CH.rp),me=meU();CH.rp=null;
 var m={id:"l:"+cid,_l:1,_n:++IMN,_st:"sending",clientId:cid,seq:null,conversationId:v.id,kind:b.kind,mine:true,sender:{type:"user",id:me&&me.id,displayName:me&&me.dn},text:b.text||null,createdAt:new Date().toISOString(),
  replyTo:rp?{id:rp.id,seq:rp.seq,kind:rp.kind,sender:rp.sender,snippet:rp.kind==="text"?mdplain(rp.text).slice(0,120):rp.kind==="card"?rp.card.title:imtrText(rp),recalled:false,available:true,preview:rp.effect&&rp.effect.name==="invisible"?{kind:"effect",name:"invisible"}:null}:null,
  file:b.file||null,voice:b.voice?{durationMs:b.voice.durationMs,waveform:b.voice.waveform,mime:b.voice.mime,url:b.voice.url,heard:true}:null,effect:b.effect||null,can:{},status:null,_urg:b.urgent?1:0,_b:{urgent:b.urgent||undefined,effect:b.effect||undefined,kind:b.kind,text:b.text||undefined,replyTo:rp?rp.id:undefined,voice:b.voice?{durationMs:b.voice.durationMs,waveform:b.voice.waveform}:undefined},_file:file||null,_k:k};
 imM(k).items.push(m);imsortM(imM(k).items);CH.out.push(m);imPaintRp();if(CH.cur===k)imPaintMsgs(true);imkick()}
function imonline(){return navigator.onLine!==false}
function imkick(){if(CH.busyOut)return;var m=CH.out.filter(function(x){return x._st==="sending"||x._st==="queued"})[0];if(!m)return;
 if(!imonline()){CH.out.forEach(function(x){if(x._st==="sending"){x._st="queued";imrepaint(x)}});return}
 CH.busyOut=true;m._st="sending";imrepaint(m);var fin=function(){CH.busyOut=false;imkick()};
 imdeliver(m).then(function(r){var k=m._k;CH.out.splice(CH.out.indexOf(m),1);var nm=r.message;nm._so=m._so;if(m._urg)medUrgSet(nm.id);
   if(nm.effect)fxMark(nm.id);var B=imM(k),i=B.items.indexOf(m);if(i>=0)B.items.splice(i,1);if(nm.voice&&m.voice&&m.voice.url&&!API.live)nm.voice.url=nm.voice.url||m.voice.url;immerge(m._k,nm);
   var v=imc(m._k);if(v){v.lastMessage=imsum(nm);v.hasMessages=true;v.lastSeq=Math.max(v.lastSeq||0,nm.seq);v.readSeq=Math.max(v.readSeq||0,nm.seq);imtop(m._k)}
   if(CH.cur===m._k)imPaintMsgs(true);imPaintRowsSoon();fin()},
  function(e){if(e.code==="network"||e.status===0&&e.code!=="aborted"){m._st="queued";imrepaint(m);CH.busyOut=false;return}
   if(e.code==="aborted"){fin();return}m._st="failed";m._err=e;imrepaint(m);toast(errText(e));fin()})}
function imrepaint(m){if(CH.cur===m._k)impatch(m._k,m)}
/* 先传附件拿 fileId 再发消息；虚拟单聊走 /dm/:userId（后端这时才建会话，事件 conversation.update 带 peerUserId 来了再换成真实会话） */
function imdeliver(m){var v=imc(m._k),peer=v&&(v.virtual||!v.id)?v.peerUserId:null,id=v&&v.id,b={};for(var x in m._b)if(m._b[x]!==undefined)b[x]=m._b[x];b.clientId=m.clientId;
 var up=m._file&&!m._fid?(function(){var U=API.chat.upload(id,m._file,m.kind,peer,function(f){m._prog=f;imupprog(m)});m._ab=U.abort;return U.p.then(function(r){m._fid=r.file.id;m._ab=null;return r})})():Promise.resolve();
 return up.then(function(){if(m._fid)b.fileId=m._fid;var v2=imc(m._k);if(v2&&v2.id){peer=null;id=v2.id}return API.chat.send(id,b,peer)})}
function imupprog(m){if(!m._l)return 0;var el=document.querySelector('[data-mid="'+CSS.escape(m.id)+'"] .improg');if(el)el.style.setProperty("--p",m._prog||0);else if(m.kind==="file")imrepaint(m);return 0}
function imretry(cid){var m=CH.out.filter(function(x){return x.clientId===cid})[0];if(!m)return;m._st="sending";imrepaint(m);imkick()}
function imdrop(cid){var m=CH.out.filter(function(x){return x.clientId===cid})[0];if(!m)return;if(m._ab)m._ab();CH.out.splice(CH.out.indexOf(m),1);var B=imM(m._k),i=B.items.indexOf(m);if(i>=0)B.items.splice(i,1);if(CH.cur===m._k)imPaintMsgs();if(CH.busyOut&&m._st==="sending")CH.busyOut=false;imkick()}
/* 后端 Message → 列表行的 lastMessage 摘要 */
function imsum(m){return{id:m.id,seq:m.seq,kind:m.kind,senderType:m.sender.type,senderId:m.sender.id,senderName:m.sender.displayName,snippet:m.recalled?null:m.kind==="text"?mdplain(m.text).slice(0,120):m.kind==="card"?m.card&&m.card.title:m.kind==="voice"?imtrText(m):null,recalled:m.recalled,preview:m.effect&&m.effect.name==="invisible"&&!m.recalled?{kind:"effect",name:"invisible"}:null,createdAt:m.createdAt,system:m.kind==="system"&&m.system?m.system:undefined}}
/* 选了图片 / 文件：一个文件一条消息；大小超过后端上限的先挡下 */
var IMGT=/^image\/(jpeg|png|gif|webp|heic|heif|avif)$/i;   /* 和后端聊天图片消息接受的格式一致（chat/service.mjs IMAGE_TYPES） */
document.addEventListener("error",function(e){var im=e.target;if(!im||im.tagName!=="IMG")return;var w=im.closest&&im.closest(".imim");if(!w||w.classList.contains("imfail"))return;w.classList.add("imfail");
 var s=document.createElement("span");s.className="imph";s.innerHTML=IC.img+'<button type="button" class="imretry" data-imretry="1">'+t("common.retry")+"</button>";w.appendChild(s)},true);
document.addEventListener("click",function(e){var b=e.target.closest&&e.target.closest("[data-imretry]");if(!b)return;e.preventDefault();e.stopPropagation();var w=b.closest(".imim"),im=w&&w.querySelector("img");if(!im)return;
 w.classList.remove("imfail");var p=b.closest(".imph");if(p)p.remove();var u=im.getAttribute("src");im.src=u+(u.indexOf("?")<0?"?":"&")+"r="+Date.now()},true);
function impick(files,kind){var k=CH.cur;if(!imc(k))return;var max=API.live&&CFG.chat&&CFG.chat.maxUploadBytes||30*1048576;
 [].forEach.call(files||[],function(f){var kd=IMGT.test(f.type||"")?"image":"file";if(f.size>max){toast(t("chat.tooLarge",{name:f.name,max:fsize(max)}));return}
  var url=URL.createObjectURL(f),fo={id:null,kind:kd,mime:f.type,filename:f.name,size:f.size,url:url,thumbnailUrl:kd==="image"?url:null,width:null,height:null};
  if(kd==="image"){var im=new Image();im.onload=function(){fo.width=im.naturalWidth;fo.height=im.naturalHeight};im.src=url}
  imsend(k,{kind:kd,file:fo},f)})}
/* ---- 播放：同一时间只播一条；按消息的 mime 用 canPlayType 判断；流式读取（Range）可以拖动；播完调 heard ---- */
function imac(){try{var A=new(window.AudioContext||window.webkitAudioContext)();if(A.state==="suspended")A.resume();return A}catch(_){return null}}
/* T-158: one mic stream + one level-meter AudioContext per recorded segment; both are released together (a context left running keeps the iOS audio session in record/call mode) */
function imrel(Rc){if(!Rc)return;if(Rc.st)Rc.st.getTracks().forEach(function(t0){t0.stop()});Rc.st=null;try{Rc.src&&Rc.src.disconnect()}catch(_){}try{Rc.an&&Rc.an.disconnect()}catch(_){}Rc.src=Rc.an=null;var A=Rc.ac;Rc.ac=null;try{A&&A.state!=="closed"&&A.close()}catch(_){}}
/* T-158: the mic is open only while a segment is being recorded. Lift / pause / leaving ends the segment (recorder stopped, mic and context released);
   "+" opens the mic again for a new segment. One segment is sent as recorded; several are decoded and joined into one WAV (16 kHz mono 16-bit; a lower rate only past ~4 min, to stay under the size cap).
   Rc.job resolves with the draft's audio so far; the preview and send wait for it. */
function imseg(Rc){var mr=Rc.mr,ch=Rc.ch,io={st:Rc.st,src:Rc.src,an:Rc.an,ac:Rc.ac};Rc.mr=Rc.st=Rc.src=Rc.an=Rc.ac=null;Rc.ch=[];
 var p=Rc.job=new Promise(function(ok,no){var done=function(){imrel(io);if(ch.length)Rc.segs.push(new Blob(ch,{type:Rc.mime}));if(Rc.segs.length>1)imjoin(Rc.segs,Rc.acc).then(ok,no);else ok(Rc.segs[0]||null)};
   if(mr&&mr.state!=="inactive"){mr.onstop=done;try{mr.stop()}catch(_){done()}}else done()});
 p.then(function(b){if(Rc.job!==p)return;Rc.url&&URL.revokeObjectURL(Rc.url);Rc.url=b?URL.createObjectURL(b):null;if(Rc.pm)Rc.pm.voice.url=Rc.url},noop)}
function imjoin(segs,sec){var C=window.OfflineAudioContext||window.webkitOfflineAudioContext,sr=Math.max(8000,Math.min(16000,Math.floor(Math.min(imrecMax().bytes,8388608)*.95/2/Math.max(1,sec)))),A=new C(1,1,sr);   /* voice files are capped at 8 MiB by the server */
 return Promise.all(segs.map(function(b){return b.arrayBuffer().then(function(x){return new Promise(function(ok,no){A.decodeAudioData(x,ok,no)})})})).then(function(B){
  var n=B.reduce(function(a,b){return a+b.length},0),ab=new ArrayBuffer(44+n*2),v=new DataView(ab),o=44,w=function(q,x){for(var i=0;i<x.length;i++)v.setUint8(q+i,x.charCodeAt(i))};
  w(0,"RIFF");v.setUint32(4,36+n*2,true);w(8,"WAVEfmt ");v.setUint32(16,16,true);v.setUint16(20,1,true);v.setUint16(22,1,true);v.setUint32(24,sr,true);v.setUint32(28,sr*2,true);v.setUint16(32,2,true);v.setUint16(34,16,true);w(36,"data");v.setUint32(40,n*2,true);
  B.forEach(function(b){var c0=b.getChannelData(0),c1=b.numberOfChannels>1?b.getChannelData(1):null;for(var i=0;i<b.length;i++,o+=2){var x=c1?(c0[i]+c1[i])/2:c0[i];v.setInt16(o,Math.max(-1,Math.min(1,x))*32767,true)}});
  return new Blob([ab],{type:"audio/wav"})})}
/* open the mic for one segment (the first, or a continuation of the draft) */
function imrecMic(Rc){Rc.pend=true;
 navigator.mediaDevices.getUserMedia({audio:true}).then(function(st){if(CH.rec!==Rc||!Rc.pend){st.getTracks().forEach(function(t0){t0.stop()});return}Rc.st=st;var mt=imrecMime(),ch=Rc.ch=[];
  try{Rc.mr=mt?new MediaRecorder(st,{mimeType:mt}):new MediaRecorder(st)}catch(_){try{Rc.mr=new MediaRecorder(st)}catch(__){imrel(Rc);if(Rc.segs.length){imrecBack(Rc);toast(t("chat.rec.noMic"));return}Rc.real=false;if(API.live){imrecDrop(true);toast(t("chat.rec.noMic"));return}imrecGo(Rc);return}}
  Rc.mime=(Rc.mr.mimeType||mt||"audio/webm");
  Rc.mr.ondataavailable=function(ev){if(ev.data&&ev.data.size){ch.push(ev.data);Rc.bytes+=ev.data.size;if(Rc.on&&Rc.bytes>imrecMax().bytes*.92){Rc.full=true;imrecPause();toast(t("chat.rec.maxReached"))}}};Rc.mr.start(1000);
  var A=imac();if(A)try{Rc.ac=A;Rc.src=A.createMediaStreamSource(st);Rc.an=A.createAnalyser();Rc.an.fftSize=1024;Rc.src.connect(Rc.an);Rc.buf=new Uint8Array(Rc.an.fftSize)}catch(_){}
  if(Rc.ph==="hold"&&!CH.hold){if(Rc.segs.length)imrecBack(Rc);else imrecShort();return}imrecGo(Rc)},
 function(){if(CH.rec!==Rc)return;imsim();if(Rc.segs.length){imrecBack(Rc);return}Rc.real=false;if(API.live)imrecDrop(true);else imrecGo(Rc)})}
/* a continuation that did not start: back to the preview, the draft stays */
function imrecBack(Rc){try{if(Rc.mr&&Rc.mr.state!=="inactive")Rc.mr.stop()}catch(_){}Rc.mr=null;imrel(Rc);Rc.pend=false;Rc.on=false;Rc.ph="prev";imPaintIn()}
function implay(mid){var r=imfmAny(mid);if(!r)return;var m=r.m,Rc=CH.rec;
 if(mid==="recp"&&Rc&&Rc.real&&!m.voice.url&&Rc.job){Rc.job.then(function(){if(CH.rec===Rc&&Rc.pm===m&&m.voice.url)implay(mid)},noop);return}
 if(CH.pl&&CH.pl.mid===mid){if(CH.pl.paused){CH.pl.paused=false;imstart2()}else impause();return}
 if(CH.pl)imstop();if((m._p||0)>=imvd(m)-.05)m._p=0;
 if(mid!=="recp"&&!m.mine&&m.voice&&!m.voice.heard&&!m._l){m.voice.heard=true;var dot=document.querySelector('[data-mid="'+CSS.escape(mid)+'"] .imnew');if(dot)dot.remove();var v=imc(r.k);if(v&&v.id)API.chat.heard(v.id,m.id).then(null,noop)}
 CH.pl={mid:mid,k:r.k,paused:false};imstart2()}
function imstart2(){var P=CH.pl,r=imfmAny(P.mid);if(!r){CH.pl=null;return}var m=r.m;P.at=performance.now();P.from=m._p||0;
 if(!P.a){P.a=new Audio();P.a.preload="auto";P.a.src=m.voice.url;P.a.onerror=function(){if(CH.pl===P){toast(t("chat.cantPlay"));imstop()}}}
 try{if(P.from>0)P.a.currentTime=P.from}catch(_){}var pr=P.a.play();pr&&pr.catch(function(){});
 imupd(m);cancelAnimationFrame(CH.raf);CH.raf=requestAnimationFrame(imtick)}
function imtick(){var P=CH.pl;if(!P||P.paused)return;var r=imfmAny(P.mid);if(!r){imstop();return}var m=r.m,d=imvd(m),ct=P.a.currentTime||0;
 m._p=Math.max(ct,0);if(P.a.ended||m._p>=d+.4&&d>0){imdone();return}imupd(m);CH.raf=requestAnimationFrame(imtick)}
function impause(){var P=CH.pl;if(!P)return;P.paused=true;if(P.a)P.a.pause();cancelAnimationFrame(CH.raf);var r=imfmAny(P.mid);if(r)imupd(r.m)}
function imstop(){var P=CH.pl;if(!P)return;CH.pl=null;if(P.a){P.a.pause()}cancelAnimationFrame(CH.raf);var r=imfmAny(P.mid);if(r)imupd(r.m)}
function imdone(){var P=CH.pl,r=imfmAny(P.mid);CH.pl=null;if(P.a)P.a.pause();if(!r)return;r.m._p=0;imupd(r.m);
 if(P.mid==="recp"||!S.set.chatauto)return;var M=imM(r.k).items,i=M.indexOf(r.m);for(var j=i+1;j<M.length;j++){var n=M[j];if(n.kind==="voice"&&!n.mine&&n.voice&&!n.voice.heard&&imcanplay(n)){setTimeout(function(){if(!CH.pl&&imfm(r.k,n.id)){var row=document.querySelector('[data-mid="'+CSS.escape(n.id)+'"]'),sc=imms();if(row&&sc)row.scrollIntoView({block:"nearest",behavior:"smooth"});implay(n.id)}},350);return}}}
function imupd(m){var id=CH.rec&&m===CH.rec.pm?"recp":m.id,el=document.querySelector('[data-imw="'+(window.CSS?CSS.escape(id):id)+'"]');if(!el)return;var k=Math.round(improg(m)*el.children.length);
 [].forEach.call(el.children,function(b,j){b.classList.toggle("on",j<k)});var row=el.parentNode,d=row.querySelector(".imdur");if(d)d.textContent=fmt(imleft(m));
 var pb=row.querySelector(".impl"),p=implaying(m);if(pb&&pb.dataset.s!==String(p)){pb.dataset.s=p;pb.innerHTML=p?IC.pause:IC.play;pb.setAttribute("aria-label",p?t("common.pause"):t("common.play"))}}
function imseek(id,f){var r=imfmAny(id);if(!r)return;var m=r.m,P=CH.pl;m._p=Math.max(0,Math.min(.999,f))*imvd(m);
 if(P&&P.mid===id){if(P.a)try{P.a.currentTime=m._p}catch(_){}}imupd(m)}
/* 转文字：已有转写就展开 / 收起；没有就调接口（转写所有成员共用一份）；stt_unavailable 时提示并把菜单项置灰 */
function imtx(mid){var k=CH.cur,m=imfm(k,mid);if(!m)return;m._so=!imsttOpen(m);impatch(k,m)}
function imtxr(mid){var k=CH.cur,v=imc(k),m=imfm(k,mid);if(!m||!v||m._txb)return;m._txb=1;m._so=true;m._trq=1;
 API.chat.retx(v.id,m.id).then(function(r){m._txb=0;var x=imfm(k,mid)||m,cur=x.transcript&&x.transcript.state;if(r&&r.transcript&&cur!=="done"){   /* SSE 的 done 可能先于这个响应到：不要用响应里的 pending 盖回去 */x.transcript=r.transcript;if(x.can)x.can.transcribe=r.transcript.state==="none"||r.transcript.state==="failed"||r.transcript.state==="skipped"}impatch(k,x)},
  function(e){m._txb=0;if(e.code==="stt_unavailable"){CH.sttOff=true;toast(t("chat.sttOff"));if(CH.cur===k)imPaintMsgs()}else toast(e.code==="rate_limited"?t("chat.voice.transcript.rateLimited"):errText(e))})}
/* ---- 录音（照 iMessage）：按住波形键开始、松开结束 → 预览（✕ 丢弃｜试听、波形、「＋ 时长」接着录、发送）。
   格式按 05-聊天.md §5.3 的顺序协商：audio/mp4 → audio/webm;codecs=opus → audio/ogg;codecs=opus（MediaRecorder.isTypeSupported）；原始字节直接上传、不转码。
   自己计时（MP4 / WebM 常常没有时长信息）；波形摘要 48 个 0–255 随消息上报。上限取 /api/config.chat：maxVoiceSec、maxVoiceBytes，剩 10 秒时提示，到上限自动停。
   第一次按下只申请权限（弹窗会打断按住），拿到后提示再按一次；没有麦克风或不支持就用模拟录音（只在演示里能发；真实模式不能发假录音）。 */
var IMREC=["audio/mp4","audio/webm;codecs=opus","audio/ogg;codecs=opus","audio/webm","audio/ogg"];
function imrecMime(){if(!window.MediaRecorder||!MediaRecorder.isTypeSupported)return"";for(var i=0;i<IMREC.length;i++)try{if(MediaRecorder.isTypeSupported(IMREC[i]))return IMREC[i]}catch(_){}return""}
function imrecMax(){var c=API.live&&CFG.chat||{};return{sec:c.maxVoiceSec||300,bytes:c.maxVoiceBytes||8388608}}
function imrdur(){var Rc=CH.rec;if(!Rc)return 0;return Rc.acc+(Rc.on?(performance.now()-Rc.t0)/1000:0)}
function immic(){if(CH.mic)return;var md=navigator.mediaDevices;if(!md||!md.getUserMedia||!window.MediaRecorder){CH.mic="sim";return}
 try{navigator.permissions.query({name:"microphone"}).then(function(p){if(!CH.mic&&p.state==="granted")CH.mic="ok";if(!CH.mic&&p.state==="denied")CH.mic="sim"},function(){})}catch(_){}}
function imsim(){CH.mic="sim";toast(t(API.live?"chat.rec.noMic":"chat.rec.simulated"))}
function imrecDown(e){var b=$("imgo");if(!b||e.button>0)return;try{b.setPointerCapture(e.pointerId)}catch(_){}e.preventDefault();if(VL.h||vlBlocked(CH.rec&&CH.rec.k===CH.cur))return;CH.hold=true;vlBegin(e,"chat");
 if(!CH.mic){var md=navigator.mediaDevices;if(!md||!md.getUserMedia||!window.MediaRecorder){imsim();if(!API.live)imrecStart("hold");return}CH.mic="asking";md.getUserMedia({audio:true}).then(function(st){st.getTracks().forEach(function(t0){t0.stop()});CH.mic="ok";if(CH.hold)imrecStart("hold");else toast(t("chat.rec.again"))},function(){imsim();if(CH.hold&&!API.live)imrecStart("hold")});return}
 if(CH.mic==="asking")return;if(CH.mic==="sim"&&API.live){toast(t("chat.rec.noMic"));return}imrecStart("hold")}
function imrecUp(){if(!CH.hold)return;CH.hold=false;var Rc=CH.rec;if(Rc&&Rc.ph==="hold")imrecPause()}
function imrecStart(ph){if(CH.pl)imstop();var Rc=CH.rec;
 if(!Rc){Rc=CH.rec={k:CH.cur,ph:ph,acc:0,lv:[],real:CH.mic==="ok",on:false,pend:true,ch:[],segs:[],bytes:0,warned:false};if(Rc.real)imrecMic(Rc);else imrecGo(Rc)}
 else if(!Rc.pend&&!Rc.on){Rc.ph=ph;if(Rc.real)imrecMic(Rc);else imrecGo(Rc)}
 imPaintIn()}
function imrecGo(Rc){Rc.pend=false;Rc.on=true;Rc.t0=performance.now();cancelAnimationFrame(Rc.raf);var mx=imrecMax();
 (function f(){if(CH.rec!==Rc||!Rc.on)return;if(Rc.st&&performance.now()-Rc.t0>300&&Rc.st.getAudioTracks().some(function(x){return x.readyState==="ended"||x.muted})){vlAway("int");return}var L=0;if(Rc.an){Rc.an.getByteTimeDomainData(Rc.buf);var s=0;for(var i=0;i<Rc.buf.length;i+=4){var x=(Rc.buf[i]-128)/128;s+=x*x}L=Math.min(1,Math.sqrt(s/(Rc.buf.length/4))*5)}
   else{Rc.sm=(Rc.sm||.3)*.7+.3*Math.random()*(.25+.75*Math.abs(Math.sin(performance.now()/260)));L=Math.min(1,Rc.sm*1.6)}
   Rc.lv.push(Math.max(.06,L));var lv=$("imlv");if(lv){var B=lv.children,n=B.length,o=Rc.lv.length-n;for(var j=0;j<n;j++){var a=Rc.lv[o+j];B[j].style.height=(a==null?8:Math.round(8+a*92))+"%"}}
   var d=imrdur(),rt=$("imrt");if(rt){rt.textContent=fmt(d);rt.classList.toggle("vlend",d>=mx.sec-10)}
   if(!Rc.warned&&d>=mx.sec-10){Rc.warned=true;toast(t("chat.rec.left10"))}if(d>=mx.sec-.2){Rc.full=true;imrecPause();toast(t("chat.rec.maxReached"));return}Rc.raf=requestAnimationFrame(f)})()}
function imrecShort(){imrecDrop(true);toast(t("chat.rec.holdHint2"))}
function imrecPause(){var Rc=CH.rec;if(!Rc||Rc.pend||!Rc.on)return;
 var segd=(performance.now()-Rc.t0)/1000;Rc.on=false;cancelAnimationFrame(Rc.raf);
 if(Rc.ph==="hold"&&Rc.acc===0&&segd<.5){imrecShort();return}
 Rc.acc+=segd;Rc.ph="prev";var d=Math.max(.5,Rc.acc);Rc.pm={id:"recp",mine:true,sender:{type:"user"},voice:{durationMs:Math.round(d*1000),waveform:imwf48(Rc.lv),mime:Rc.mime,url:null},_p:0};
 if(Rc.real)imseg(Rc);else Rc.pm.voice.url=dcwav();
 imPaintIn()}
/* 录音电平 → 48 个 0–255 的波形摘要 */
function imwf48(L){var n=48,a=[],k=L.length/n;for(var i=0;i<n;i++){var s=0,c2=0;for(var j=Math.floor(i*k);j<Math.max(Math.floor((i+1)*k),Math.floor(i*k)+1)&&j<L.length;j++){s+=L[j];c2++}a.push(c2?s/c2:.08)}
 var mx=Math.max.apply(null,a)||1;return a.map(function(x){return Math.max(0,Math.min(255,Math.round(255*Math.max(.06,x/mx))))})}
function imrecDrop(quiet){var Rc=CH.rec;if(!Rc)return;CH.rec=null;cancelAnimationFrame(Rc.raf);if(CH.pl&&CH.pl.mid==="recp")imstop();
 try{if(Rc.mr&&Rc.mr.state!=="inactive")Rc.mr.stop()}catch(_){}imrel(Rc);
 if(!quiet||$("imir"))imPaintIn()}
function imrecSend(){var Rc=CH.rec,k=Rc&&Rc.k,v=imc(k);if(!Rc||!v)return;if(Rc.on)imrecPause();if(CH.pl&&CH.pl.mid==="recp")imstop();CH.rec=null;
 var dms=Math.max(300,Math.round(Rc.acc*1000)),wf=imwf48(Rc.lv);
 var fin=function(blob){imrel(Rc);
  var mime=(blob&&blob.type||Rc.mime||"audio/wav").split(";")[0],url=blob?URL.createObjectURL(blob):dcwav(),file=blob?new File([blob],"voice."+(/mp4/.test(mime)?"m4a":/ogg/.test(mime)?"ogg":/webm/.test(mime)?"webm":"wav"),{type:blob.type||mime}):null;
  if(!file&&!API.live){dcwav();file=new File([dcwav.b],"voice.wav",{type:"audio/wav"})}
  CH.lastRec={mime:blob?blob.type:"",size:blob?blob.size:0,ms:dms};
  imsend(k,{kind:"voice",_cr:Rc.cardRef,voice:{durationMs:dms,waveform:wf,mime:mime,url:url},effect:fxTake("voice")},file);imPaintIn()};
 if(Rc.real&&Rc.job)Rc.job.then(function(blob){if(Rc.url)URL.revokeObjectURL(Rc.url);fin(blob)},function(){if(!CH.rec){CH.rec=Rc;imPaintIn()}toast(errText({}))});else fin(null)}
/* ---- b96 (VL1, 2026-11-18): the voice key, made reliable ----
   Defect (Owner, iPhone, native app): keyboard open -> hold the voice key -> starting the recording rebuilt the whole input bar (the textarea
   was thrown away, so the keyboard closed and the bar dropped; the pressed key itself was thrown away too), so the finger was no longer on
   anything and the next lift / re-tap landed on the preview's send key, which sits exactly where the voice key was.
   Now:
   - the input bar is never rebuilt while recording: the recorder is an overlay (#vlov) on top of the untouched bar (textarea keeps focus,
     keyboard stays as it is, nothing moves); the board window's recorder (#cbrec) is laid over its "say something" row the same way;
   - the finger is tracked by its pointerId on window: moving off the key does not end anything, only that finger lifting does;
     pointercancel (the system took the touch) locks instead of ending; while the finger is down, full redraws of the chat / board window wait;
   - lift = what it always was here: under ~0.5 s -> nothing sent, hint "hold to talk, slide up to lock"; otherwise -> preview (listen / + more / send);
   - slide up past the lock (Telegram) -> locked: hands-free, bar = delete | timer + level | pause | send; pause -> the preview (listen, resume, send);
   - slide left past the threshold -> cancelled and discarded, with a toast;
   - delete is two taps (the trash turns into a red "Delete" for 3 s);
   - a click on send that belongs to the press which produced the preview is swallowed (no click-through);
   - leaving (background, lock screen, call / mic muted, another conversation, leaving chat) pauses and keeps the draft; starting a recording
     elsewhere while a draft exists is refused with a toast naming the conversation, instead of silently dropping it;
   - tap path: keyboard / switch / screen-reader activation of the key (a click with no press behind it) and the visually hidden
     "record hands-free" button start a locked recording; live-region announcements; reduced motion = no movement, only colour/opacity.
   VL_SEND_ON_LIFT: false keeps the existing "lift -> preview" (iMessage, and what every test and the Owner's habit are built on);
   true would be Telegram's "lift -> send". */
var VL_SEND_ON_LIFT=false;
var VL={h:null,prevT:0,lastPD:0,keyPD:0,sure:0,sureT:0,dirty:{},away:0};
function vlRM(){try{return matchMedia("(prefers-reduced-motion: reduce)").matches}catch(_){return false}}
function vlSay(x){var n=$("vlsr");if(!n){n=document.createElement("div");n.id="vlsr";n.className="vh";n.setAttribute("aria-live","assertive");n.setAttribute("role","status");document.body.appendChild(n)}n.textContent="";setTimeout(function(){n.textContent=x},30)}
function vlBuzz(){try{navigator.vibrate&&navigator.vibrate(12)}catch(_){}try{if(R.classList.contains("nat")&&typeof NWEB_NATIVE_CALL==="function"){var p=NWEB_NATIVE_CALL("haptic",{style:"medium"});p&&p.catch&&p.catch(noop)}}catch(_){}}
/* a draft that belongs elsewhere: refuse to start (and say where it is) instead of dropping it */
function vlBlocked(own){var Rc=CH.rec;if(!Rc||own)return false;var has=Rc.on||Rc.acc>0;if(!has){imrecDrop(true);return false}
 var v=imc(Rc.k);toast(t("chat.rec.draftElse",{name:v?imname(v):""}));return true}
/* ---- markup ---- */
function vlDel(){var s=VL.sure&&Date.now()-VL.sure<3000;return'<button class="glass round press vldel'+(s?" sure":"")+'" id="imrx" aria-label="'+t(s?"chat.rec.delSure":"chat.rec.del")+'">'+IC.trash+(s?"<span>"+t("chat.rec.delShort")+"</span>":"")+"</button>"}
function vlMark(Rc){var mx=imrecMax(),d=imrdur(),end=d>=mx.sec-10?" vlend":"";
 if(Rc.ph==="hold")return'<div class="glass cap imbox hold vlh" role="group" aria-label="'+t("chat.rec.recording")+'"><span class="vldot" aria-hidden="true"></span><span class="imrt'+end+'" id="imrt">'+fmt(d)+'</span><span class="vlcx" id="vlcx" aria-hidden="true">'+IC.back+"<span>"+t("chat.rec.slideCancel")+'</span></span><span class="vlkey" id="vlkey" aria-hidden="true">'+IC.mic+"</span></div>";
 if(Rc.ph==="app")return vlDel()+'<div class="glass cap imbox hold vll" role="group" aria-label="'+t("chat.rec.lockedNow")+'"><span class="vldot" aria-hidden="true"></span><span class="imrt'+end+'" id="imrt">'+fmt(d)+'</span><span class="imlv" id="imlv">'+Array(61).join("<i></i>")+'</span><button class="imstop vlpz" id="imstop" aria-label="'+t("chat.rec.pause")+'">'+IC.pause+'</button><button class="imsend go" id="imrs" aria-label="'+t("chat.rec.send")+'">'+IC.up+"</button></div>";
 var pm=Rc.pm;return vlDel()+'<div class="glass cap imbox prev">'+impb(pm,"recp")+imwv(pm,"recp")+(Rc.full?"":'<button class="imadd2" id="imrapp" aria-label="'+t("chat.rec.append")+'">+ '+fmt(Math.round(imvd(pm)))+"</button>")+'<button class="imsend go" id="imrs" aria-label="'+t("chat.rec.send")+'">'+IC.up+"</button></div>"}
/* the overlay over the untouched bar */
function vlOv(el,Rc){var ov=$("vlov");if(!ov||ov.parentNode!==el){if(ov)ov.remove();ov=document.createElement("div");ov.id="vlov";el.appendChild(ov)}
 el.classList.add("vlon");ov.className="vlov "+Rc.ph;ov.innerHTML=vlMark(Rc);if(Rc.ph==="prev")VL.prevT=performance.now()}
/* ---- the lock hint above the key ----
   b96 fix 2 (reported on the Duo native app: keyboard up -> no hint): the hint used to be position:fixed on body, placed from the key's
   getBoundingClientRect at press time. While the iOS keyboard is up the visual viewport is shrunk / panned, and a viewport-fixed box placed from
   those numbers can land behind the keyboard or off the visible area; it also stayed put if the bar moved during the hold.
   Now the hint is an absolutely positioned child of the input bar's own container (#imin; in a board window, the container the recorder overlay
   uses), placed by the DIFFERENCE between the key's and the container's rects. A difference of two rects taken in the same coordinate space is
   unaffected by any viewport offset, pan, page shift or ancestor transform, and the hint then moves together with the bar whatever moves it.
   Its height is fitted to the free space above the key (visible viewport top / header bottom): full 88, compact (lock only) down to 40, or beside
   the key when there is no room above; the slide-up threshold is the distance to the hint's middle, so it never needs more travel than is visible. */
function vlHost(h){if(h.src==="cb"){var s=document.querySelector("#cbW .cbsay");return s&&s.offsetParent}return $("imin")}
function vlPill(h){var host=vlHost(h);if(!host)return;var p=$("vllk");if(!p){p=document.createElement("div");p.id="vllk";p.setAttribute("aria-hidden","true")}if(p.parentNode!==host)host.appendChild(p);
 p.className="vllk"+(vlRM()?" rm":"");p.innerHTML='<i class="vllo">'+{{I:lock-open}}+'</i><i class="vllc">'+IC.lock+'</i><i class="vlch">'+{{I:chevron-up}}+"</i>";
 p.style.setProperty("--vlp","0");p.hidden=false;vlPlace(h);
 var bx=document.querySelector(h.src==="cb"?"#cbrec":"#imir");if(h.src==="cb"&&bx&&!bx.offsetWidth)bx=document.querySelector("#cbW .cbsay");h.cd=Math.max(90,Math.min(150,Math.round((bx?bx.getBoundingClientRect().width:300)*.38)))}
/* top of the free space above the key: the visible viewport's top, or the bottom of a header row that is on screen above the key */
function vlTopLine(h,k){var vv=window.visualViewport,t=vv&&vv.scale>.99&&vv.scale<1.01?Math.max(0,vv.offsetTop):0;
 [].forEach.call(document.querySelectorAll(h.src==="cb"?"#cbW .cbwh":"#imth,.llbar,#imbar>*"),function(e){var x=e.getBoundingClientRect();if(x.height&&x.bottom>t&&x.bottom<=k.top+1&&getComputedStyle(e).visibility!=="hidden")t=x.bottom});return t}
function vlPlace(h){var p=$("vllk"),key=h.src==="cb"?$("cbsyb"):$("imgo"),host=p&&p.parentNode;if(!p||!key||!host||p.hidden)return;
 var k=key.getBoundingClientRect(),b=host.getBoundingClientRect(),top=vlTopLine(h,k),av=Math.floor(k.top-12-top-4),side=av<40,H=side?40:Math.min(88,av),ky=k.top+k.height/2,ld;
 p.classList.toggle("mini",!side&&H<64);p.classList.toggle("side",side);p.style.height=H+"px";
 if(side){p.style.left=Math.round(k.left-b.left-48)+"px";p.style.bottom=Math.round(b.bottom-k.bottom+(k.height-40)/2)+"px";p.style.setProperty("--vlpm","0px");ld=48}
 else{p.style.left=Math.round(k.left-b.left+k.width/2-20)+"px";p.style.bottom=Math.round(b.bottom-k.top+12)+"px";p.style.setProperty("--vlpm",Math.max(0,Math.min(10,av-H))+"px");ld=Math.round(k.height/2+12+H/2)}
 h.ld=Math.max(36,Math.min(ld,Math.floor(ky-top)))}   /* finger reaches the middle of the hint = locked; never more than the visible travel, never under 36 */
if(window.visualViewport){var vl0vv=function(){var h=VL.h;if(h&&!h.lk&&!h.done)vlPlace(h)};var vl0g=function(){dqFrame("vl.vv",vl0vv)};dqsOn("vl",visualViewport,"resize",vl0g);dqsOn("vl",visualViewport,"scroll",vl0g)}
function vlPillOff(lk){var p=$("vllk");if(!p)return;if(lk){p.classList.add("on");setTimeout(function(){if(!VL.h)p.hidden=true;p.classList.remove("on")},vlRM()?0:260)}else p.hidden=true}
/* ---- press / move / lift ---- */
function vlBegin(e,src){var key=src==="cb"?$("cbsyb"):$("imgo");if(!key)return;var r=key.getBoundingClientRect();VL.keyPD=Date.now();
 VL.h={pid:e.pointerId,x0:e.clientX,y0:e.clientY,src:src,lk:false,done:false,r:{l:r.left,t:r.top,w:r.width,h:r.height}};vlPill(VL.h)}
function vlMove(e){var h=VL.h;if(!h||e.pointerId!==h.pid||h.lk||h.done)return;var Rc=CH.rec;
 var dx=Math.min(0,e.clientX-h.x0),dy=Math.min(0,e.clientY-h.y0),up=-dy>=-dx,p=up?Math.min(1,-dy/h.ld):0,c=up?0:Math.min(1,-dx/h.cd);
 var pl=$("vllk");if(pl)pl.style.setProperty("--vlp",p.toFixed(3));
 var ov=$("vlov"),host=h.src==="cb"?$("cbrec"):ov;if(host){host.style.setProperty("--vlc",c.toFixed(3));host.style.setProperty("--vldx",Math.round(dx)+"px");host.style.setProperty("--vldy",Math.round(up?Math.max(dy,-h.ld):0)+"px");host.classList.toggle("vlup",up&&p>0)}
 if(p>=1&&Rc&&Rc.ph==="hold")vlLock();else if(c>=1)vlCancel()}
function vlLock(){var h=VL.h,Rc=CH.rec;if(!Rc)return;if(h)h.lk=true;CH.hold=false;Rc.ph="app";Rc.lk=1;vlPillOff(true);vlBuzz();vlSay(t("chat.rec.lockedNow"));imPaintIn()}
function vlCancel(){var h=VL.h;if(h)h.done=true;CH.hold=false;vlPillOff();vlBuzz();if(CH.rec)imrecDrop();toast(t("chat.rec.canceled"));vlSay(t("chat.rec.canceled"))}
/* window pointerup / pointercancel (from the chat gesture handler's end()) */
function vlEnd(e){var h=VL.h;if(!h){imrecUp();return}if(!e||e.pointerId!==h.pid)return;VL.h=null;vlPillOff();vlFlush();
 if(h.lk||h.done)return;var Rc=CH.rec;
 if(e.type==="pointercancel"&&Rc&&Rc.ph==="hold"&&!Rc.pend&&imrdur()>=.5){vlLock();return}   /* the system took the touch: keep recording, hands-free */
 if(Rc&&Rc.ph==="hold"&&!Rc.pend&&imrdur()>=.5&&baSendRecorded(h.src)){CH.hold=false;return}
 if(VL_SEND_ON_LIFT&&Rc&&Rc.ph==="hold"&&!Rc.pend&&imrdur()>=.5){CH.hold=false;if(h.src==="cb")cbRecSend();else imrecSend();vlSay(t("chat.rec.sent"));return}
 imrecUp();if(CH.rec&&CH.rec.ph==="prev")vlSay(t("chat.rec.paused"))}
/* a click on send coming from the press that ended in the preview (the finger was already there) is not a send */
function vlEat(){return VL.lastPD<VL.prevT&&performance.now()-VL.prevT<700}
/* delete needs a second tap within 3 s */
function vlDrop(b){if(VL.sure&&Date.now()-VL.sure<3000){VL.sure=0;imrecDrop();vlSay(t("chat.rec.deleted"));return}
 var kf=document.activeElement===b;VL.sure=Date.now();clearTimeout(VL.sureT);imPaintIn();var nb=$("imrx");if(kf&&nb)nb.focus({preventScroll:true});vlSay(t("chat.rec.delSure"));
 VL.sureT=setTimeout(function(){VL.sure=0;if(CH.rec)imPaintIn()},3000)}
/* tap path: a click on the key with no press behind it (keyboard, switch control, screen reader) or the hands-free button -> locked recording */
function vlTap(src,force){if(!force&&Date.now()-VL.keyPD<1500)return;
 if(CH.rec){if(src==="cb"?cbRecOwn():CH.rec.k===CH.cur)return;if(vlBlocked(false))return}if(src==="cb")CB.vw={k:CH.cur,det:CB.det};
 var go=function(){CH.hold=false;imrecStart("app");if(CH.rec){CH.rec.lk=1;imPaintIn()}vlSay(t("chat.rec.lockedNow"))};
 if(CH.mic==="ok"||CH.mic==="sim"&&!API.live){go();return}if(CH.mic==="sim"&&API.live){toast(t("chat.rec.noMic"));return}if(CH.mic==="asking")return;
 var md=navigator.mediaDevices;if(!md||!md.getUserMedia||!window.MediaRecorder){imsim();if(!API.live)go();return}
 CH.mic="asking";md.getUserMedia({audio:true}).then(function(st){st.getTracks().forEach(function(t0){t0.stop()});CH.mic="ok";go()},function(){imsim();if(!API.live)go()})}
/* leaving mid-recording: pause, keep the draft */
function vlAway(why){var h=VL.h;if(h){VL.h=null;vlPillOff();vlFlush()}CH.hold=false;var Rc=CH.rec;if(!Rc)return;
 if(Rc.pend&&Rc.segs.length){imrecBack(Rc);return}
 if(Rc.pend||Rc.ph==="hold"&&imrdur()<.5){imrecDrop(true);return}
 if(Rc.on){if(Rc.ph==="hold")Rc.ph="app";imrecPause();Rc.away=why||1}}
/* full redraws wait while the finger is down (they would replace the element the finger is on) */
function vlHeld(k){if(VL.h){VL.dirty[k]=1;return true}return false}
function vlFlush(){var d=VL.dirty;VL.dirty={};if(d.chat&&$("chat"))imDraw();if(d.cb&&typeof cbPaintWin==="function")cbPaintWin()}
var vl0draw=imDraw;imDraw=function(){if(vlHeld("chat"))return;return vl0draw.apply(this,arguments)};
setTimeout(function(){if(typeof cbPaintWin==="function"){var c0=cbPaintWin;cbPaintWin=function(){if(vlHeld("cb"))return;return c0.apply(this,arguments)}}},0);
/* listeners */
addEventListener("pointerdown",function(){VL.lastPD=performance.now()},true);
addEventListener("pointermove",vlMove,true);
/* the key must not take focus, start a text selection, or let iOS turn the press into a scroll / callout (keyboard stays where it is) */
document.addEventListener("touchstart",function(e){var k=e.target.closest&&e.target.closest("#imgo:not(.go),#cbsyb.mic");if(k&&e.cancelable)e.preventDefault()},{capture:true,passive:false});
document.addEventListener("mousedown",function(e){var k=e.target.closest&&e.target.closest("#imgo:not(.go),#cbsyb.mic,#vlov");if(k)e.preventDefault()},true);
document.addEventListener("visibilitychange",function(){if(document.hidden){if(CH.rec&&(CH.rec.on||CH.rec.pend))vlAway("bg")}else if(CH.rec&&CH.rec.away){CH.rec.away=0;toast(t("chat.rec.pausedAway"))}});
addEventListener("pagehide",function(){if(CH.rec&&(CH.rec.on||CH.rec.pend))vlAway("bg")});
document.addEventListener("click",function(e){var b=e.target.closest&&e.target.closest("#vlhf");if(!b)return;e.preventDefault();e.stopPropagation();vlTap(b.closest("#cbW")?"cb":"chat",true)},true);
/* ---- 新建 Agent 会话：直接进入空会话（首条文字之后后端自动起标题，之后可以在资料页改名） ---- */
function imnewAgent(){if(!imCanNew())return;var b=$("imn");if(b)b.disabled=true;
 API.chat.create({type:"assistant"}).then(function(r){if(b)b.disabled=false;var k=imput(r.conversation);imtop(k);imPaintRows();imopen(k);setTimeout(function(){var ta=$("imta");ta&&ta.focus({preventScroll:true})},80);if(CH.me)CH.me.assistant.conversations++},
  function(e){if(b)b.disabled=false;toast(e.code==="assistant_limit"?t("chat.agent.limit",{n:imAsst().maxConversations||50}):errText(e))})}
/* ---- 资料页（点对话顶部的头像 / 名字）：单聊＝对方资料、共同的群、静音、添加人（建新群）；群＝改名、成员、加人、移人、退出、静音；Agent＝改名、助手在线状态、删除；通知＝静音 ---- */
var IP={k:null,prof:null,full:null,busy:false,pick:null,title:null};
function improfile(){var k=CH.cur,v=imc(k);if(!v)return;IP.k=k;IP.prof=null;IP.full=null;IP.title=null;OV.f=improfDraw;improfDraw();
 if(v.type==="dm")API.chat.profile(v.peerUserId).then(function(r){if(IP.k===k){IP.prof=r;if($("improf"))improfDraw()}},function(e){toast(errText(e))});
 if(v.id&&v.type==="group")API.chat.get(v.id).then(function(r){if(IP.k===k){IP.full=r.conversation;imput(r.conversation,true);if($("improf"))improfDraw()}},noop);
 if(v.type==="assistant")imcaps().then(function(){if(IP.k===k&&$("improf"))improfDraw()})}
function sesCan(v){var A0=imAsst();return!!(v&&v.id)&&!!(A0.mode==="channel"?A0.online:A0.available)}
function sesIconSec(v){if(!v.id)return"";var cur=v.icon&&SIC[v.icon.name]?v.icon.name:"",col=sesCol(v),tx=sesTxt(v.title);
 var h='<div class="gt">'+t("chat.sessionMeta.icon")+'</div><div class="grp sesic"><div class="sesg" role="group" aria-label="'+t("chat.sessionMeta.icon")+'">'+
  '<button type="button" class="sesb gen" data-sesgen="icon" aria-label="'+t("chat.sessionMeta.chooseIcon")+'" title="'+t("chat.sessionMeta.chooseIcon")+'"'+(sesCan(v)?"":" disabled")+">"+(IP.gen&&IP.gen.icon?SPIN:IC.spark)+"</button>"+
  '<button type="button" class="sesb tx'+(cur?"":" on")+'" data-sesic="" aria-pressed="'+!cur+'" aria-label="'+t("chat.sessionMeta.clearIcon")+'"><b>'+imesc(tx||"Aa")+"</b></button>"+
  SESN.map(function(n){return'<button type="button" class="sesb'+(n===cur?" on":"")+'" data-sesic="'+n+'" aria-pressed="'+(n===cur)+'" aria-label="'+n+'"'+(n===cur?' style="background:'+SESC[col]+';color:#fff"':"")+">"+SIC[n]+"</button>"}).join("")+"</div>";
 if(cur)h+='<div class="sescols" role="group" aria-label="'+t("chat.sessionMeta.color")+'">'+SESK.map(function(c){return'<button type="button" class="sesc'+(c===col?" on":"")+'" data-sescol="'+c+'" aria-pressed="'+(c===col)+'" aria-label="'+c+'" style="background:'+SESC[c]+'"></button>'}).join("")+"</div>";
 h+="</div>";if(!sesCan(v))h+='<div class="gn">'+t("chat.sessionMeta.offline")+"</div>";return h}
function sesHead(k){if(CH.cur!==k)return;var a=document.querySelector("#imhd .imav"),v=imc(k);if(a&&v){var d=document.createElement("div");d.innerHTML=imav(v);if(d.firstChild)a.replaceWith(d.firstChild)}var b=document.querySelector("#imhd b");if(b&&v)b.textContent=imname(v)}
function sesEdit(k){var v=imc(k);if(!v)return;IP.k=k;IP.prof=null;IP.full=null;IP.title=null;IP.gen={};OV.f=improfDraw;improfDraw()}
document.addEventListener("click",function(e){var b=e.target.closest&&e.target.closest("[data-sesic],[data-sescol],[data-sesgen]");if(!b||!$("improf"))return;var v=imc(IP.k);if(!v||!v.id)return;e.preventDefault();e.stopPropagation();
 if(b.dataset.sesgen){var f=b.dataset.sesgen;if(b.disabled||IP.gen&&IP.gen[f])return;IP.gen=IP.gen||{};IP.gen[f]=1;improfDraw();var k0=IP.k;
  API.chat.suggest(v.id,[f]).then(function(){setTimeout(function(){if(IP.k===k0&&IP.gen&&IP.gen[f]){IP.gen={};if($("improf"))improfDraw();toast(t("chat.sessionMeta.timeout"))}},33000)},function(er){IP.gen={};if($("improf"))improfDraw();toast(er&&er.code==="assistant_offline"?t("chat.sessionMeta.offline"):errText(er))});return}
 var ic=b.dataset.sescol?(v.icon?{name:v.icon.name,color:b.dataset.sescol}:null):b.dataset.sesic?{name:b.dataset.sesic,color:v.icon&&SESC[v.icon.color]?v.icon.color:sesCol(v)}:null;if(b.dataset.sescol&&!ic)return;
 API.chat.seticon(v.id,ic).then(function(r){imput(r.conversation,true);imPaintRows();sesHead(IP.k);if($("improf"))improfDraw()},function(er){toast(errText(er))})},true);
/* 长按助手会话行 → 编辑页（520ms；移动超过 8 或松手就取消；之后那一下 click 不算） */
(function(){var T=0,K=null,x0=0,y0=0,off=function(e){if(e&&e.type==="pointermove"&&Math.abs(e.clientX-x0)<8&&Math.abs(e.clientY-y0)<8)return;K=null;clearTimeout(T)};
 document.addEventListener("pointerdown",function(e){off();if(e.button>0)return;var r=e.target.closest&&e.target.closest("#iml .imr[data-cv]");if(!r||R.classList.contains("sel"))return;var v=imc(r.dataset.cv);if(!v||v.type!=="assistant"||!v.id)return;K=r.dataset.cv;x0=e.clientX;y0=e.clientY;
  T=setTimeout(function(){var k=K;K=null;if(!k)return;CH.lpEat=Date.now();sesEdit(k)},520)},true);
 ["pointermove","pointerup","pointercancel"].forEach(function(n){document.addEventListener(n,off,true)});document.addEventListener("scroll",function(){off()},true);
 document.addEventListener("click",function(e){if(CH.lpEat&&Date.now()-CH.lpEat<700&&e.target.closest&&e.target.closest("#iml .imr")){e.preventDefault();e.stopPropagation()}},true)})();
function imsw(a,on,lab){return'<div class="li">'+lab+'<button class="sw" role="switch" '+a+' aria-checked="'+!!on+'" aria-label="'+imesc(lab)+'"></button></div>'}
function improfDraw(){var v=imc(IP.k);if(!v){shut();return}var h="",P=IP.prof,F=IP.full||v,kind;
 if(v.type==="dm"){var u=P?P.user:v.peer;kind="@"+imesc(u&&u.username||"");
  h+='<div class="imdh">'+imuav(u)+"<b>"+imesc(imuname(u))+"</b><small>"+kind+'</small><div class="bds">'+(P?'<span class="sxbd'+(P.user.isAdmin?" ad":"")+'">'+t(P.user.isAdmin?"admin.role.admin":"admin.role.member")+"</span>":"")+(u&&u.disabled?'<span class="sxbd off">'+t("chat.disabled")+"</span>":"")+"</div></div>";
  var g1=(u&&u.username&&!u.disabled?'<button class="li sxb" data-uhome="'+imesc(String(u.id||u.username))+'">'+IC.user2+"<span>"+t("user.viewHome")+"</span></button>":"")+(u&&!u.disabled?'<button class="li sxb" data-improf="addp">'+IC.plus+"<span>"+t("chat.prof.addPeople")+"</span></button>":"");
  if(g1)h+='<div class="grp">'+g1+"</div>"+(u&&!u.disabled?'<div class="gn">'+t("chat.prof.addPeopleNote")+"</div>":"");
  if(P&&P.commonGroups.length)h+='<div class="gt">'+t("chat.prof.common")+'</div><div class="grp">'+P.commonGroups.map(function(g){return'<button class="li" data-improf="grp" data-id="'+imesc(g.id)+'"><span class="imdm"><i class="imav gp">'+IC.users+"</i>"+imesc(g.title||t("chat.kind.groupName"))+"</span><small>"+t("chat.kind.group",{n:g.memberCount})+"</small></button>"}).join("")+"</div>";
  h+=llProfRow(v);
  if(v.id)h+='<div class="gt">'+t("chat.alerts")+'</div><div class="grp">'+imsw('data-immu="1"',v.muted,t("chat.mute"))+"</div>";
  h+=medProf(IP.k)}
 else if(v.type==="group"){var ms=(F.members||[]);
  h+='<div class="imdh">'+imav(v)+"<b>"+imesc(imname(v))+"</b><small>"+t("chat.kind.group",{n:F.memberCount||ms.length})+"</small></div>";
  h+='<div class="gt">'+t("chat.prof.groupName")+'</div><div class="grp"><label class="li sxin"><input id="imtitle" maxlength="64" placeholder="'+t("chat.prof.groupNamePh")+'" value="'+imesc(IP.title!=null?IP.title:v.title||"")+'"></label></div>';
  h+=llProfRow(v);
  h+='<div class="gt">'+t("chat.members")+'</div><div class="grp">'+ms.map(function(u){var me=imMine(u.id);return'<div class="li"><span class="imdm">'+imuav(u)+imesc(imuname(u))+(u.disabled?' <span class="sxbd off">'+t("chat.disabled")+"</span>":"")+"</span>"+(me?"<small>"+t("chat.you")+"</small>":v.can.removeMembers?'<button class="lnk red" data-improf="kick" data-id="'+imesc(u.id)+'">'+t("chat.prof.remove")+"</button>":"")+"</div>"}).join("")+
   (v.can.addMembers?'<button class="li sxb" data-improf="addm">'+IC.plus+"<span>"+t("chat.prof.addMembers")+"</span></button>":"")+"</div>";
  h+='<div class="gt">'+t("chat.alerts")+'</div><div class="grp">'+imsw('data-immu="1"',v.muted,t("chat.mute"))+"</div>";
  if(v.can.leave)h+='<div class="grp"><button class="li sxb red" data-improf="leave"><span>'+t("chat.prof.leave")+"</span></button></div>"}
 else if(v.type==="assistant"){var A0=imAsst();
  h+='<div class="imdh">'+imav(v)+"<b>"+imesc(imname(v))+"</b><small>"+imesc(imBotName())+"</small>"+(asstIntro()?'<p class="imintro">'+imesc(asstIntro())+"</p>":"")+"</div>";
  h+='<div class="gt">'+t("chat.prof.title")+'</div><div class="grp"><label class="li sxin sesti"><input id="imtitle" maxlength="64" placeholder="'+t("chat.agent.untitled")+'" value="'+imesc(IP.title!=null?IP.title:v.title||"")+'"><button type="button" class="sesgen" data-sesgen="title" aria-label="'+t("chat.sessionMeta.generateTitle")+'" title="'+t("chat.sessionMeta.generateTitle")+'"'+(sesCan(v)?"":" disabled")+">"+(IP.gen&&IP.gen.title?SPIN:IC.spark)+"</button></label></div>";h+=sesIconSec(v);
  h+='<div class="grp"><div class="li">'+t("chat.prof.status")+"<small>"+(A0.mode==="channel"?'<span class="sxbd '+(A0.online?"ok":"off")+'">'+t(A0.online?"chat.agent.online":"chat.agent.offlineShort")+"</span>":'<span class="sxbd'+(A0.available?" ok":" off")+'">'+t(A0.available?"chat.agent.online":"chat.agent.unavailable")+"</span>")+"</small></div></div>";
  if(A0.mode==="channel"&&!A0.online)h+='<div class="gn">'+t("chat.agent.offline")+"</div>";
  h+='<div class="gt">'+t("chat.alerts")+'</div><div class="grp">'+imsw('data-immu="1"',v.muted,t("chat.mute"))+"</div>";
  h+='<div class="grp"><button class="li sxb red" data-improf="del"><span>'+t("chat.agent.delete")+'</span></button></div><div class="gn">'+t("chat.agent.deleteNote")+"</div>"}
 else{h+='<div class="imdh">'+imav(v)+"<b>"+imesc(imname(v))+"</b><small>"+t("chat.kind.notice")+'</small></div><div class="gt">'+t("chat.alerts")+'</div><div class="grp">'+imsw('data-immu="1"',v.muted,t("chat.set.muteNotice"))+'</div><div class="gn">'+t("chat.set.notifNote")+"</div>"}
 var ph=imM(IP.k).items.filter(function(m){return m.kind==="image"&&m.file&&!m._l});
 if(ph.length)h+='<div class="gt">'+t("chat.photos")+'</div><div class="imdg">'+ph.slice(-16).map(function(m){var f=m.file;return'<i class="'+(f.cls||"")+'" data-imimg="'+imesc(m.id)+'" role="button" aria-label="'+t("chat.photo")+'">'+(f.thumbnailUrl||f.url?'<img src="'+imesc(f.thumbnailUrl||f.url)+'" alt="" loading="lazy">':"")+"</i>"}).join("")+"</div>";
 var cur=$("improf");if(cur&&cur.dataset.h===String(imhash(h))&&cur.dataset.k===IP.k)return;   /* 内容没变就不重画（免得点到正被换掉的按钮） */
 var ti=$("imtitle"),foc=ti&&document.activeElement===ti;
 ov('<div class="sheetwrap" data-shut="1"><section class="glass sheet" id="improf" data-h="'+imhash(h)+'" data-k="'+imesc(IP.k)+'" role="dialog" aria-modal="true" aria-label="'+t("chat.details")+'"><header><b>'+t("chat.detailsShort")+'</b><button data-improfok="1">'+t("common.done")+"</button></header>"+h+"</section></div>");if(foc&&$("imtitle"))$("imtitle").focus()}
/* 资料页里的改名：点「完成」或离开输入框时存 */
function imtitleSave(){var i=$("imtitle"),v=imc(IP.k);if(!i||!v||!v.id)return;var nv=i.value.trim();IP.title=nv;if(nv===(v.title||""))return;
 API.chat.rename(v.id,nv).then(function(r){imput(r.conversation,true);IP.title=null;imPaintRows();var hd=document.querySelector("#imhd b");if(hd&&CH.cur===IP.k)hd.textContent=imname(imc(IP.k));toast(t("chat.prof.renamed"))},function(e){toast(errText(e))})}
/* 选成员（DM 的「添加人」= 与对方＋所选的人建新群；群的「加人」） */
function impicker(mode){var v=imc(IP.k);if(!v)return;IP.pick={mode:mode,sel:{},items:null};imPickDraw();
 API.chat.contacts().then(function(r){if(!IP.pick)return;var ex={};(mode==="dm"?[v.peer]:(IP.full||v).members||[]).forEach(function(u){if(u)ex[u.id]=1});IP.pick.items=(r.items||[]).filter(function(u){return!ex[u.id]&&!u.disabled});imPickDraw()},function(e){toast(errText(e))})}
function imPickDraw(){var P=IP.pick;if(!P)return;OV.f=imPickDraw;var n=Object.keys(P.sel).length;
 ov('<div class="sheetwrap" data-shut="1"><section class="glass sheet" role="dialog" aria-modal="true" aria-label="'+t("chat.prof.pick")+'"><header><button data-impickx="1" style="color:inherit">'+t("common.cancel")+"</button><b>"+t(P.mode==="dm"?"chat.prof.addPeople":"chat.prof.addMembers")+'</b><button data-impickok="1"'+(n&&!IP.busy?"":" disabled")+">"+t(P.mode==="dm"?"chat.prof.createGroup":"common.add")+"</button></header>"+
  '<div class="gt">'+t(P.mode==="dm"?"chat.prof.pickDm":"chat.prof.pick")+'</div><div class="grp">'+(P.items?P.items.length?P.items.map(function(u){var on=!!P.sel[u.id];return'<button class="li impk" data-impk="'+imesc(u.id)+'" aria-pressed="'+on+'">'+imuav(u)+'<span class="sxt">'+imesc(imuname(u))+'</span><span class="imck2">'+IC.chk+"</span></button>"}).join(""):'<div class="li">'+t("chat.prof.nobody")+"</div>":'<div class="li">'+t("common.loading")+"</div>")+"</div></section></div>")}
function imPickOk(){var P=IP.pick,v=imc(IP.k);if(!P||!v||IP.busy)return;var ids=Object.keys(P.sel).map(function(x){var u=(P.items||[]).filter(function(z){return String(z.id)===x})[0];return u?u.id:x});if(!ids.length)return;IP.busy=true;imPickDraw();
 if(P.mode==="dm")API.chat.create({type:"group",userIds:[v.peerUserId].concat(ids)}).then(function(r){IP.busy=false;IP.pick=null;shut();var k=imput(r.conversation);imtop(k);imPaintRows();imopen(k);toast(t("chat.prof.groupMade"))},function(e){IP.busy=false;imPickDraw();toast(errText(e))});
 else API.chat.addMembers(v.id,ids).then(function(r){IP.busy=false;IP.pick=null;IP.full=r.conversation;imput(r.conversation,true);improfDraw();toast(t("chat.prof.added"))},function(e){IP.busy=false;imPickDraw();toast(errText(e))})}
/* 删除：Agent 会话是真删（二次确认并说明）；单聊是「对自己清空并隐藏消息」（行本身常驻）；群是对自己删除；通知会话不能删 */
function imdel(keys,after){var L=keys.map(imc).filter(function(v){return v&&v.id&&v.type!=="notify"});if(!L.length){toast(t("chat.delNone"));return}
 var ag=L.filter(function(v){return v.type==="assistant"}).length,dm=L.filter(function(v){return v.type==="dm"}).length,txt=[];
 if(ag)txt.push(t("chat.delAgentNote"));if(dm)txt.push(t("chat.delDmNote"));if(L.length-ag-dm)txt.push(t("chat.delGroupNote"));
 (($("sx")||$("improf"))?ask2:ask)(L.length>1?t("chat.delMany"):ag?t("chat.agent.deleteQ"):dm?t("chat.clearQ"):t("chat.delOne"),txt.join(" "),t(ag&&L.length===1?"common.delete":dm&&L.length===1?"chat.clear":"common.delete"),function(){
  var ids=L.map(function(v){return v.id}),p=ids.length>1?API.chat.batch(ids,"delete"):API.chat.remove(ids[0]);
  p.then(function(){L.forEach(function(v){var k=ck(v);if(v.type==="dm"){v.hasMessages=false;v.lastMessage=null;v.unread=false;delete CH.ms[k];var s=CH.sec.people.keys,i=s.indexOf(k);if(i>=0){s.splice(i,1);s.push(k)}}else{imunkey(k);delete CH.cv[k];delete CH.ms[k]}
     if(k===CH.cur&&v.type!=="dm"){CH.cur=null;R.classList.remove("chth")}if(v.type==="assistant"&&CH.me)CH.me.assistant.conversations=Math.max(0,CH.me.assistant.conversations-1)});
   if($("improf"))shut();after&&after();draw(true);toast(t(dm&&L.length===1?"chat.cleared":"common.deleted"))},function(e){toast(errText(e))})})}
function immute(k,v0){var v=imc(k);if(!v||!v.id)return;var nv=v0==null?!v.muted:v0;v.muted=nv;imPaintRows();
 var p=v.type==="notify"?(S.set.chatnmute=nv,API.live?API.settings.put({"chat.notify_mute":nv}):(DCS.set["chat.notify_mute"]=nv,Promise.resolve())):API.chat.mute(v.id,nv);
 p.then(function(){toast(nv?t("chat.toast.muted"):t("chat.toast.unmuted"))},function(e){v.muted=!nv;imPaintRows();toast(errText(e))})}
function imimgs(mid){var k=CH.cur,M=imM(k).items.filter(function(m){return m.kind==="image"&&m.file&&!m._l}),i=-1;M.forEach(function(m,j){if(m.id===mid)i=j});
 var IM=M.map(function(m){var f=m.file;return{url:f.url,filename:f.filename,size:f.size,type:f.mime,width:f.width,height:f.height,cls:f.url?null:f.cls}});
 if(i<0)return;PV.src={items:IM,ar:function(n){return IM[n].width&&IM[n].height?IM[n].width/IM[n].height:4/3}};OV.after=null;viewer(i,IM.map(function(_,j){return j}))}
function imselbar(){var n=Object.keys(S.sel).length;[].forEach.call($("selbar").querySelectorAll("button"),function(b){b.disabled=!n});imHead()}
/* 通知卡片的按钮：站内路径用前端路由（换地址后按地址打开），https 新窗口打开 */
function imcard(mid){var m=imfm(CH.cur,mid);if(!m||!m.card||!m.card.action)return;var u=m.card.action.url||"";
 if(/^https:\/\//i.test(u)){window.open(u,"_blank","noopener");return}if(!/^\/(?!\/)/.test(u))return;
 if(!API.live){toast(t("chat.openCard",{x:m.card.title}));return}try{history.pushState(null,"",u)}catch(_){}rapply(rread());draw();rsync()}
/* ---- 点击 ---- */
function imclick(e,b){var tg=e.target,d=b?b.dataset:{};
 if(CH.eat&&Date.now()-CH.eat<700&&tg.closest("#chat")){CH.eat=0;return 1}CH.eat=0;
 if(b&&d.act&&b.closest("#selbar")){var ids=Object.keys(S.sel).filter(function(k){var v=imc(k);return v&&v.id});if(!ids.length)return 1;var rid=ids.map(function(k){return imc(k).id});
  if(d.act==="read"){API.chat.batch(rid,"read").then(function(){ids.forEach(function(k){var v=imc(k);if(v){v.unread=false;v.markedUnread=false;v.unreadCount=0;v.readSeq=v.lastSeq}});selmode(false);imunread();toast(t("chat.toast.read"))},function(e2){toast(errText(e2))})}
  else if(d.act==="mute"){var all=ids.every(function(k){return imc(k).muted});API.chat.batch(rid,all?"unmute":"mute").then(function(){ids.forEach(function(k){imc(k).muted=!all});selmode(false);toast(all?t("chat.toast.unmuted"):t("chat.toast.muted"))},function(e2){toast(errText(e2))})}
  else imdel(ids,function(){R.classList.remove("sel");S.sel={}});return 1}
 if(b&&d.imsw){var rw=b.closest(".imr"),k0=rw.dataset.cv;CH.sw=null;rw.classList.remove("op");rw.querySelector(".imrc").style.transform="";if(d.imsw==="mu")immute(k0);else imdel([k0]);return 1}
 if(b&&d.imflt!=null){var nf=+d.imflt;chmenu();if(nf!==CH.flt){CH.flt=nf;imreload();imPaintRows()}imHead();return 1}
 if(b&&d.impush){pushAsk(function(){imPaintRows();if($("sx"))sxdraw(0)});return 1}      /* 直接在这一下点击里申请权限 */
 if(b&&d.impushx){try{localStorage.setItem("dq-push-banner","0")}catch(_){}imPaintRows();return 1}
 if(b&&d.imretry){immore(d.imretry);CH.sec[d.imretry].err=null;imload(d.imretry,false);return 1}
 if(b&&d.imadd){chmenu();var fi=$("imfile");if(fi){fi.accept=d.imadd==="image"?"image/*,video/*":"";fi.dataset.kind=d.imadd;fi.multiple=true;fi.click()}return 1}
 if(b&&d.imm){var mid=$("chm").dataset.mid,k=CH.cur,m=imfm(k,mid),v=imc(k);chmenu();if(!m||!v)return 1;if(b.getAttribute("aria-disabled")==="true"){toast(t("chat.sttOff"));return 1}
  if(d.imm==="rp"){CH.rp=m.id;CH.ed=null;imPaintIn();var ta=$("imta");ta&&ta.focus({preventScroll:true})}
  else if(d.imm==="cp"){var tx=m.kind==="voice"?(imtrText(m)||""):m.kind==="card"?m.card.title+"\n"+m.card.body:m.kind==="file"?m.file.filename:m.text||"";try{navigator.clipboard.writeText(tx).catch(function(){})}catch(_){}toast(t("common.copied"))}
  else if(d.imm==="tx")imtx(m.id);
  else if(d.imm==="ed"){CH.ed=m.id;CH.rp=null;imPaintIn();var ta2=$("imta");if(ta2){ta2.focus({preventScroll:true});ta2.setSelectionRange(ta2.value.length,ta2.value.length)}}
  else if(d.imm==="rc")API.chat.del(v.id,m.id,true).then(function(){m.recalled=true;m.text=null;m.file=null;impatch(k,m);imPaintRowsSoon()},function(e2){toast(errText(e2))});
  else if(d.imm==="retry")imretry(m.clientId);else if(d.imm==="drop")imdrop(m.clientId);
  else ask(t("chat.delMsg"),t("chat.delMsgNote"),t("common.delete"),function(){API.chat.del(v.id,m.id,false).then(function(){imhide(k,m.id);toast(t("common.deleted"))},function(e2){toast(errText(e2))})});return 1}
 if(b&&d.impk){var P=IP.pick;if(P){if(P.sel[d.impk])delete P.sel[d.impk];else P.sel[d.impk]=1;imPickDraw()}return 1}
 if(b&&d.impickok){imPickOk();return 1}
 if(b&&d.impickx){IP.pick=null;improfDraw();return 1}
 if(b&&d.improfok){imtitleSave();shut();return 1}
 if(b&&d.immed){medClick(d.immed);return 1}
 if(b&&d.immu){var vk=imc(IP.k);if(vk){immute(IP.k);b.setAttribute("aria-checked",String(vk.muted))}return 1}
 if(b&&d.improf){var a=d.improf;if(a==="addp")impicker("dm");else if(a==="addm")impicker("group");else if(a==="del")imdel([IP.k]);
  else if(a==="grp"){shut();imensure(d.id).then(function(){imopen(d.id)},function(e2){toast(errText(e2))})}
  else if(a==="leave"){var vl=imc(IP.k);ask2(t("chat.prof.leaveQ"),t("chat.prof.leaveNote"),t("chat.prof.leave"),function(){API.chat.leave(vl.id).then(function(){shut();imunkey(IP.k);delete CH.cv[IP.k];if(CH.cur===IP.k)CH.cur=null;R.classList.remove("chth");draw(true);toast(t("chat.prof.left"))},function(e2){toast(errText(e2))})})}
  else if(a==="kick"){var vk2=imc(IP.k),uid=d.id;API.chat.removeMember(vk2.id,uid).then(function(){return API.chat.get(vk2.id)}).then(function(r){IP.full=r.conversation;imput(r.conversation,true);improfDraw();toast(t("chat.prof.removed"))},function(e2){toast(errText(e2))})}
  return 1}
 if(b&&d.imbutton){imButtonClick(d.immsg,d.impanel,d.imbutton);return 1}
 if(b&&d.imtreat){imTreatClick(d.imtreat);return 1}
 if(b&&d.imretry2){imretry(d.imretry2);return 1}
 if(b&&d.imgoto!=null){if(d.imgone)toast(t(d.imgoto?"chat.quoteGone":"chat.quoteDeleted"));else if(d.imgoto||d.imseq)imgoto(d.imgoto,+d.imseq||0);return 1}
 var im=tg.closest("[data-imimg]");if(im){if(tg.closest("#ov"))shut();imimgs(im.dataset.imimg);return 1}
 if(!tg.closest("#chat"))return 0;
 if(CH.fnd&&!CH.q&&!tg.closest("#imfind")&&!(b&&b.id==="imfbtn"))imsearch(false);      /* 和照片页一样：搜索框里没字时点别处，收回成圆钮 */
 var row=tg.closest("#imls .imr");
 if(row&&!b){var id=row.dataset.cv;if(R.classList.contains("sel")){var vs=imc(id);if(!vs||!vs.id)return 1;if(S.sel[id])delete S.sel[id];else S.sel[id]=1;row.classList.toggle("pk",!!S.sel[id]);imselbar();return 1}
  var loc=row.dataset.imloc?+row.dataset.imloc:null;imensure(id).then(function(){imopen(id,loc)},function(e2){toast(errText(e2))});return 1}
 if(tg.id==="imsh"){imdrawer(false);return 1}
 if(!b)return 1;var id2=b.id;
 if(id2==="imrf"){if(!$("chm").hidden&&$("chm").dataset.k==="flt")chmenu();else imfltmenu(b);return 1}
 if(id2==="imttl"){if(!$("chm").hidden&&$("chm").dataset.k==="flt")chmenu();else imfltmenu(b);return 1}
 if(id2==="imadd"){var fi=$("imfile");if(fi){fi.accept="";fi.multiple=true;fi.dataset.kind="auto";fi.click()}return 1}
 if(id2==="ime"){selmode(!R.classList.contains("sel"));return 1}
 if(id2==="imfbtn"){imsearch(!CH.fnd);return 1}
 if(id2==="imqx"){imsearch(false);return 1}
 if(id2==="imn"){imnewAgent();return 1}
 if(id2==="imbk"){imback();return 1}
 if(id2==="imdr"){imdrawer(true);return 1}
 if(id2==="imhd"){improfile();return 1}
 if(id2==="imdn"){if(imM(CH.cur).after)imopenLoad(CH.cur);else imBottom(true);return 1}
 if(id2==="imgo"){if($("imta")&&($("imta").value.trim()||CH.ed))imsendText();else vlTap("chat");return 1}
 if(id2==="imrx"){vlDrop(b);return 1}
 if(id2==="imrs"){if(!vlEat())imrecSend();return 1}
 if(id2==="imrapp"){if(CH.pl&&CH.pl.mid==="recp")imstop();imrecStart("app");return 1}
 if(id2==="imstop"){if(CH.rec&&CH.rec.ph==="app")imrecPause();return 1}
 if(d.imrpx){CH.rp=null;imPaintRp();return 1}
 if(d.imedx){CH.ed=null;imPaintIn();return 1}
 if(d.impl){implay(d.impl);return 1}
 if(d.imtg){imtx(d.imtg);return 1}
 if(d.imact){imcard(d.imact);return 1}
 return 0}
function imhide(k,mid){var B=imM(k),m=imfm(k,mid);if(!m)return;B.items.splice(B.items.indexOf(m),1);if(CH.pl&&CH.pl.mid===mid)imstop();if(CH.cur===k)imPaintMsgs();var v=imc(k);if(v&&v.lastMessage&&v.lastMessage.id===mid){var L=B.items.filter(function(x){return!x._l});v.lastMessage=L.length?imsum(L[L.length-1]):null;imPaintRowsSoon()}}
/* ---- 手势：按住录音、长按气泡、拖动波形、列表行左滑、拖分隔条 ---- */
(function(){var sw=null,wv=null,sp=null;
 document.addEventListener("pointerdown",function(e){if(S.g!==3)return;var t0=e.target;
  if(t0.closest("#imsp")){e.preventDefault();sp=true;try{t0.closest("#imsp").setPointerCapture(e.pointerId)}catch(_){}R.classList.add("imdrag");return}
  var go=t0.closest("#imgo");if(go&&!go.classList.contains("go")){imrecDown(e);return}
  var w=t0.closest(".imw[data-imw]");if(w){e.preventDefault();wv={el:w,id:w.dataset.imw};var mv=function(ev){var r=wv.el.getBoundingClientRect();imseek(wv.id,(ev.clientX-r.left)/r.width)};mv(e);wv.mv=mv;try{w.setPointerCapture(e.pointerId)}catch(_){}return}
  var o=document.querySelector(".imr.op");if(o&&!t0.closest(".imr.op .imra")){o.classList.remove("op");o.querySelector(".imrc").style.transform="";CH.sw=null;CH.eat=Date.now();return}
  var bb=t0.closest("#imms .imb,#imms .imim,#imms .imcd");
  if(bb&&e.button===0&&!t0.closest("a,button")){var mid=bb.closest("[data-mid]").dataset.mid;CH.lp={x:e.clientX,y:e.clientY,t:setTimeout(function(){CH.lp=null;CH.eat=Date.now();immsgmenu(mid,bb)},480)}}
  var r=t0.closest("#imls .imr");if(r&&r.querySelector(".imra")&&!R.classList.contains("sel")&&e.button===0&&(e.pointerType!=="mouse"||CH.mode==="n"))sw={r:r,x:e.clientX,y:e.clientY,m:null,dx:0}},true);
 document.addEventListener("pointermove",function(e){
  if(sp){imsplitDrag(e);return}
  if(wv){wv.mv(e);return}
  if(CH.lp&&Math.abs(e.clientX-CH.lp.x)+Math.abs(e.clientY-CH.lp.y)>10){clearTimeout(CH.lp.t);CH.lp=null}
  if(!sw)return;var dx=e.clientX-sw.x,dy=e.clientY-sw.y;
  if(!sw.m){if(Math.abs(dx)<10&&Math.abs(dy)<10)return;sw.m=Math.abs(dx)>Math.abs(dy)*1.3&&dx<0?"h":"v";if(sw.m==="h")sw.r.classList.add("drag")}
  if(sw.m!=="h")return;sw.dx=dx;sw.r.querySelector(".imrc").style.transform="translateX("+Math.max(-180,Math.min(0,dx))+"px)"},true);
 function end(e){if(sp){sp=null;R.classList.remove("imdrag");imfill()}vlEnd(e);wv=null;if(CH.lp){clearTimeout(CH.lp.t);CH.lp=null}if(!sw)return;var k=sw;sw=null;if(k.m!=="h")return;k.r.classList.remove("drag");CH.eat=Date.now();
  var n=k.r.querySelectorAll(".imra button").length,op=k.dx<-60;k.r.classList.toggle("op",op);k.r.querySelector(".imrc").style.transform=op?"translateX(-"+(74*n)+"px)":"";CH.sw=op?k.r.dataset.cv:null}
 addEventListener("pointerup",end,true);addEventListener("pointercancel",end,true);
 document.addEventListener("contextmenu",function(e){if(S.g!==3)return;var t0=e.target;if(t0.closest("#imgo,.imw")){e.preventDefault();return}
  var bb=t0.closest("#imms .imb,#imms .imim,#imms .imcd");if(!bb||t0.closest("a"))return;e.preventDefault();if(CH.lp){clearTimeout(CH.lp.t);CH.lp=null}var mid=bb.closest("[data-mid]").dataset.mid;
  if($("chm").hidden||$("chm").dataset.mid!==mid)immsgmenu(mid,bb)});
 document.addEventListener("input",function(e){var t0=e.target;
  if(t0.id==="imta"){if(!CH.ed)CH.draft[CH.cur]=t0.value;imgrow();imbtn();imtyping();immdhUpd(t0.value)}
  else if(t0.id==="imqi")imfind(t0.value);
  else if(t0.id==="imtitle")IP.title=t0.value});
 document.addEventListener("change",function(e){var t0=e.target;if(t0.id==="imfile"){impick(t0.files,t0.dataset.kind);t0.value=""}
  else if(t0.id==="imtitle")imtitleSave()});
 document.addEventListener("keydown",function(e){if(S.g!==3)return;
  if(e.target.id==="imta"&&e.key==="Enter"&&!e.isComposing&&e.keyCode!==229){var snd=S.set.chatenter?(e.metaKey||e.ctrlKey):!e.shiftKey;if(snd){e.preventDefault();imsendText()}return}
  if(e.target.id==="imtitle"&&e.key==="Enter"){e.preventDefault();e.target.blur();return}
  if(e.target.id==="imsp"&&(e.key==="ArrowUp"||e.key==="ArrowDown")){e.preventDefault();var f=Math.max(.12,Math.min(.8,imfrac()+(e.key==="ArrowUp"?-.05:.05)));try{localStorage.setItem("nweb-chat-split",f.toFixed(3))}catch(_){}imsplit();return}
  if(e.target.closest&&e.target.closest("#imls .imr")&&e.key==="Enter"){e.target.click();return}
  if(e.key==="Escape"){if(CH.rec){imrecDrop();return}if(CH.ed){CH.ed=null;imPaintIn();return}if(CH.fnd){imsearch(false);return}if(R.classList.contains("chdr"))imdrawer(false)}});
 document.addEventListener("scroll",function(e){var id=e.target.id;if(id==="view"&&S.g===3&&e.target.scrollTop){e.target.scrollTop=0;return}   /* 聊天整页不滚（scrollIntoView、浏览器自动滚到焦点时会把外层也滚走） */
  if(id==="imms"){var d=$("imdn"),s=e.target;imDnSync();if(d)d.hidden=imAtB()&&!imM(CH.cur).after;if(s.scrollTop<80)imolder();if(imAtB()){if(imM(CH.cur).after)imnewer(true);imseen()}}
  if(id==="imAs"||id==="imPs"){var s2=e.target,y=s2.scrollTop,dd=y-(s2._ly||0);   /* 列表也照照片页的「矮屏让位」 */
   if(!R.classList.contains("short")||R.classList.contains("rail")||R.classList.contains("topbar")){s2._ly=y;R.classList.remove("away");return}
   if(dd<0||y<=24){s2._ly=y;R.classList.remove("away")}else if(dd>=8){s2._ly=y;R.classList.add("away")}}},true);
 /* T-112 D：窗口、可视区事件在聊天挂载时登记，退出聊天时清掉；一帧里来多次只处理最后一次 */
 var imRz=function(){if(S.g!==3||!$("chat"))return;var atb=imAtB();if(immode()!==CH.mode)imDraw();else{imlayout();imfit();imsplit()}if(atb)imBottom()},
  /* 键盘：输入条跟着可视区域上移，消息区保持贴底 */
  imKb=function(){var vv=window.visualViewport;if(!vv)return;var h=Math.max(0,Math.round(innerHeight-vv.height-vv.offsetTop)),was=imAtB();R.style.setProperty("--kb",h+"px");R.classList.toggle("imkb",h>60);if(was)imBottom()};
 imMount=function(){if(CH.mnt)return;CH.mnt=1;dqsOn("chat",window,"resize",function(){dqFrame("im.rz",imRz)});
  if(window.visualViewport){var f=function(){dqFrame("im.kb",imKb)};dqsOn("chat",visualViewport,"resize",f);dqsOn("chat",visualViewport,"scroll",f)}
  dqsIv("chat",function(){if(document.visibilityState==="visible"&&meU()&&API.caps.chat)imcaps()},120000);   /* 助手桥开了 / 适配器上线：不用重新登录，按钮和提示自己出来 */
  if(Date.now()-(CH.capsAt||0)>120000)imcaps()};
 imUnmount=function(){if(!CH.mnt)return;CH.mnt=0;dqsLeave("chat");dqFrameStop("im.rz");dqFrameStop("im.kb")};
 immic();
 var s0=side;side=function(v){s0(v);if(S.g===3){imlayout();setTimeout(function(){imlayout();imfit()},360)}}})();
/* 正在输入：输入框有输入时每 3 秒最多报一次 */
function imtyping(){var v=imc(CH.cur);if(!v||!v.id||CH.ed)return;var n=Date.now();if(imtyping.k===CH.cur&&n-imtyping.at<3000)return;imtyping.k=CH.cur;imtyping.at=n;API.chat.typing(v.id).then(null,noop)}
imtyping.at=0;
/* ---- 实时：一条 EventSource('/api/chat/events')（登录后且聊天可用时；退出、会话失效时关）。05-聊天.md §6 ----
   ready 记 connectionId；可续传事件带 id，断线后自己重连时用 ?lastEventId= 续上（浏览器自动重连时自带 Last-Event-ID）；resync 重拉列表与当前会话；
   replaced / unauthorized 不自动重连（后者去确认会话）；其他断线按 1、2、4…30 秒退避。页面隐藏超过 30 秒再回来：重连并用 after=<本地最后 seq> 补齐当前会话。 */
var chsse={
 open:function(){if(!API.live||!meU()||!API.caps.chat||CH.es||chsse.final)return;var u="/api/chat/events"+(CH.lastId?"?lastEventId="+encodeURIComponent(CH.lastId):"");var es;
  try{es=new EventSource(u,{withCredentials:true})}catch(_){chsse.later();return}CH.es=es;chsse.st="connecting";
  CH.sseAt=Date.now();var on=function(ev){es.addEventListener(ev,function(e){if(CH.es!==es)return;CH.sseAt=Date.now();if(ev==="ping")return;if(e.lastEventId)CH.lastId=e.lastEventId;var d=null;try{d=e.data?JSON.parse(e.data):{}}catch(_){d={}}chev(ev,d)})};
  ["ready","message.new","message.update","message.hide","read","voice.heard","conversation.update","conversation.remove","unread","typing","assistant.delta","assistant.status","conversation.suggest","people.update","share.start","share.update","share.end","resync","replaced","unauthorized","ping","config.changed","video.job","video.capture","photos.changed","mediation.update"].forEach(on);
  es.onerror=function(){if(CH.es!==es)return;chsse.st="down";if(es.readyState===2){CH.es=null;CH.conn=null;chsse.later()}}},
 close:function(){if(CH.es){try{CH.es.close()}catch(_){}}CH.es=null;CH.conn=null;chsse.st="off";clearTimeout(chsse.t)},
 later:function(){clearTimeout(chsse.t);var n=Math.min(30000,1000*Math.pow(2,CH.bo++));chsse.t=setTimeout(function(){   /* 重连前先悄悄确认会话还在：失效了就停（等下一次操作照常回登录页），不反复连 */
   areq("GET","/api/auth/me",undefined,{quiet:true}).then(function(){chsse.open()},function(e){if(e.code==="unauthenticated"||e.status===401){chsse.final=true;chsse.close()}else chsse.later()})},n)},
 restart:function(){chsse.close();chsse.final=false;CH.bo=0;chsse.open()},
 start:function(){chsse.final=false;CH.bo=0;CH.lastId="";chsse.open()}};
/* 事件分发（真实＝SSE，演示＝DC 直接调） */
function chev(ev,d){var v,k,m;
 if(ev==="ready"){var was=chsse.wasUp;CH.conn=d.connectionId||null;chsse.st="open";chsse.wasUp=true;CH.bo=0;impres();imkick();imcaps();if(was){imcatchup();if(CH.cur)medLoad(CH.cur,true)}llReady();return}
 if(ev==="video.job"||ev==="video.capture"){vxEv(ev,d);return}
 if(ev==="photos.changed"){if(window.itLive)itLive(d);return}   /* 线 2：别处上传 / 删除后时间线自己更新 */
 if(ev==="config.changed"){vxCfgEv(d);cfgChanged(d);return}
 if(ev==="resync"){cfgChanged(null,true);imreload();imunread();if(CH.cur){imnewer(true);medLoad(CH.cur,true)}return}
 if(ev==="replaced"){chsse.final=true;chsse.close();return}
 if(ev==="unauthorized"){chsse.final=true;chsse.close();return}   /* 会话失效 / 被停用：不重连；下一次操作照常经 401 回登录页 */
 if(ev==="unread"){CH.un=d;imDot();return}
 if(ev==="mediation.update"){medSetBatch(String(d.conversationId),d.mediation);return}
 if(ev==="message.new"||ev==="message.update"){m=d.message;if(!m)return;k=String(d.conversationId);v=imc(k);
  if(!v){imensure(k).then(function(){imtop(k);imPaintRowsSoon()},noop);imnotify(k,m,ev);return}
  var B=CH.ms[k],r=B&&B.ok?immerge(k,m):null,nm=B?imfm(k,m.id):null;
  if(ev==="message.new"&&m.seq>(v.lastSeq||0)){v.lastSeq=m.seq;v.lastMessage=imsum(m);v.hasMessages=true;
   var open=k===CH.cur&&$("immi")&&document.visibilityState==="visible"&&(CH.mode!=="n"||R.classList.contains("chth"));
   if(!m.mine&&!medMine(m)&&m.kind!=="system"&&!(open&&imAtB())){v.unread=true;v.unreadCount=Math.min(99,(v.unreadCount||0)+1)}
   if(m.sender.type==="assistant"){delete CH.dl[k];delete CH.ty[k]}else if(m.sender.type==="user"&&CH.ty[k]&&String(CH.ty[k].id)===String(m.sender.id))delete CH.ty[k];
   imtop(k)}
  else if(v.lastMessage&&v.lastMessage.id===m.id)v.lastMessage=imsum(m);
  if(k===CH.cur&&B&&B.ok){if(r==="new"||ev==="message.new"&&r!=="upd")imPaintMsgs(m.mine);else if(nm)impatch(k,nm);else imPaintMsgs()}
 
  medSys(k,m);imPaintRowsSoon();if(ev==="message.new")imnotify(k,m,ev);return}
 if(ev==="share.start"||ev==="share.update"||ev==="share.end"){llEv(ev,d);return}
 if(ev==="message.hide"){imhide(String(d.conversationId),d.messageId);return}
 if(ev==="read"){k=String(d.conversationId);v=imc(k);if(!v)return;if(d.userId!=null&&imMine(d.userId)){v.readSeq=Math.max(v.readSeq||0,d.seq);if(d.seq>=(v.lastSeq||0)){v.unread=false;v.unreadCount=0;v.markedUnread=false}imPaintRowsSoon();return}
  v.peerReadSeq=Math.max(v.peerReadSeq||0,d.seq);var ch=false;(CH.ms[k]&&CH.ms[k].items||[]).forEach(function(x){if(x.mine&&!x._l&&x.seq<=d.seq&&x.status==="delivered"&&v.type!=="group"){x.status="read";ch=true}});if(ch&&k===CH.cur)imPaintMsgs();return}
 if(ev==="voice.heard"){k=String(d.conversationId);m=imfm(k,d.messageId);if(!m||!m.voice)return;if(imMine(d.userId))m.voice.heard=true;else if(m.mine)m.voice.playedByPeer=true;if(k===CH.cur)impatch(k,m);return}
 if(ev==="conversation.update"){v=d.conversation;if(!v)return;k=ck(v);
  var vk=v.peerUserId!=null?"~u"+v.peerUserId:null;if(vk&&vk!==k&&CH.cv[vk])imrekey(vk,k);
  var old=CH.cv[k];imput(v,true);sesHead(k);if(!old){var L=CH.sec[imsec(v)].keys;if(L.indexOf(k)<0){if(v.hasMessages||v.type==="assistant"||v.type==="group")imtop(k);else L.push(k)}}
  else if(old.activityAt!==v.activityAt&&v.hasMessages)imtop(k);
  if(k===CH.cur){var hd=document.querySelector("#imhd b");if(hd)hd.textContent=imname(v);if(!old||old.can.send!==v.can.send)imPaintIn()}
  if($("improf")&&IP.k===k)improfDraw();imPaintRowsSoon();return}
 if(ev==="conversation.remove"){k=String(d.conversationId);v=imc(k);if(!v)return;if(v.type==="dm"){v.hasMessages=false;v.lastMessage=null;imPaintRowsSoon();return}
  imunkey(k);delete CH.cv[k];delete CH.ms[k];if(CH.cur===k){CH.cur=null;R.classList.remove("chth");if($("chat"))imDraw()}else imPaintRowsSoon();return}
 if(ev==="typing"){k=String(d.conversationId);var sd=d.sender||{};if(sd.type==="user"&&imMine(sd.id))return;
  if(d.state==="idle"){delete CH.ty[k]}else CH.ty[k]={id:sd.id,name:sd.type==="assistant"?imBotName():sd.displayName||t("chat.someone"),state:d.state||"typing",until:Date.now()+(d.ttlMs||6000)};
  if(k===CH.cur)imPaintMsgs();clearTimeout(CH.tyT);CH.tyT=setTimeout(function(){var n=Date.now(),ch=false;for(var x in CH.ty)if(CH.ty[x].until<=n){delete CH.ty[x];ch=true}if(ch&&CH.cur)imPaintMsgs()},(d.ttlMs||6000)+50);return}
 if(ev==="conversation.suggest"){k=String(d.conversationId);if(IP.k===k){IP.gen={};if($("improf"))improfDraw();if(d.status==="timeout")toast(t("chat.sessionMeta.timeout"))}sesHead(k);return}
 if(ev==="assistant.delta"){k=String(d.conversationId);CH.dl[k]={rid:d.requestId,text:d.text||""};delete CH.ty[k];if(k===CH.cur){var el=document.querySelector('#immi [data-mid="~delta"] .imb');if(el){var atb=imAtB();el.innerHTML=md(d.text||"");if(atb)imBottom()}else imPaintMsgs()}return}
 if(ev==="assistant.status"){k=String(d.conversationId);if(CH.me&&d.online!=null&&CH.me.assistant.online!==!!d.online){CH.me.assistant.online=!!d.online;if(k===CH.cur)imPaintBar()}
  if(d.stage==="queued"&&d.online!==false){if(!CH.ty[k])CH.ty[k]={id:null,name:imBotName(),state:"typing",until:Date.now()+60000};if(k===CH.cur)imPaintMsgs()}
  if(d.stage==="done"){delete CH.ty[k];delete CH.dl[k];if(k===CH.cur)imPaintMsgs()}return}
 if(ev==="people.update"){var u=d.user;if(!u)return;var key="~u"+u.id,found=false;
  Object.keys(CH.cv).forEach(function(x){var c=CH.cv[x];if(c.type==="dm"&&c.peer&&String(c.peer.id)===String(u.id)){found=true;c.peer=u;c.peerUserId=u.id;c.can.send=c.available=!u.disabled;
    if(u.disabled&&c.virtual){imunkey(x);delete CH.cv[x];if(CH.cur===x){CH.cur=null;if($("chat"))imDraw()}}else if(x===CH.cur)imPaintIn()}});
  if(!found&&!u.disabled&&d.action!=="disabled"){CH.cv[key]={id:null,type:"dm",title:null,peer:u,peerUserId:u.id,virtual:true,hasMessages:false,members:[u],memberCount:2,lastMessage:null,unread:false,unreadCount:0,more:false,muted:false,lastSeq:0,readSeq:0,peerReadSeq:0,can:{send:true}};if(CH.sec.people.keys.indexOf(key)<0)CH.sec.people.keys.push(key)}
  imPaintRowsSoon();return}}
/* 虚拟单聊变成真实会话：把本地的消息、发送中的、当前会话、地址都换到新 id */
function imrekey(a,b){if(CH.ms[a]){var B=CH.ms[a];if(CH.ms[b]){B.items.forEach(function(m){immerge(b,m)})}else CH.ms[b]=B;delete CH.ms[a]}
 CH.out.forEach(function(m){if(m._k===a)m._k=b});(CH.ms[b]&&CH.ms[b].items||[]).forEach(function(m){if(m._k===a)m._k=b});
 ["agents","people"].forEach(function(s){var L=CH.sec[s].keys,i=L.indexOf(a);if(i>=0)L[i]=b});delete CH.cv[a];if(CH.draft[a]){CH.draft[b]=CH.draft[a];delete CH.draft[a]}
 if(CH.cur===a){CH.cur=b;var ms=imms();if(ms)ms.dataset.cv=b;rsync();impres()}if(CH.rec&&CH.rec.k===a)CH.rec.k=b;if(IP.k===a)IP.k=b}
/* 断线回来：当前会话用 after=<本地最后 seq> 补齐，列表重拉第一页 */
function imcatchup(){imunread();if(CH.cur&&imM(CH.cur).ok)imnewer(true);imreload()}
/* presence：打开 / 切换会话、页面可见性变化时上报（后端据此「正开着这个会话就不推送」） */
/* active（在用）＝页面可见，且最近 120 秒内有操作（iOS App 外壳：页面可见就算在用，原生前台弹横幅，服务器必须不推）。操作监听只记时间戳；只在状态变化时上报，在用期间每 3 分钟补报一次保活；计时器 30 秒一跳，页面隐藏时停 */
var IMA={t:Date.now(),on:false,rep:0,tm:0};
function imAct(){return document.visibilityState==="visible"&&(Date.now()-IMA.t<120000||!!(window.NWEB_NATIVE&&NWEB_NATIVE.platform==="ios"))}
function imTouch(){IMA.t=Date.now();if(!IMA.on)impres()}
["pointermove","keydown","pointerdown","wheel","touchstart"].forEach(function(e){addEventListener(e,imTouch,{passive:true,capture:true})});
function imTick(){impres(IMA.on&&Date.now()-IMA.rep>180000)}
function impres(force){if(!API.live||!CH.conn)return;var v=S.g===3&&$("immi")&&(CH.mode!=="n"||R.classList.contains("chth"))?imc(CH.cur):null,id=v&&v.id||null,vis=document.visibilityState==="visible",act=imAct();
 if(vis&&!IMA.tm)IMA.tm=setInterval(imTick,30000);else if(!vis&&IMA.tm){clearInterval(IMA.tm);IMA.tm=0}
 IMA.on=act;var key=id+"|"+vis+"|"+act;if(force!==true&&impres.last===key+CH.conn)return;impres.last=key+CH.conn;IMA.rep=Date.now();API.chat.presence(CH.conn,id,vis,act).then(null,function(e){if(e.code==="connection_not_found"){impres.last="";chsse.restart()}})}
document.addEventListener("visibilitychange",function(){var vis=document.visibilityState==="visible";
 if(!vis){CH.hid=Date.now();impres();return}impres();if(!meU()||!API.caps.chat)return;
 if(API.live&&CH.hid&&Date.now()-CH.hid>30000){chsse.restart();imcaps()}else if(API.live&&!CH.es)chsse.open();CH.hid=0;imseen()});
addEventListener("online",function(){if(API.live&&meU()&&API.caps.chat){if(!CH.es)chsse.restart();imkick()}});
/* ---- 新消息的提醒：不在当前会话且页面可见 → 应用内轻提示；页面在后台而这台设备没有可用的 Web Push → 本地通知（见 lnotify） ---- */
function imnotify(k,m,ev){if(m.mine||medMine(m)||m.kind==="system"||ev!=="message.new"||CH.seen[m.id])return;CH.seen[m.id]=1;var v=imc(k);if(v&&v.muted)return;
 var vis=document.visibilityState==="visible",open=vis&&S.g===3&&k===CH.cur&&$("immi")&&(CH.mode!=="n"||R.classList.contains("chth"));if(open)return;
 var who=m.sender.type==="assistant"?imBotName():m.sender.type==="system"?t("chat.notice.name"):imuname(m.sender),body=m.kind==="card"?m.card.title:imkindw(m.kind,m.kind==="text"?m.text:imtrText(m));
 if(vis){imtoast(k,who,body);return}
 var kind=m.kind==="card"?"push.chat.notify":m.sender.type==="assistant"?"push.chat.assistant":"push.chat.member";
 lnotify({kind:kind,id:"c:"+m.id,tag:"chat:"+(v&&v.id||k),title:v&&v.type==="group"?imname(v):who,body:(v&&v.type==="group"?who+": ":"")+body,url:"/"+slugOf("chat")+"/list/~c/"+encodeURIComponent(v&&v.id||k)})}
function imtoast(k,who,body){var d=document.createElement("button");d.className="glass cap toast imtoast";d.innerHTML="<b>"+imesc(who)+"</b><span>"+imesc(String(body||"").slice(0,80))+"</span>";
 d.onclick=function(){d.remove();if(S.g!==3){S.g=3;draw()}imensure(k).then(function(){imopen(k)},noop)};$("app").appendChild(d);glassUp();setTimeout(function(){d.remove()},3200)}
