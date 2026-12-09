/// Inline App-only adapter.  It is intentionally kept outside src/kit: the
/// coordinator can register this source alongside NativeBridge.helperScript,
/// while browser/PWA pages keep the existing Web Share and backend geo paths.
enum PhotoNativeWebScript {
    static let source = #"""
    (function(){
      if(window.__NWEB_PHOTO_NATIVE)return;
      var X={installed:true,geoPatched:false};
      function nativeCap(){
        var c=window.NWEB_NATIVE&&window.NWEB_NATIVE.caps||{};
        return c.photoActions||c.photosNative||(c.photos&&c.photos.actions)||null;
      }
      function placesCap(){
        var c=window.NWEB_NATIVE&&window.NWEB_NATIVE.caps||{};
        return c.places||(c.photoActions&&c.photoActions.places)||null;
      }
      function nativeCall(type,payload){
        if(typeof window.NWEB_NATIVE_CALL!=='function')return Promise.reject(new Error('native_unavailable'));
        return window.NWEB_NATIVE_CALL(type,payload||{});
      }
      function lang(){
        var x=(document.documentElement&&document.documentElement.lang||'').toLowerCase().slice(0,2);
        return x==='zh'||x==='ja'||x==='en'?x:'ja';
      }
      function nurl(path){return location.origin+path}
      function currentAsset(){
        var p=window.PV, it=p&&p.lv&&p.lv.items[p.n];
        if(!it||!it.id||it.localOnly||String(it.id).startsWith('local:'))return null;
        var detail=(window.LPD||{})[it.id]||{}, video=it.kind==='video';
        return {url:nurl('/api/photos/'+encodeURIComponent(it.id)+(video?'/stream?mode=direct':'/image?size=original')),
          kind:video?'video':'image',filename:detail.fileName||it.fileName||it.name,mime:detail.mimeType};
      }
      function say(s){try{if(typeof window.toast==='function')window.toast(s)}catch(_){} }
      function labels(){
        return lang()==='zh'?{title:'存储或分享原件',save:'存到手机相册',share:'系统分享'}:
          lang()==='ja'?{title:'オリジナルを保存・共有',save:'写真に保存',share:'共有'}:
          {title:'Save or share original',save:'Save to Photos',share:'Share'};
      }
      function refreshViewer(){
        var download=document.querySelector('#pv .pbar [data-pxpv="dl"]');
        if(!download||!nativeCap()||!currentAsset()||window.mrog())return;
        /* Write only on change: the page's native-chrome observer watches aria-label and its
           scan inserts a probe node, which re-runs this observer — an unconditional write
           makes the two feed each other in microtasks and the page never yields. */
        var t=labels().title;
        if(download.title!==t)download.title=t;
        if(download.getAttribute('aria-label')!==t)download.setAttribute('aria-label',t);
      }
      function actionSheet(){
        var l=labels();
        var actions=[['save',IC.pxdl,l.save],['share',IC.share,l.share]].map(function(a){
          return '<button type="button" class="phxlr" data-nweb-photo-native="'+a[0]+'"><i aria-hidden="true">'+a[1]+'</i><span>'+a[2]+'</span></button>';
        });
        var sheet=window.pxSheet(l.title,'<div class="b110actions">'+actions.join('')+'</div>');
        sheet.classList.add('b110menu');sheet.querySelector('[data-nweb-photo-native]').focus();
      }
      function nativeAction(kind){
        var a=currentAsset();if(!a)return say(lang()==='zh'?'当前项目不可用':lang()==='ja'?'この項目は利用できません':'This item is unavailable');
        var type=kind==='save'?'photos.save':'photos.share';
        nativeCall(type,a).then(function(r){
          if(kind==='save')say(lang()==='zh'?'已存到手机相册':lang()==='ja'?'写真に保存しました':'Saved to Photos');
        }).catch(function(e){
          var m=String(e&&e.message||e||'');
          if(m==='untrusted_url'||m==='native_unavailable')return say(lang()==='zh'?'当前页面不能交给系统分享':lang()==='ja'?'このページはシステム共有に対応していません':'This page cannot be shared by the system');
          if(m==='photo_permission_denied')return say(lang()==='zh'?'没有保存照片的权限':lang()==='ja'?'写真への保存が許可されていません':'Photos permission was denied');
          if(m==='cancelled')return;
          say(lang()==='zh'?'操作失败':lang()==='ja'?'操作に失敗しました':'Action failed');
        });
      }
      function patchGeo(){
        if(X.geoPatched||!placesCap()||!window.API||!API.geo)return;
        var search=API.geo.search,nearby=API.geo.nearby;
        if(typeof search!=='function'||typeof nearby!=='function')return;
        function nativeResult(type,payload){
          return nativeCall(type,payload).then(function(r){
            if(!r||!Array.isArray(r.items))throw new Error('bad_native_result');
            return r;
          });
        }
        API.geo.search=function(q,c){
          if(!placesCap())return search.apply(this,arguments);
          var p={q:String(q||''),lang:lang()},lp=window.LP;
          /* lpsearch() supplies the map's default center before the native
             location callback has returned.  Prefer the phone's current
             location for that first keystroke; an explicit “search here” or
             picked map point opts back into the supplied center. */
          var useCenter=!!(lp&&(lp._nwebMapBias||lp.pick||lp.photo||lp.here));
          if(useCenter&&c&&c.lat!=null&&c.lng!=null){p.lat=+c.lat;p.lng=+c.lng}
          return nativeResult('places.search',p);
        };
        API.geo.nearby=function(lat,lng,o){
          if(!placesCap())return nearby.apply(this,arguments);
          var p={lat:+lat,lng:+lng,radius:o&&o.radius||300,lang:lang()};
          return nativeResult('places.nearby',p);
        };
        X.geoPatched=true;
      }
      function patchPlaceSelection(){
        if(!window.gpItem||window.gpItem.__nwebNative)return;
        var old=window.gpItem;
        var wrapped=function(j){
          var x=window.LP&&window.LP.items&&window.LP.items[j];
          if(x&&String(x.id||'').startsWith('apple:')){
            return window.lpchoose(window.lploc({name:x.name,lat:x.lat,lng:x.lng,source:'manual',
              category:x.category,address:x.address}));
          }
          return old.apply(this,arguments);
        };
        wrapped.__nwebNative=true;window.gpItem=wrapped;
        if(window.cplocset&&!window.cplocset.__nwebNative){
          var set=window.cplocset,sw=function(L){
            if(L&&String(L.sourceId||'').indexOf('apple:')===0){var n={};for(var k in L)n[k]=L[k];n.source='manual';n.sourceId='';L=n}
            return set.call(this,L);
          };
          sw.__nwebNative=true;window.cplocset=sw;
        }
      }
      /* T-386 trash / archive. Same split as the Immich mobile app (asset viewer bottom bar): a photo the phone also
         has -> "move to trash" (system confirmation for the phone copy, server copy to the trash) and "remove from
         device"; server-only -> "remove from Immich"; phone-only -> "remove from device". */
      X.match={};X.pend={};
      function delCap(){var c=nativeCap();return c&&c.delete?c:null}
      function curItem(){var p=window.PV;return p&&p.lv&&p.lv.items[p.n]||null}
      function isLocalIt(it){return !!it&&(it.localOnly===true||String(it.id).indexOf('local:')===0)}
      function prefetchMatch(it){
        if(!delCap()||!it||isLocalIt(it)||X.match[it.id]!==undefined||X.pend[it.id])return;
        X.pend[it.id]=1;
        nativeCall('photos.localMatch',{assetId:it.id}).then(function(r){X.match[it.id]=r&&r.localId||''},function(){X.match[it.id]=''})
          .then(function(){delete X.pend[it.id]});
      }
      function dl(){
        var z=lang()==='zh',j=lang()==='ja';
        return {title:z?'删除这张照片':j?'この写真を削除':'Delete this photo',
          trash:z?'移到回收站':j?'ゴミ箱に移動':'Move to trash',
          device:z?'从设备删除':j?'デバイスから削除':'Delete from device',
          server:z?'从 Immich 删除':j?'Immich から削除':'Delete from Immich',
          deviceDone:z?'已从设备删除':j?'デバイスから削除しました':'Deleted from device',
          archived:z?'已归档，手机里的这张已删除':j?'アーカイブし、端末の写真を削除しました':'Archived; the copy on this phone was deleted',
          archivedKept:z?'已归档（手机里的照片没有删除）':j?'アーカイブしました（端末の写真は残っています）':'Archived (the copy on this phone was kept)',
          failed:z?'操作失败':j?'操作に失敗しました':'Action failed'};
      }
      function deleteSheet(it){
        var l=dl(),local=isLocalIt(it),lid=local?String(it.id).slice(6):X.match[it.id],rows=[];
        if(!local)rows.push(['trashnow',lid?l.trash:l.server,IC.trash]);
        if(lid)rows.push(['device',l.device,IC.phone]);
        var sheet=window.pxSheet(l.title,'<div class="b110actions">'+rows.map(function(a){
          return '<button type="button" class="phxlr'+(a[0]==='trashnow'?' red':'')+'" data-nweb-photo-del="'+a[0]+'"><i aria-hidden="true">'+a[2]+'</i><span>'+a[1]+'</span></button>'}).join('')+'</div>');
        sheet.classList.add('b110menu');sheet._nwebDel={id:it.id,lid:lid};
      }
      function removeLocal(lid){return nativeCall('photos.deleteLocal',{localId:lid})}
      function doRemove(kind,ctx){
        var l=dl(),id=ctx.id,lid=ctx.lid;
        if(kind==='device'){
          removeLocal(lid).then(function(r){
            if(!r||!r.deleted){if(r&&r.error)say(l.failed);return}
            X.match[id]='';say(l.deviceDone);
            if(String(id).indexOf('local:')===0){try{window.NWEB_LOCAL_PHOTOS.refresh()}catch(_){}try{window.shut()}catch(_){}}
          },function(){say(l.failed)});
          return;
        }
        var trash=function(){window.pxTrash([id],function(tr){if(tr.indexOf(id)>=0)window.pxPvGone(id)})};
        if(!lid)return trash();
        removeLocal(lid).then(function(r){
          if(!r||!r.deleted){if(r&&r.error)say(l.failed);return}   /* cancelled in the system sheet: nothing changes */
          X.match[id]='';trash();
        },function(){say(l.failed)});
      }
      function archiveWithPhone(it){
        var l=dl(),id=it.id,lid=X.match[id];
        window.API.photosx.batch({ids:[id],archived:true}).then(function(r){
          if(!(r.updated||[]).length){say(l.failed);return}
          return removeLocal(lid).then(function(d){X.match[id]='';say(d&&d.deleted?l.archived:l.archivedKept)},function(){say(l.archivedKept)})
            .then(function(){try{window.pxPvGone(id)}catch(_){}try{window.TLH&&TLH.refresh(true)}catch(_){}});
        },function(){say(l.failed)});
      }
      window.addEventListener('click',function(e){
        if(!delCap()||typeof window.mrog!=='function'||window.mrog())return;
        var b=e.target.closest&&e.target.closest('button');if(!b)return;
        var it=curItem();if(!it)return;
        if(b.matches('#pv .pbar [data-pxpv="del"]')){e.preventDefault();e.stopImmediatePropagation();deleteSheet(it);return}
        var act=b.dataset&&b.dataset.nwebPhotoDel;
        if(act){
          var sh=b.closest('#pxpw'),c=sh&&sh._nwebDel;if(!c)return;
          e.preventDefault();e.stopImmediatePropagation();pxShClose();doRemove(act,c);return;
        }
        if(b.matches('[data-b110="archive"]')&&!isLocalIt(it)&&X.match[it.id]&&it.visibility!=='archive'&&!it.archived){
          e.preventDefault();e.stopImmediatePropagation();pxShClose();archiveWithPhone(it);
        }
      },true);
      function showDelete(){
        var it=curItem(),del=document.querySelector('#pv .pbar [data-pxpv="del"]');
        if(!del||!it||!delCap()||window.mrog())return;
        prefetchMatch(it);
        if(isLocalIt(it)&&del.style.display==='none')del.style.display='';
      }
      function refresh(){refreshViewer();showDelete();patchGeo();patchPlaceSelection()}
      window.addEventListener('click',function(e){
        if(!nativeCap()||!currentAsset()||typeof window.mrog!=='function'||window.mrog())return;
        var b=e.target.closest&&e.target.closest('button');
        if(!b)return;
        if(b.matches('#pv .pbar [data-pxpv="dl"]')){
          e.preventDefault();e.stopImmediatePropagation();actionSheet();return;
        }
        var action=b.dataset.nwebPhotoNative||(b.matches('#pv .pbar [data-act1="share"]')?'share':'');
        if(!action)return;
        e.preventDefault();e.stopImmediatePropagation();if(b.closest('#pxpw'))pxShClose();nativeAction(action);
      },true);
      document.addEventListener('click',function(e){
        var b=e.target&&e.target.closest&&e.target.closest('[data-lparea],[data-lppick]');
        if(b&&window.LP)window.LP._nwebMapBias=true;
      },true);
      var observer=new MutationObserver(function(){refresh()});
      observer.observe(document.documentElement,{subtree:true,childList:true,attributes:true,attributeFilter:['style','id','class']});
      window.addEventListener('nwebnativechange',refresh);
      window.addEventListener('nwebnative',refresh);
      window.__NWEB_PHOTO_NATIVE=X;
      refresh();
    })();
    """#
}
