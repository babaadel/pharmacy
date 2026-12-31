/* قارئ الفواتير PP-OCRv6 (PaddleOCR، رخصة Apache-2.0) عبر onnxruntime-web (رخصة MIT). يعمل كله على الجهاز بدون إنترنت. */
importScripts('ort.wasm.min.js');
ort.env.wasm.numThreads=self.crossOriginIsolated?Math.min(4,navigator.hardwareConcurrency||1):1;
/* خادم ويندوز لا يعرّف ملفات mjs، فنحمّلها بأنفسنا ونسلّمها للمحرك جاهزة */
function ortFiles(){return get('ort-wasm-simd-threaded.mjs').then(function(b){ort.env.wasm.wasmPaths={mjs:URL.createObjectURL(new Blob([b],{type:'text/javascript'})),wasm:new URL('ort-wasm-simd-threaded.wasm',self.location.href).href};});}
var ready=null;
function get(u,type){return fetch(u).then(function(r){if(!r.ok)throw new Error(u+' '+r.status);return type==='json'?r.json():r.arrayBuffer();});}
function init(){if(ready)return ready;
  ready=Promise.all([get('det.onnx'),get('rec.onnx'),get('keys.json','json'),ortFiles()]).then(function(a){
    var o={executionProviders:['wasm'],graphOptimizationLevel:'all'};
    return ort.InferenceSession.create(a[0],o).then(function(d){return ort.InferenceSession.create(a[1],o).then(function(r){return {det:d,rec:r,keys:[''].concat(a[2],[' '])};});});});
  ready.catch(function(){ready=null;});return ready;}
function mk(w,h){return new OffscreenCanvas(Math.max(1,Math.round(w)),Math.max(1,Math.round(h)));}
function cx(c){return c.getContext('2d',{willReadFrequently:true});}
function rot(c,deg){if(!deg)return c;var s=deg%180,o=mk(s?c.height:c.width,s?c.width:c.height),g=cx(o);g.translate(o.width/2,o.height/2);g.rotate(deg*Math.PI/180);g.drawImage(c,-c.width/2,-c.height/2);return o;}
function hull(p){p.sort(function(a,b){return a[0]-b[0]||a[1]-b[1];});var c=function(o,a,b){return (a[0]-o[0])*(b[1]-o[1])-(a[1]-o[1])*(b[0]-o[0]);},L=[],U=[],i;
  for(i=0;i<p.length;i++){while(L.length>1&&c(L[L.length-2],L[L.length-1],p[i])<=0)L.pop();L.push(p[i]);}
  for(i=p.length-1;i>=0;i--){while(U.length>1&&c(U[U.length-2],U[U.length-1],p[i])<=0)U.pop();U.push(p[i]);}
  L.pop();U.pop();return L.concat(U);}
function minRect(h){var best=null;for(var i=0;i<h.length;i++){var a=h[i],b=h[(i+1)%h.length],l=Math.hypot(b[0]-a[0],b[1]-a[1])||1,ux=(b[0]-a[0])/l,uy=(b[1]-a[1])/l,x0=1e9,x1=-1e9,y0=1e9,y1=-1e9;
    h.forEach(function(p){var u=p[0]*ux+p[1]*uy,v=-p[0]*uy+p[1]*ux;if(u<x0)x0=u;if(u>x1)x1=u;if(v<y0)y0=v;if(v>y1)y1=v;});
    var A=(x1-x0)*(y1-y0);if(!best||A<best.A)best={A:A,cx:(x0+x1)/2*ux-(y0+y1)/2*uy,cy:(x0+x1)/2*uy+(y0+y1)/2*ux,w:x1-x0,h:y1-y0,a:Math.atan2(uy,ux)};}
  if(!best)return null;var P=Math.PI;while(best.a>P/4){best.a-=P/2;var t=best.w;best.w=best.h;best.h=t;}while(best.a<=-P/4){best.a+=P/2;var t2=best.w;best.w=best.h;best.h=t2;}return best;}
/* يحدد أماكن الكلام في الصورة */
function detect(m,c){var k=Math.min(1,1984/Math.max(c.width,c.height));if(Math.min(c.width,c.height)*k<736)k=Math.min(2,736/Math.min(c.width,c.height));
  var W=Math.max(32,Math.round(c.width*k/32)*32),H=Math.max(32,Math.round(c.height*k/32)*32),o=mk(W,H),g=cx(o);g.imageSmoothingQuality='high';g.drawImage(c,0,0,W,H);
  var d=g.getImageData(0,0,W,H).data,n=W*H,f=new Float32Array(3*n),i;for(i=0;i<n;i++){f[i]=d[i*4+2]/127.5-1;f[n+i]=d[i*4+1]/127.5-1;f[2*n+i]=d[i*4]/127.5-1;}
  return m.det.run({x:new ort.Tensor('float32',f,[1,3,H,W])}).then(function(r){var p=r[m.det.outputNames[0]].data,M=new Uint8Array(n),st=new Int32Array(n),out=[],s;
    for(i=0;i<n;i++)M[i]=p[i]>0.3?1:0;
    for(s=0;s<n;s++)if(M[s]===1){var sp=0,cnt=0,sum=0,ed=[];st[sp++]=s;M[s]=2;while(sp){var q=st[--sp],x=q%W,y=(q-x)/W,e=false;cnt++;sum+=p[q];
        for(var dy=-1;dy<2;dy++)for(var dx=-1;dx<2;dx++){if(!dx&&!dy)continue;var X=x+dx,Y=y+dy;if(X<0||Y<0||X>=W||Y>=H){e=true;continue;}var z=Y*W+X;if(!M[z])e=true;else if(M[z]===1){M[z]=2;st[sp++]=z;}}
        if(e)ed.push([x,y]);}
      if(cnt<12||sum/cnt<0.5)continue;var b=minRect(hull(ed));if(!b)continue;b.w+=1;b.h+=1;if(Math.min(b.w,b.h)<3)continue;
      var un=b.w*b.h*1.6/(2*(b.w+b.h));b.w+=2*un;b.h+=2*un;var sx=c.width/W,sy=c.height/H;out.push({cx:(b.cx+.5)*sx,cy:(b.cy+.5)*sy,w:b.w*sx,h:b.h*sy,a:b.a,s:sum/cnt});}
    return out;});}
