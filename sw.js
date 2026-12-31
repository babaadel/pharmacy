/* صيدليتي: يعمل بدون إنترنت. يحفظ الصفحة والخطوط ومحرك قراءة الفواتير عند أول زيارة ثم يشغّلها من الجهاز. */
var CACHE='sayidaliyati-v36';
var SHELL=['./','index.html','manifest.webmanifest','icon-192.png','icon-512.png','icon-maskable-512.png'];
var OCR_DIR='vendor/tesseract/';
/* القارئ الجديد كبير: له تخزين مستقل لا يُمسح مع كل تحديث للتطبيق */
var PP_DIR='vendor/ppocr/',PP_CACHE='sayidaliyati-ocr-v1';
self.addEventListener('install',function(e){
  /* cache:'reload' يتجاوز ذاكرة المتصفح المؤقتة، فتُحفظ دائماً أحدث نسخة من الصفحة */
  e.waitUntil(caches.open(CACHE).then(function(c){return Promise.all(SHELL.map(function(u){return fetch(new Request(u,{cache:'reload'})).then(function(r){if(!r.ok)throw new Error(u);return c.put(u,r);});}));}).then(function(){return self.skipWaiting();}));
});
self.addEventListener('activate',function(e){
  e.waitUntil(caches.keys().then(function(keys){return Promise.all(keys.filter(function(k){return k!==CACHE&&k!==PP_CACHE;}).map(function(k){return caches.delete(k);}));}).then(function(){return self.clients.claim();}));
});
/* ملفات محرك القراءة (OCR) كبيرة، فتُحمَّل في الخلفية بعد فتح التطبيق، ولا تؤخر التثبيت */
function precacheOcr(){
  return caches.open(CACHE).then(function(c){
    return fetch(OCR_DIR+'files.json',{cache:'no-store'}).then(function(r){return r.ok?r.json():[];}).catch(function(){return [];})
      .then(function(list){return list.reduce(function(p,f){return p.then(function(){return c.match(OCR_DIR+f).then(function(h){return h?null:c.add(OCR_DIR+f).catch(function(){});});});},Promise.resolve());});
  });
}
var pendingUpdate=false;
self.addEventListener('message',function(e){if(e.data==='precache-ocr')e.waitUntil(precacheOcr());if(pendingUpdate&&e.source)e.source.postMessage('update-ready');});
function swr(req){
  return caches.open(CACHE).then(function(c){
    return c.match(req,{ignoreSearch:true}).then(function(hit){
      var net=fetch(req).then(function(res){if(res&&(res.ok||res.type==='opaque'))c.put(req,res.clone());return res;}).catch(function(){return hit;});
      return hit||net;
    });
  });
}
self.addEventListener('fetch',function(e){
  var req=e.request;if(req.method!=='GET')return;
  var u=new URL(req.url);
  var fonts=u.hostname==='fonts.googleapis.com'||u.hostname==='fonts.gstatic.com';
  if(u.origin!==location.origin&&!fonts)return;
  if(req.mode==='navigate'){
    e.respondWith(caches.open(CACHE).then(function(c){return c.match('index.html').then(function(hit){
      /* يتحقق من الخادم في كل فتح (طلب شرطي صغير)، فإذا تغيّرت الصفحة يُبلَّغ التطبيق بوجود نسخة جديدة */
      var old=hit?hit.clone():null;
      var net=fetch('index.html',{cache:'no-cache'}).then(function(res){
        if(!(res&&res.ok))return res;
        var cl=res.clone();
        return (old?Promise.all([old.text(),cl.clone().text()]):Promise.resolve(null)).then(function(t){
          c.put('index.html',cl);
          pendingUpdate=!!(t&&t[0]!==t[1]);
          if(pendingUpdate)self.clients.matchAll({type:'window'}).then(function(cs){cs.forEach(function(x){x.postMessage('update-ready');});});
          return res;});
      }).catch(function(){return hit||Response.error();});
      e.waitUntil(net.catch(function(){}));
      return hit||net;});}));
    return;
  }
  if(u.pathname.indexOf('/'+PP_DIR)>-1){
    e.respondWith(caches.open(PP_CACHE).then(function(c){return c.match(req,{ignoreSearch:true}).then(function(hit){return hit||fetch(req);});}));
    return;
  }
  /* ملفات القراءة تُخدَّم من التخزين أولاً دائماً */
  if(u.pathname.indexOf('/'+OCR_DIR)>-1){
    e.respondWith(caches.open(CACHE).then(function(c){return c.match(req,{ignoreSearch:true}).then(function(hit){
      return hit||fetch(req).then(function(res){if(res&&res.ok)c.put(req,res.clone());return res;});});}));
    return;
  }
  e.respondWith(swr(req));
});
