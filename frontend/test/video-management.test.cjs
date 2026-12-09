const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const src=require('./tpl-src.cjs')();
function context(){
 const c={API:{live:true},V:{cur:'own'},LVD:{own:{actions:{manage:true}},other:{actions:{manage:false}}},meU:()=>({id:1}),t:k=>k,IC:{pen:'pen',trash:'trash',pip:'pip'},mrow:(attrs,icon,label)=>attrs+' '+label,glassUp:()=>{},matchMedia:()=>({matches:false,addEventListener(){}}),m:{hidden:true,dataset:{}}};   /* T-411 合车：视频详情页的竖屏判断改读媒体查询（VPORT／VTALL），测试环境补一个 matchMedia */
 c.$=()=>c.m;vm.createContext(c);
 vm.runInContext(src.match(/function vuCanManage\(id\)\{[^\n]+/)[0]+'\n'+src.slice(src.indexOf('function vmenu(kind)'),src.indexOf('/* 全屏（视频模块')),c);return c;
}
test('More menu exposes edit/delete only when item action permits management',()=>{
 const c=context();c.vmenu('more');assert.match(c.m.innerHTML,/data-vmanage="edit"/);assert.match(c.m.innerHTML,/data-vmanage="delete"/);
 c.V.cur='other';c.m.hidden=true;c.vmenu('more');assert.doesNotMatch(c.m.innerHTML,/data-vmanage/);
 c.V.cur='own';c.meU=()=>null;c.m.hidden=true;c.vmenu('more');assert.doesNotMatch(c.m.innerHTML,/data-vmanage/);
});
test('Management panel reuses upload fields and guards save/delete',()=>{
 assert.match(src,/if\(U.managed\)\{vuManageDraw\(\);return\}/);
 assert.match(src,/function vuManageOpen\(id\)\{if\(!vuCanManage\(id\)\)return/);
 assert.match(src,/function vuManageDelete\(id\)\{if\(!vuCanManage\(id\)\)return/);
 assert.match(src,/vuIn\("title",t\("vx.f.title"\)/);
 assert.match(src,/if\(!isAdmin\(\)\|\|!P.media\)return/);
});

test('Unconfirmed save keeps edits and enables retry; confirmed retry closes and refreshes',async()=>{
 const c=context(), cover={name:'cover.png'}, title='Edited title';
 const draft={managed:'own',F:{title},coverFile:cover,msg:'',busy:false};
 let readTitle='Old title',panel='',writes=0;
 const dict=require('../dict/en.json'),noop=()=>{};
 Object.assign(c,{VX:{up:draft},LMI:{},vuRead:noop,vuIn:()=>draft.F.title,
  vxSheet:(_id,_title,_attrs,html)=>{panel=html},imesc:s=>s,
  tget:(_lang,k)=>dict[k],t:k=>dict[k],errText:e=>e.message,
  VXA:{managedSave:async()=>{writes++},managedCover:async(_id,file)=>assert.equal(file,cover),managedMeta:async()=>({title:readTitle})},
  vuClose:()=>{c.VX.up=null},lmreset:noop,lmput:noop,lwdraw:noop,draw:noop,noop});
 c.API.videos={item:async()=>({title:readTitle})};
 vm.runInContext(['aerr','vxErr'].map(name=>src.match(new RegExp('function '+name+'\\([^\\n]+'))[0]).join('\n')+'\n'+src.slice(src.indexOf('function vuManageDraw()'),src.indexOf('function vuManageDelete(')),c);
 c.vuManageSave();assert.match(panel,/data-vmanage="save" disabled/);
 await new Promise(setImmediate);
 assert.equal(c.VX.up,draft);assert.equal(draft.F.title,title);assert.equal(draft.coverFile,cover);
 assert.ok(dict['err.c.readback_mismatch']);assert.equal(draft.msg,dict['err.c.readback_mismatch']);
 assert.ok(panel.includes(draft.msg));assert.doesNotMatch(panel,/data-vmanage="save" disabled/);
 assert.equal(writes,1);
 readTitle=title;c.vuManageSave();await new Promise(setImmediate);
 assert.equal(writes,2);assert.equal(c.VX.up,null);assert.equal(c.LVD.own.title,title);
});