/* يقرأ دفعة من القصاصات المتقاربة في الطول */
function recBatch(m,c,bs,flip){var mw=0;bs.forEach(function(b){mw=Math.max(mw,48*b.w/b.h);});var W=Math.max(48,Math.min(1600,Math.ceil(mw/8)*8)),n=bs.length,f=new Float32Array(n*3*48*W),o=mk(W,48),g=cx(o);g.imageSmoothingQuality='high';
  bs.forEach(function(b,q){var w=Math.min(W,Math.max(8,Math.round(48*b.w/b.h)));g.setTransform(1,0,0,1,0,0);g.fillStyle='#808080';g.fillRect(0,0,W,48);g.save();g.beginPath();g.rect(0,0,w,48);g.clip();g.translate(w/2,24);if(flip)g.rotate(Math.PI);g.scale(w/b.w,48/b.h);g.rotate(-b.a);g.drawImage(c,-b.cx,-b.cy);g.restore();
    var d=g.getImageData(0,0,W,48).data,P=48*W,B=q*3*P;for(var y=0;y<48;y++)for(var x=0;x<w;x++){var i=y*W+x;f[B+i]=d[i*4+2]/127.5-1;f[B+P+i]=d[i*4+1]/127.5-1;f[B+2*P+i]=d[i*4]/127.5-1;}});
  return m.rec.run({x:new ort.Tensor('float32',f,[n,3,48,W])}).then(function(r){var t=r[m.rec.outputNames[0]],T=t.dims[1],C=t.dims[2],D=t.data;
    return bs.map(function(b,q){var s='',sc=0,k=0,last=0;for(var i=0;i<T;i++){var o0=(q*T+i)*C,bi=0,bv=-1;for(var j=0;j<C;j++){var v=D[o0+j];if(v>bv){bv=v;bi=j;}}if(bi&&bi!==last){s+=m.keys[bi]||'';sc+=bv;k++;}last=bi;}return {t:s,s:k?sc/k:0};});});}
function recAll(m,c,bs,flip,onp){var idx=bs.map(function(_,i){return i;}).sort(function(a,b){return bs[a].w/bs[a].h-bs[b].w/bs[b].h;}),out=[],i=0;
  var step=function(){if(i>=idx.length)return Promise.resolve(out);var g=idx.slice(i,i+6);return recBatch(m,c,g.map(function(k){return bs[k];}),flip).then(function(r){r.forEach(function(x,q){out[g[q]]=x;});i+=g.length;if(onp)onp(i/idx.length);return step();});};return step();}
function read(bmp,id){var t0=performance.now(),k=Math.min(1,2600/Math.max(bmp.width,bmp.height)),c=mk(bmp.width*k,bmp.height*k),g=cx(c);g.imageSmoothingQuality='high';g.fillStyle='#fff';g.fillRect(0,0,c.width,c.height);g.drawImage(bmp,0,0,c.width,c.height);
  var deg=0,prog=function(p){postMessage({id:id,p:p});};
  return init().then(function(m){prog(.05);return detect(m,c).then(function(bs){
      var tall=bs.filter(function(b){return b.h>b.w*1.5;}).length,wide=bs.filter(function(b){return b.w>b.h*1.5;}).length;
      if(tall>wide){deg=90;c=rot(c,90);return detect(m,c);}return bs;})
    .then(function(bs){prog(.25);var top=bs.slice().sort(function(a,b){return b.w/b.h-a.w/a.h;}).slice(0,8),av=function(r){return r.reduce(function(t,x){return t+x.s*Math.min(12,x.t.length);},0);};
      return recAll(m,c,top,false).then(function(a){return recAll(m,c,top,true).then(function(b){if(av(b)>av(a)*1.1){deg+=180;c=rot(c,180);return detect(m,c);}return bs;});});})
    .then(function(bs){prog(.35);return recAll(m,c,bs,false,function(p){prog(.35+.65*p);}).then(function(r){return {deg:deg%360,w:c.width,h:c.height,ms:Math.round(performance.now()-t0),boxes:bs.map(function(b,i){return {t:r[i].t.trim(),s:r[i].s,cx:b.cx,cy:b.cy,w:b.w,h:b.h,a:b.a};}).filter(function(b){return b.t&&b.s>=.5;})};});});});}
var chain=Promise.resolve();
onmessage=function(e){var d=e.data;chain=chain.then(function(){return (d.warm?init().then(function(){return {warm:true};}):read(d.bmp,d.id)).then(function(r){postMessage({id:d.id,r:r});},function(x){postMessage({id:d.id,e:String(x&&x.message||x)});});});};
