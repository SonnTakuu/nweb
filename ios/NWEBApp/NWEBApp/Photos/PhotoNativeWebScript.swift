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
        download.title=labels().title;
        download.setAttribute('aria-label',labels().title);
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
      function refresh(){refreshViewer();patchGeo();patchPlaceSelection()}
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
