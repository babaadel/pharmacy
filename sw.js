/* صيدليتي: يعمل بدون إنترنت. يحفظ الصفحة والخطوط ومحرك قراءة الفواتير عند أول زيارة ثم يشغّلها من الجهاز. */
var CACHE='sayidaliyati-v4';
var SHELL=['./','index.html','manifest.webmanifest','icon-192.png','icon-512.png','icon-maskable-512.png'];
var OCR_DIR='vendor/tesseract/';
self.addEventListener('install',function(e){
  e.waitUntil(caches.open(CACHE).then(function(c){return c.addAll(SHELL);}).then(function(){return self.skipWaiting();}));
});
self.addEventListener('activate',function(e){
  e.waitUntil(caches.keys().then(function(keys){return Promise.all(keys.filter(function(k){return k!==CACHE;}).map(function(k){return caches.delete(k);}));}).then(function(){return self.clients.claim();}));
});
/* ملفات محرك القراءة (OCR) كبيرة، فتُحمَّل في الخلفية بعد فتح التطبيق، ولا تؤخر التثبيت */
function precacheOcr(){
  return caches.open(CACHE).then(function(c){
    return fetch(OCR_DIR+'files.json',{cache:'no-store'}).then(function(r){return r.ok?r.json():[];}).catch(function(){return [];})
      .then(function(list){return list.reduce(function(p,f){return p.then(function(){return c.match(OCR_DIR+f).then(function(h){return h?null:c.add(OCR_DIR+f).catch(function(){});});});},Promise.resolve());});
  });
}
self.addEventListener('message',function(e){if(e.data==='precache-ocr')e.waitUntil(precacheOcr());});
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
      var net=fetch(req).then(function(res){if(res&&res.ok)c.put('index.html',res.clone());return res;}).catch(function(){return hit;});
      return hit||net;});}));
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
