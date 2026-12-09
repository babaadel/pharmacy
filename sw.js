/* صيدليتي: يعمل بدون إنترنت. يحفظ الصفحة والخطوط عند أول زيارة ثم يشغّلها من الجهاز. */
var CACHE='sayidaliyati-v3';
var SHELL=['./','index.html','manifest.webmanifest','icon-192.png','icon-512.png','icon-maskable-512.png'];
self.addEventListener('install',function(e){
  e.waitUntil(caches.open(CACHE).then(function(c){return c.addAll(SHELL);}).then(function(){return self.skipWaiting();}));
});
self.addEventListener('activate',function(e){
  e.waitUntil(caches.keys().then(function(keys){return Promise.all(keys.filter(function(k){return k!==CACHE;}).map(function(k){return caches.delete(k);}));}).then(function(){return self.clients.claim();}));
});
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
  e.respondWith(swr(req));
});
