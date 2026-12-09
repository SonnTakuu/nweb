/* One roster and transactional picker for compose, preferences and published posts. */
function editorText(key,values){return t('posts.editors.'+key,values)}
function editorReadSettings(s){
  S.set.post_editors=s.post_editors||'me'; S.set.post_editors_source=s.post_editors_source||'default';
  S.set.post_editors_custom=Array.isArray(s.post_editors_custom)?s.post_editors_custom.map(String):[];
}
var editorDemoPrefs=new Map(), editorPref=null;
async function editorLoad(){
  const actor=meU(), demo=!API.live;
  if(!actor)throw aerr(401,'unauthorized');
  const [users,prefs,contacts]=demo?[USERS.filter(u=>String(u.id)!==String(actor.id)&&!u.off&&['member','admin','user'].includes(u.role)),editorDemoPrefs.get(actor.id)||{},[]]:await Promise.all([
    areq('GET','/api/settings/family-sharing').then(r=>r.items),areq('GET','/api/settings').then(r=>r.settings),API.chat.contacts().then(r=>r.items,()=>[])]);
  if(meU()?.id!==actor.id)throw aerr(403,'forbidden');
  editorReadSettings(prefs);
  const directory=new Map(contacts.map(u=>[w1pId(u),u]));
  return users.map(u=>w1pUser(Object.assign({},directory.get(w1pId(u)),u)));
}
function editorChosen(users,ids){const set=new Set((ids||[]).map(String));return users.filter(u=>set.has(u.id)).map(u=>u.id)}
function editorDefault(cp){if(!cp.editorUsers||cp.editorManual)return;
  cp.w1Participants=cp.vis===0?[]:S.set.post_editors==='family'?cp.editorUsers.map(u=>u.id):S.set.post_editors==='custom'?editorChosen(cp.editorUsers,S.set.post_editors_custom):[];
}
function editorRow(el,users,ids,empty,open,save){
  const selected=new Set(ids),members=users.filter(u=>selected.has(u.id)).map(u=>({...u,html:w1pAvatar(u)}));
  DQMemberRow(el,{members,addLabel:editorText('add'),moreLabel:n=>editorText('more',{n}),emptyText:empty,plus:IC.plus,open,
    remove:(id,anchor)=>{const u=members.find(m=>m.id===id);const label=editorText('remove',{name:u.displayName});
      chmenu(mrow('role="menuitem" class="red" data-editor-remove', '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M22 11h-6"/><circle cx="9" cy="7" r="4"/></svg>',imesc(label)),anchor,{k:'editors',gap:4});
      const button=document.querySelector('[data-editor-remove]');if(button)button.onclick=()=>{chmenu();Promise.resolve(save(ids.filter(v=>v!==id))).catch(ptoastErr)};
    }});
  // WKWebView may not dispatch contextmenu on a held button. Cancel the hold on scrolling.
  let timer,origin,held;
  function cancel(){clearTimeout(timer);origin=null}
  el.onpointerdown=e=>{cancel();held=null;const b=e.target.closest('.dq-mrface');if(!b||e.pointerType!=='touch')return;
    origin=[e.clientX,e.clientY];timer=setTimeout(()=>{if(b.isConnected){b.click();held=b}},500)};
  el.onpointermove=e=>{if(origin&&Math.hypot(e.clientX-origin[0],e.clientY-origin[1])>8)cancel()};
  el.onpointerup=el.onpointercancel=cancel;
  el.oncontextmenu=e=>{const b=e.target.closest('.dq-mrface');if(b){e.preventDefault();cancel();if(held!==b)b.click();held=b}};
  el.addEventListener('click',e=>{if(held&&held.contains(e.target)){e.preventDefault();e.stopImmediatePropagation();held=null}},true);
}
function editorPicker(users,ids,pref,save,panel){
  const chosen=new Set(ids),check='<span class="t155k" aria-hidden="true">'+IC.chk+'</span>';
  const row=(attr,avatar,title,sub)=>'<button type="button" class="li" role="checkbox" '+attr+'>'+avatar+'<span class="sxt"><b>'+imesc(title)+'</b>'+(sub?'<small>'+imesc(sub)+'</small>':'')+'</span>'+check+'</button>';
  const h='<section class="glass sheet t155s" role="dialog" aria-modal="true" aria-labelledby="t155pt"><header><button data-t155x>'+t('common.cancel')+'</button><b id="t155pt">'+editorText(pref?'titlePref':'title')+'</b><button data-t155ok>'+t('common.done')+'</button></header><div class="gn">'+editorText(pref?'pnotePref':'pnote')+'</div><div class="grp">'+row('data-t155all','<i class="t155all">'+IC.users+'</i>',editorText('all'),editorText('allSub',{n:users.length}))+'</div><div class="gt">'+editorText('fam')+'</div><div class="grp">'+users.map(u=>row('data-editor-id="'+mdesc(u.id)+'"',w1pAvatar(u),u.displayName,u.username?'@'+u.username:'')).join('')+'</div></section>';
  if(panel)panel.innerHTML=h;else panel=layer('t155p',h);
  const all=panel.querySelector('[data-t155all]'),ok=panel.querySelector('[data-t155ok]');
  function paint(){all.setAttribute('aria-checked',chosen.size===0?'false':chosen.size===users.length?'true':'mixed');panel.querySelectorAll('[data-editor-id]').forEach(b=>b.setAttribute('aria-checked',chosen.has(b.dataset.editorId)))}
  paint();panel.onclick=async e=>{const b=e.target.closest('button');if(!b||ok.disabled)return;
    if(b.hasAttribute('data-t155x'))return panel.remove();
    if(b===ok){ok.disabled=true;try{await save(editorChosen(users,Array.from(chosen)));panel.remove()}catch(err){toast(errText(err));ok.disabled=false}return}
    if(b===all){if(chosen.size===users.length)chosen.clear();else users.forEach(u=>chosen.add(u.id))}
    else if(b.dataset.editorId){const id=b.dataset.editorId;chosen.has(id)?chosen.delete(id):chosen.add(id)}paint();
  };
}
async function editorPost(p){if(!p?.can?.edit)return;
  const panel=layer('t155p','<section class="glass sheet t155s"><header><button data-t155x>'+t('common.cancel')+'</button></header><div class="gn">'+t('common.loading')+'</div></section>');panel.querySelector('button').onclick=()=>panel.remove();
  const url='/api/posts/'+encodeURIComponent(p.id)+'/participants';try{
    const data=API.live?await areq('GET',url):{participants:p.participants||[],candidates:USERS.filter(u=>!u.off&&['member','admin','user'].includes(u.role))};if(!panel.isConnected)return;
    const users=Array.from(new Map([...data.candidates,...data.participants].map(w1pUser).filter(u=>u.id!==String(p.authorId)).map(u=>[u.id,u])).values()).sort((a,b)=>a.id.localeCompare(b.id,undefined,{numeric:true}));
    editorPicker(users,data.participants.map(w1pId),false,async ids=>{
      if(API.live){const r=await areq('PUT',url,{participants:ids.map(Number),baseRev:p.rev});pput(r.post)}
      else{w1DemoPersist(p.id,{},ids);p.participants=w1DemoUsers(ids);pput(p)}
      toast(editorText('saved'));
    },panel);
  }catch(err){if(panel.isConnected){panel.remove();toast(errText(err))}}
}
function editorComposePaint(){const el=$('w1cp'),cp=CP;if(!el||!cp||cp.edit)return;
  if(!cp.editorUsers){el.innerHTML=cp.editorError?'<button class="cap" data-editor-retry>'+t('common.retry')+'</button>':t('common.loading');if(cp.editorError)el.firstChild.onclick=()=>editorComposeLoad(cp);return}
  editorDefault(cp);const ids=cp.w1Participants,note=!ids.length?'':cp.vis===0?'notePrivate':!cp.editorManual?(S.set.post_editors==='family'?'noteFamily':'noteCustom'):'';
  el.innerHTML='<span class="t155l" id="t155l">'+editorText('who')+'</span><div role="group" aria-labelledby="t155l"></div>'+(note?'<div class="t155n">'+editorText(note)+'</div>':'');
  const save=selected=>{if(CP!==cp)return;cp.editorManual=true;cp.w1Participants=selected;editorComposePaint()};
  editorRow(el.children[1],cp.editorUsers,ids,editorText('empty'),()=>editorPicker(cp.editorUsers,ids,false,save),save);
}
async function editorComposeLoad(cp){cp.editorError=null;editorComposePaint();try{const users=await editorLoad();if(cp!==CP)return;cp.editorUsers=users}catch(e){if(cp!==CP)return;cp.editorError=e;cperr(errText(e))}editorComposePaint()}
function editorSettings(P){if(!P.posts||!meU())return;
  const actor=meU().id;if(editorPref?.actor!==actor)editorPref={actor,users:null,busy:false};const state=editorPref;
  const prior=P.posts.load;P.posts.load=async()=>{await Promise.all([prior?.(),editorLoad().then(users=>{if(editorPref===state)state.users=users})]);return true};
  const labels={family:'optFamily',me:'optMe',custom:'optCustom'};
  const rows=['family','me','custom'].map(mode=>({k:'radio',t:editorText(labels[mode]),get:()=>S.set.post_editors===mode,dis:()=>!state.users||state.busy,
    sub:()=>{const n=mode==='family'?state.users?.length:mode==='custom'?editorChosen(state.users||[],S.set.post_editors_custom).length:0;return (n||mode==='family'&&n===0?editorText('people',{n}):'')+(mode==='family'&&S.set.post_editors_source==='legacy'?' · '+editorText('admin'):'')},
    set:async()=>{try{await editorSavePref(state,mode);if(mode==='custom'&&!editorChosen(state.users,S.set.post_editors_custom).length&&document.querySelector('[data-editor-pref]'))editorPrefOpen(state)}catch(e){toast(errText(e))}}}));
  rows.push({k:'editorMembers',t:''});P.posts.g.splice(1,0,{t:editorText('setT'),r:rows,n:editorText('setN')});
}
async function editorSavePref(state,mode,ids){if(state.busy||state!==editorPref||state.actor!==meU()?.id)throw aerr(409,'conflict');state.busy=true;
  try{const body={post_editors:mode};if(ids)body.post_editors_custom=API.live?ids.map(Number):ids;
    const r=await API.settings.put(body);if(state.actor!==meU()?.id)return;
    const s=r?.settings||{post_editors_custom:S.set.post_editors_custom,...body,post_editors_source:'personal'};
    if(!API.live)editorDemoPrefs.set(state.actor,s);editorReadSettings(s);
  }finally{state.busy=false;if($('sx'))sxdraw(0)}
}
function editorPrefOpen(st){editorPicker(st.users,editorChosen(st.users,S.set.post_editors_custom),true,ids=>editorSavePref(st,'custom',ids))}
SXK6.editorMembers=()=>S.set.post_editors==='custom'?'<div class="li t155li"><div data-editor-pref role="group" aria-label="'+editorText('optCustom')+'"></div></div>':'';
function editorMountPref(pane){const el=pane.querySelector('[data-editor-pref]'),st=editorPref;if(el&&st?.users)editorRow(el,st.users,editorChosen(st.users,S.set.post_editors_custom),editorText('none'),()=>editorPrefOpen(st),ids=>editorSavePref(st,'custom',ids))}
