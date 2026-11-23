/* ================= b119 (PhotoOps, 2026-11-20): Immich metadata actions =================
   UI-only lane.  Backend contract: PATCH /api/photos/:id/metadata, PATCH /api/photos/batch,
   POST /api/photos/download/info, and browser-streamed POST /api/photos/download/archive.
   Public surface: window.PhotoOpsEdit.open(ids, field?) and .download({assetIds|albumId}). */
(function(){
  "use strict";

  var POE=null, POSEQ=0;
  function poT(k,p){return t("photoOps.edit."+k,p)}
  function poEsc(v){return String(v==null?"":v).replace(/[&<>"']/g,function(c){return{"&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;","'":"&#39;"}[c]})}
  function poIcon(k,f){try{if(typeof IC!=="undefined"&&IC[k])return IC[k]}catch(_){}return f||""}
  function poReadOnly(){try{return!!(window.PhotoOps&&typeof window.PhotoOps.readOnly==="function"&&window.PhotoOps.readOnly())}catch(_){return false}}
  function poIds(ids){var a=Array.isArray(ids)?ids:[ids],o=[],seen={};a.forEach(function(x){var id=x&&typeof x==="object"?x.id:x;id=String(id==null?"":id).trim();if(id&&!seen[id]){seen[id]=1;o.push(id)}});return o}
  function poField(f){f=String(f||"").toLowerCase();return({desc:"description",description:"description",time:"time",datetime:"time",datetimeoriginal:"time",date:"time",location:"location",place:"location",rating:"rating"})[f]||"description"}
  function poTzParts(instant,zone){try{var parts=new Intl.DateTimeFormat("en-US",{timeZone:zone,year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",second:"2-digit",hourCycle:"h23"}).formatToParts(new Date(instant)),o={};parts.forEach(function(x){if(x.type!=="literal")o[x.type]=x.value});return o}catch(_){return null}}
  function poFormatLocal(v,zone){if(!v)return"";var d=new Date(v);if(isNaN(d.getTime()))return String(v).slice(0,16);var z=poTzParts(d,zone);if(!z)return"";return z.year+"-"+z.month+"-"+z.day+"T"+z.hour+":"+z.minute}
  function poWallIso(local,zone){
    if(!local||!zone)return null;var m=/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(local);if(!m)return null;
    try{new Intl.DateTimeFormat("en-US",{timeZone:zone}).format();}catch(_){return null}
    var wall=Date.UTC(+m[1],+m[2]-1,+m[3],+m[4],+m[5],0),guess=wall;
    for(var i=0;i<4;i++){var p=poTzParts(guess,zone);if(!p)return null;var shown=Date.UTC(+p.year,+p.month-1,+p.day,+p.hour,+p.minute,+p.second),offset=shown-guess;guess=wall-offset}
    return poFormatLocal(guess,zone)===local?new Date(guess).toISOString():null
  }
  function poZone(d){return d&&((d.timeZone||d.tz)||(d.exifInfo&&d.exifInfo.timeZone))||((typeof Intl!=="undefined"&&Intl.DateTimeFormat().resolvedOptions().timeZone)||"UTC")}
  function poPlace(d){
    if(!d)return null;
    var place=d.place||{},camera=d.camera||{},lat=place.latitude??place.lat??camera.lat,lng=place.longitude??place.lng??camera.lon;
    if(!Number.isFinite(lat)||!Number.isFinite(lng))return null;
    return {name:place.name||place.city||"",address:[place.city,place.state,place.country].filter(Boolean).join(", "),lat:lat,lng:lng}
  }
  function poRating(d){var r=d&&(d.rating!=null?d.rating:d.exifInfo&&d.exifInfo.rating);if(r==null)return null;r=Number(r);return Number.isFinite(r)&&r>=0?r:null}
  function poEditable(d){return d&&d.can?d.can.edit===true:!API.live}
  function poDetail(id){
    try{if(typeof LPD!=="undefined"&&LPD&&LPD[id])return Promise.resolve(LPD[id])}catch(_){}
    if(window.API&&API.photos&&typeof API.photos.get==="function")return Promise.resolve(API.photos.get(id)).then(function(d){try{if(typeof LPD!=="undefined"&&LPD)LPD[id]=d}catch(_){}return d||{id:id}});
    return Promise.resolve({id:id})
  }
  function poRequest(method,path,body){
    if(window.API&&API.live&&typeof areq==="function")return areq(method,path,body,{quiet:true});
    return Promise.reject({code:"photo_api_unavailable"})
  }
  function poPatchDemo(ids,patch){
    ids.forEach(function(id){
      try{
        if(typeof LPD!=="undefined"&&LPD&&LPD[id]){
          var d=LPD[id];
          Object.keys(patch).forEach(function(k){
            if(k==="dateTimeOriginal")d.takenAt=patch[k];
            else if(k==="latitude"){d.place=d.place||{};d.place.lat=patch[k]}
            else if(k==="longitude"){d.place=d.place||{};d.place.lng=patch[k]}
            else d[k]=patch[k]
          });
        }
      }catch(_){ }
    });
    return{updated:ids.slice()}
  }
  async function poWrite(ids,patch){
    if(!(window.API&&API.live))return Promise.resolve(poPatchDemo(ids,patch));
    if(ids.length>1){
      var updated=[],skipped=[];
      for(var offset=0;offset<ids.length;offset+=500){
        try{
          var res=await poRequest("PATCH","/api/photos/batch",Object.assign({ids:ids.slice(offset,offset+500)},patch));
          updated.push(...res.updated);skipped.push(...res.skipped)
        }catch(err){
          if(!updated.length&&!skipped.length)throw err;
          skipped.push(...ids.slice(offset).map(id=>({id:id,reason:"unconfirmed"})));break
        }
      }
      return {updated:updated,skipped:skipped}
    }
    return poRequest("PATCH","/api/photos/"+encodeURIComponent(ids[0])+"/metadata",patch)
  }
  function poNotify(msg,err){try{if(typeof toast==="function"){toast(msg);return}}catch(_){}if(window.console)console[err?"error":"log"](msg)}
  function poLocationCurrent(){var x=POE.data.location;return x?{latitude:x.lat,longitude:x.lng,placeholder:x.name}:null}
  async function poPlaceSearch(q,c){
    if(!API.live)return API.geo.search(q,c);
    var result=await areq("GET","/api/photos/places?name="+encodeURIComponent(q));
    return {items:result.items.map(function(place){
      return {id:place.name+":"+place.latitude+":"+place.longitude,name:place.name,lat:place.latitude,lng:place.longitude,
        address:[place.admin2name,place.admin1name].filter(Boolean).join(", "),source:"immich",category:"other"}
    })}
  }
  function poOpenLocation(){
    if(!POE)return;
    if(typeof gpOpen!=="function"){POE.status=poT("mapFallback");poRender();return}
    var token=POE.token,cur=poLocationCurrent();
    gpOpen({cur:cur,searchPlaces:poPlaceSearch,done:function(L){if(!POE||POE.token!==token)return;POE.data.location=L?{name:L.placeholder||L.name||"",address:L.address||"",lat:+L.latitude,lng:+L.longitude,source:L.source,sourceId:L.sourceId}:null;POE.data.locationClear=false;POE.status="";poRender()}})
  }
  function poLocationText(x){if(!x)return poT("choosePlace");return x.name||x.address||((+x.lat).toFixed(5)+", "+(+x.lng).toFixed(5))}
  function poWrap(){return document.getElementById("poe-wrap")}
  function poCanSave(){
    if(!POE||POE.busy||POE.loading||POE.readonly||poReadOnly()||!POE.writable.length)return false;
    if(POE.field==="description")return true;
    if(POE.field==="time")return!!(POE.data.dateTime&&POE.data.timeZone&&poWallIso(POE.data.dateTime,POE.data.timeZone));
    if(POE.field==="location")return!!(POE.data.location&&isFinite(POE.data.location.lat)&&isFinite(POE.data.location.lng));
    if(POE.field==="rating")return POE.data.rating!=="unchanged";
    return false
  }
  function poNote(){
    if(!POE)return"";if(POE.loading)return poT("loading");if(POE.status)return POE.status;
    if(POE.readonly||poReadOnly())return poT("writeBlocked");if(!POE.writable.length)return poT("noPermission");
    if(POE.writable.length<POE.ids.length)return poT("mixedPermission");
    return POE.field==="description"?poT("descriptionHint"):POE.field==="time"?poT("timeHint"):POE.field==="location"?poT("locationHint"):poT("ratingHint")
  }
  function poFieldTabs(){return["description","time","location","rating"].map(function(k){return'<button type="button" data-po-field="'+k+'" aria-selected="'+(POE.field===k)+'">'+poEsc(poT(k))+'</button>'}).join("")}
  function poRatingButtons(){
    var values=POE.ids.length>1?["unchanged","","1","2","3","4","5"]:["","1","2","3","4","5"],r=POE.data.rating,h="";
    values.forEach(function(v){var selected=String(r==null?"":r)===v;if(v==="unchanged")selected=r==="unchanged";var label=v==="unchanged"?poT("keepUnchanged"):v===""?poT("unrated"):v+" ★";h+='<button type="button" data-po-rating="'+poEsc(v)+'" aria-pressed="'+selected+'"><span class="poe-star">'+(v===""?"—":v==="unchanged"?"↔":"★")+'</span>'+poEsc(label)+'</button>'});return h
  }
  function poFieldBody(){
    if(POE.loading)return'<div class="poe-group grp"><p class="poe-note">'+poEsc(poT("loading"))+'</p></div>';
    if(POE.field==="description")return'<div class="poe-group grp"><label class="poe-label" for="poe-description">'+poEsc(poT("description"))+'</label><div class="poe-control"><textarea id="poe-description" class="poe-textarea" data-po-value="description" maxlength="5000"'+(POE.readonly||!POE.writable.length?" disabled":"")+'>'+poEsc(POE.data.description||"")+'</textarea></div></div>';
    if(POE.field==="time")return'<div class="poe-group grp"><div class="poe-control"><label class="poe-label" for="poe-datetime">'+poEsc(poT("singleDate"))+'</label><input id="poe-datetime" class="poe-input" type="datetime-local" data-po-value="dateTime" value="'+poEsc(POE.data.dateTime||"")+'"'+(POE.readonly||!POE.writable.length?" disabled":"")+'><small class="poe-help">'+poEsc(poT("timeHint"))+'</small></div><div class="poe-control"><label class="poe-label" for="poe-timezone">'+poEsc(poT("timeZone"))+'</label><input id="poe-timezone" class="poe-input" type="text" data-po-value="timeZone" list="poe-timezones" value="'+poEsc(POE.data.timeZone||"")+'" placeholder="Asia/Tokyo"'+(POE.readonly||!POE.writable.length?" disabled":"")+'><datalist id="poe-timezones"><option value="Asia/Tokyo"><option value="Asia/Shanghai"><option value="UTC"><option value="America/Los_Angeles"><option value="Europe/London"></datalist></div></div>';
    if(POE.field==="location"){
      var x=POE.data.location,empty=!x&&!POE.data.locationClear,txt=empty?poT("choosePlace"):POE.data.locationClear?poT("clearPlace"):poLocationText(x),sub=x&&x.address?x.address:(x?Number(x.lat).toFixed(5)+", "+Number(x.lng).toFixed(5):poT("locationHint"));
      return'<div class="poe-group grp"><div class="poe-control"><label class="poe-label">'+poEsc(poT("location"))+'</label><button type="button" class="poe-location" data-po-location="1" data-empty="'+empty+'"'+(POE.readonly||!POE.writable.length?" disabled":"")+'"><i aria-hidden="true">'+poIcon("map-pin","⌖")+'</i><span><b>'+poEsc(txt)+'</b><small>'+poEsc(sub)+'</small></span></button><small class="poe-help">'+poEsc(poT("locationHint"))+'</small></div></div>'
    }
    return'<div class="poe-group grp"><label class="poe-label">'+poEsc(poT("rating"))+'</label><div class="poe-rating" role="radiogroup" aria-label="'+poEsc(poT("rating"))+'">'+poRatingButtons()+'</div></div>'
  }
  function poRender(){
    var w=poWrap();if(!w||!POE)return;
    var title=POE.ids.length===1?poT("editOne"):poT("editMany"),can=poCanSave();
    w.innerHTML='<section class="glass sheet poe" role="dialog" aria-modal="true" aria-labelledby="poe-title"><header><button type="button" data-po-close="1">'+poEsc(poT("cancel"))+'</button><b id="poe-title">'+poEsc(title)+'</b><span class="grow"></span></header><div class="poe-body"><div class="poe-tabs seg" role="tablist" aria-label="'+poEsc(poT("editPhotos"))+'">'+poFieldTabs()+'</div><p class="poe-note">'+poEsc(poT("selected",{n:POE.ids.length}))+'</p>'+(POE.readonly?'<div class="poe-readonly" role="note">'+poIcon("lock","🔒")+'<span>'+poEsc(poT("readonly"))+'</span></div>':"")+poFieldBody()+'<div class="poe-status '+(POE.status?"err":"")+'" role="status" aria-live="polite">'+poEsc(poNote())+'</div><div class="poe-actions acts"><span class="grow"></span><button type="button" class="poe-save" data-po-save="1"'+(can?"":" disabled")+'>'+poEsc(poT("save"))+'</button></div></div></section>';
    var f=w.querySelector('[data-po-field="'+POE.field+'"]');if(f)f.focus({preventScroll:true});else{var first=w.querySelector("button,input,textarea");if(first)first.focus({preventScroll:true})}
    try{if(typeof glassUp==="function")glassUp()}catch(_){}
  }
  function poMount(){
    var old=poWrap();if(old)old.remove();var host=document.getElementById("ov")||document.body,w=document.createElement("div");w.id="poe-wrap";w.className="sheetwrap poe-wrap";host.appendChild(w);poRender()
  }
  function poClose(value){var p=POE;if(!p)return;var w=poWrap();if(w)w.remove();POE=null;if(p.resolve)p.resolve(value||null)}
  function poPayload(){
    if(POE.field==="description")return{description:String(POE.data.description||"")};
    if(POE.field==="time")return{dateTimeOriginal:poWallIso(POE.data.dateTime,String(POE.data.timeZone||"")),timeZone:String(POE.data.timeZone||"")};
    if(POE.field==="location")return{latitude:+POE.data.location.lat,longitude:+POE.data.location.lng};
    return{rating:POE.data.rating===""?null:+POE.data.rating}
  }
  function poRefreshSuccess(ids,patch,result){
    if(!ids.length)return;
    if(API.live){ids.forEach(function(id){if(result.id===id)LPD[id]=result;else delete LPD[id]})}
    var gridChanges={};
    if(patch.dateTimeOriginal)gridChanges.takenAt=patch.dateTimeOriginal;
    if("latitude" in patch){gridChanges.lat=patch.latitude;gridChanges.lng=patch.longitude}
    if("rating" in patch)gridChanges.rating=patch.rating;
    ids.forEach(function(id){if(LMI[id])Object.assign(LMI[id],gridChanges);lpsync(id)});
    var item=pxPvCur();
    if(item&&ids.includes(item.id)){Object.assign(item,gridChanges);lvinfo(item)}
    if(patch.dateTimeOriginal&&API.live){TL.S={};draw(true)}
  }
  function poWriteResult(ids,result){
    if(result.id===ids[0]&&ids.length===1)return {updated:ids,skipped:[]};
    return {updated:result.updated,skipped:result.skipped||[]}
  }
  function poSave(){
    if(!POE||!poCanSave())return;
    var p=POE,ids=p.writable.slice(),patch=poPayload();p.busy=true;p.status="";poRender();
    poWrite(ids,patch).then(function(r){if(!POE||POE!==p)return;var q=poWriteResult(ids,r),ok=q.updated,bad=q.skipped||[];poRefreshSuccess(ok,patch,r);p.busy=false;if(bad.length){p.ids=bad.map(function(x){return x.id});p.writable=p.ids.slice();p.status=poT("partial",{ok:ok.length,failed:bad.length});poRender();return}p.status="";poClose(r||{updated:ok});poNotify(poT("saved"))},function(e){if(!POE||POE!==p)return;p.busy=false;p.status=(e&&e.message)||poT("saveFailed");poRender()})
  }
  function poOpen(ids,field){
    if(poReadOnly()||API.live&&!phxHas("metadataWrite"))return;
    ids=poIds(ids);if(!ids.length)return Promise.resolve(null);var p={ids:ids,field:poField(field),token:++POSEQ,loading:ids.length===1,readonly:poReadOnly(),details:[],writable:ids.length>1?ids.slice():[],data:{description:"",dateTime:"",timeZone:"",location:null,locationClear:false,rating:ids.length>1?"unchanged":null},busy:false,status:""};
    POE=p;var promise=new Promise(function(resolve){p.resolve=resolve});poMount();
    if(ids.length>1){poRender();return promise}
    poDetail(ids[0]).then(function(d){if(!POE||POE!==p)return;p.details=[d];p.loading=false;p.readonly=poReadOnly();p.writable=poEditable(d)?ids.slice():[];p.data.description=String(d.description||"");p.data.timeZone=poZone(d);p.data.dateTime=poFormatLocal(d.takenAt||d.dateTimeOriginal||"",p.data.timeZone);p.data.location=poPlace(d);p.data.rating=poRating(d);poRender()},function(){if(!POE||POE!==p)return;p.loading=false;p.status=poT("noDetails");p.writable=[];poRender()});return promise
  }
  async function poDownload(opts){
    var ids=poIds(opts.assetIds||opts.ids),albumId=opts.albumId,member=lmuid();
    if(!ids.length&&!albumId)return;
    var title=poT(albumId?"downloadAlbum":"downloadSelected");
    var sheet=pxSheet(title,'<div class="pmore" role="status">'+SPIN+'</div>');
    var list=sheet.querySelector(".pxpl");
    if(!API.live){list.textContent=poT("downloadDemo");return}
    try{
      var requests=albumId?[{albumId:albumId}]:[],archives=[];
      if(!albumId)for(var offset=0;offset<ids.length;offset+=5000)requests.push({ids:ids.slice(offset,offset+5000)});
      for(var request of requests){
        var plan=await areq("POST","/api/photos/download/info",request);
        if(!sheet.isConnected||member!==lmuid())return;
        for(var part of plan.archives){
          for(var i=0;i<part.assetIds.length;i+=5000)archives.push({assetIds:part.assetIds.slice(i,i+5000)})
        }
      }
      list.replaceChildren();
      if(!archives.length){list.textContent=poT("downloadCount",{n:0});return}
      archives.forEach(function(part,index){
        var form=document.createElement("form");
        // Use a browser download so Safari streams the response outside the JS heap.
        form.method="post";form.action="/api/photos/download/archive";form.target="_blank";form.rel="noopener";
        function hidden(name,value){
          var input=document.createElement("input");input.type="hidden";input.name=name;input.value=value;form.appendChild(input)
        }
        part.assetIds.forEach(function(id){hidden("ids",id)});
        hidden("archiveName",archives.length===1?"photos":"photos-"+(index+1));
        var button=document.createElement("button");button.type="submit";button.className="phxlr";
        button.innerHTML='<i aria-hidden="true">'+IC.pxdl+'</i><span></span>';
        button.querySelector("span").textContent=poT("download")+(archives.length>1?" "+(index+1)+"/"+archives.length:"")+" · "+poT("downloadCount",{n:part.assetIds.length});
        form.addEventListener("submit",function(e){if(member!==lmuid()){e.preventDefault();pxShClose()}});
        form.appendChild(button);list.appendChild(form)
      })
    }catch(err){if(sheet.isConnected)list.textContent=errText(err)}
  }
  function poAnyEditable(items){if(poReadOnly()||API.live&&!phxHas("metadataWrite"))return false;return(items||[]).some(function(x){if(!x)return false;if(x.mine===false)return false;var d;try{d=typeof LPD!=="undefined"&&LPD?LPD[x.id]:null}catch(_){}return!(d&&d.can&&d.can.edit===false)})}
  function poBulkActions(base,items){
    var A=(base||[]).slice(),i=A.map(function(x){return x.key}).indexOf("dl");if(i>=0)A[i]={key:"dl",icon:IC.pxdl,label:poT("downloadSelected")};
    if(poAnyEditable(items)){var j=A.map(function(x){return x.key}).indexOf("dl");A.splice(j<0?A.length:j,0,{key:"po-edit",icon:IC.pen,label:poT("edit")})}return A
  }
  function poAlbumButton(){
    if(typeof PXM==="undefined"||!PXM||!PXM.cur||typeof phxCtx!=="function")return;var root=document.querySelector('.pxa[data-pxalb="'+poEsc(PXM.cur)+'"]'),host=root&&root.querySelector(".pxab");if(!root)return;if(!host){host=document.createElement("div");host.className="pxab";var head=root.querySelector(".pxah");if(!head)return;head.appendChild(host)}var b=host.querySelector("[data-po-album-download]");if(!b){b=document.createElement("button");b.type="button";b.className="glass cap txt press";b.dataset.poAlbumDownload="1";b.innerHTML=IC.pxdl+"<span>"+poEsc(poT("downloadAlbum"))+"</span>";host.appendChild(b)}
  }
  window.PhotoOpsEdit={open:poOpen,download:poDownload};
  function poInstall(){
    if(typeof pxActs==="function"&&!pxActs.__photoOps){var a0=pxActs;var af=function(items,ctx){return poBulkActions(a0(items,ctx),items)};af.__photoOps=true;pxActs=af}
    if(typeof pxRun==="function"&&!pxRun.__photoOps){var r0=pxRun;var rf=function(key,items,ctx){if(key==="po-edit")return poOpen((items||[]).map(function(x){return x.id}),null);if(key==="dl")return poDownload({ids:(items||[]).map(function(x){return x.id})});return r0(key,items,ctx)};rf.__photoOps=true;pxRun=rf}
    if(typeof PHX!=="undefined"&&PHX.bulk&&!PHX.bulk.__photoOps){var ba=PHX.bulk.actions,br=PHX.bulk.run;PHX.bulk.actions=function(items,ctx){return poBulkActions(ba(items,ctx),items)};PHX.bulk.run=function(key,items,ctx){if(key==="po-edit")return poOpen((items||[]).map(function(x){return x.id}),null);if(key==="dl")return poDownload({ids:(items||[]).map(function(x){return x.id})});return br(key,items,ctx)};PHX.bulk.__photoOps=true}
    if(typeof pxaHead==="function"&&!pxaHead.__photoOps){var h0=pxaHead;var hf=function(){var r=h0.apply(this,arguments);poAlbumButton();return r};hf.__photoOps=true;pxaHead=hf}
  }
  document.addEventListener("click",function(e){
    var t=e.target,b=t&&t.closest?t.closest("[data-po-field],[data-po-rating],[data-po-location],[data-po-save],[data-po-close],[data-po-album-download]"):null;if(!b)return;
    if(b.dataset.poClose!=null){e.preventDefault();e.stopPropagation();poClose();return}
    if(b.dataset.poField&&POE){e.preventDefault();e.stopPropagation();POE.field=poField(b.dataset.poField);POE.status="";poRender();return}
    if(b.dataset.poRating!=null&&POE){e.preventDefault();e.stopPropagation();POE.data.rating=b.dataset.poRating;poRender();return}
    if(b.dataset.poLocation!=null&&POE){e.preventDefault();e.stopPropagation();poOpenLocation();return}
    if(b.dataset.poSave!=null&&POE){e.preventDefault();e.stopPropagation();poSave();return}
    if(b.dataset.poAlbumDownload!=null){e.preventDefault();e.stopPropagation();if(typeof PXM!=="undefined"&&PXM.cur)poDownload({albumId:PXM.cur});return}
  },true);
  document.addEventListener("input",function(e){if(!POE||!e.target||!e.target.dataset||!e.target.dataset.poValue)return;var k=e.target.dataset.poValue;POE.data[k]=e.target.value;POE.status="";var save=poWrap()&&poWrap().querySelector("[data-po-save]");if(save)save.disabled=!poCanSave()});
  document.addEventListener("keydown",function(e){if(e.key!=="Escape")return;if(document.getElementById("lpw"))return;if(POE){e.preventDefault();e.stopPropagation();poClose();return}},true);
  poInstall();
  setTimeout(poInstall,0);
})();
