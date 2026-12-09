const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const path=require('node:path');
const src=require('./tpl-src.cjs')();
function harness(){
 const c={fsize:b=>b+' B',imesc:s=>String(s).replace(/[&<>"]/g,x=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[x]))};
 vm.createContext(c);vm.runInContext(src.slice(src.indexOf('var IMVID='),src.indexOf('function imBody(')),c);return c;
}
const vid=(over={})=>({kind:'file',file:{mime:'video/mp4',url:'/api/chat/files/F1',filename:'clip<1>.mp4',size:15093},...over});
test('T-140: a finished video file plays in the bubble and keeps a download link',()=>{
 const h=harness().imVideoBody(vid(),' tl');
 assert.match(h,/^<div class="imb imvd tl"><video controls playsinline preload="metadata" src="\/api\/chat\/files\/F1#t=0\.1"/);
 assert.match(h,/<a class="imvn" href="\/api\/chat\/files\/F1" download="clip&lt;1&gt;\.mp4">/);
 assert.ok(!h.includes('clip<1>'),'file name must be escaped');
});
test('T-140: uploading, url-less, non-video and audio files keep the plain file card',()=>{
 const c=harness();
 assert.equal(c.imVideoBody(vid({_l:true}),''),'');
 assert.equal(c.imVideoBody(vid({file:{mime:'video/mp4',filename:'a.mp4',size:1}}),''),'');
 for(const mime of ['application/pdf','audio/mp4','image/png',''])assert.equal(c.imVideoBody(vid({file:{mime,url:'/f',filename:'a',size:1}}),''),'');
});
test('T-140: the photo menu also lets people pick videos; the size limit toast names the limit',()=>{
 assert.match(src,/fi\.accept=d\.imadd==="image"\?"image\/\*,video\/\*":""/);
 assert.match(src,/t\("chat\.tooLarge",\{name:f\.name,max:fsize\(max\)\}\)/);
 for(const l of ['en','zh','ja'])assert.match(JSON.parse(fs.readFileSync(path.join(__dirname,`../dict/${l}.json`),'utf8'))['chat.tooLarge'],/\{max\}/);
});
test('T-140: imBody uses the video renderer before the file card',()=>{
 const body=src.slice(src.indexOf('function imBody('),src.indexOf('function imBody(')+6000);
 assert.ok(body.indexOf('imVideoBody(m,T)')>0&&body.indexOf('imVideoBody(m,T)')<body.indexOf('class="imb imfl'));
});
