'use strict';
/* ============================================================
   خادم «صيدليتي» المحلي — بلا أي مكتبات خارجية (Node.js فقط)
   - يقدّم البرنامج على  http://localhost:PORT
   - يربط الهاتف بالحاسوب عبر الواي فاي المحلي (صفحة كاميرا بلا تثبيت)
   - يختار الطابعة قبل الطباعة (وصل الزبون / الفاتورة الكبيرة)
   - يحفظ نسخاً احتياطية من البيانات في ملفات داخل مجلد data
   ============================================================ */
const http = require('http'), fs = require('fs'), path = require('path'), os = require('os'),
  crypto = require('crypto'), cp = require('child_process');

const ROOT = __dirname;
const APP = process.env.PHARM_APP || path.join(ROOT, 'app');
const DATA = process.env.PHARM_DATA || path.join(ROOT, 'data');
const PORT = +(process.env.PORT || process.argv[2] || 8765);
const VERSION = '1.0.0';
const WIN = process.platform === 'win32';
const NO_OPEN = process.argv.includes('--no-open') || !!process.env.PHARM_NO_OPEN;

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json', '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8', '.ico': 'image/x-icon', '.traineddata': 'application/octet-stream'
};

['', 'backups', 'inbox', 'invoices'].forEach(d => { try { fs.mkdirSync(path.join(DATA, d), { recursive: true }); } catch (e) {} });

/* ---------- أدوات ---------- */
const LOCAL_ADDR = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
function isLocal(req) {
  if (!LOCAL_ADDR.has(req.socket.remoteAddress)) return false;
  return /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(req.headers.host || '');
}
function send(res, code, body, type, extra) {
  const isObj = body !== null && typeof body === 'object' && !Buffer.isBuffer(body);
  const data = isObj ? JSON.stringify(body) : (body == null ? '' : body);
  const h = Object.assign({
    'Content-Type': type || (isObj ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8'),
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'
  }, extra || {});
  res.writeHead(code, h);
  res.end(data);
}
function readBody(req, max) {
  return new Promise((ok, no) => {
    const ch = []; let n = 0, dead = false;
    req.on('data', c => { if (dead) return; n += c.length; if (n > max) { dead = true; no(Object.assign(new Error('too big'), { status: 413 })); return; } ch.push(c); });
    req.on('end', () => { if (!dead) ok(Buffer.concat(ch)); });
    req.on('error', e => { if (!dead) no(e); });
  });
}
function run(cmd, args, opt) {
  return new Promise(res => {
    try {
      cp.execFile(cmd, args, Object.assign({ timeout: 20000, windowsHide: true, maxBuffer: 8e6 }, opt || {}),
        (e, so, se) => res({ e, so: String(so || ''), se: String(se || '') }));
    } catch (e) { res({ e, so: '', se: '' }); }
  });
}
const now = () => Date.now();

/* ---------- عناوين الشبكة المحلية ---------- */
function lanAddrs() {
  const out = [], ifs = os.networkInterfaces();
  const score = ip => /^192\.168\./.test(ip) ? 3 : /^10\./.test(ip) ? 2 : /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ? 1 : 0;
  Object.keys(ifs).forEach(name => {
    if (/vmware|virtualbox|vbox|vethernet|hyper-v|wsl|docker|loopback|bluetooth|tailscale|zerotier|vpn|tap-|tun/i.test(name)) return;
    (ifs[name] || []).forEach(a => {
      if (a.family !== 'IPv4' || a.internal || /^169\.254\./.test(a.address)) return;
      out.push({ ip: a.address, name });
    });
  });
  out.sort((a, b) => score(b.ip) - score(a.ip));
  return out;
}

/* ---------- الطابعات ---------- */
async function listPrinters() {
  if (process.env.PHARM_PRINTERS) return JSON.parse(process.env.PHARM_PRINTERS);
  if (WIN) {
    const r = await run('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
      '[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-CimInstance Win32_Printer | Select-Object Name,Default | ConvertTo-Json -Compress']);
    try {
      let j = JSON.parse(r.so.trim());
      if (!Array.isArray(j)) j = [j];
      return j.filter(p => p && p.Name).map(p => ({ name: p.Name, def: !!p.Default }));
    } catch (e) { /* ننتقل إلى wmic */ }
    const w = await run('wmic', ['printer', 'get', 'Name,Default', '/format:csv']);
    const out = [];
    w.so.split(/\r?\n/).forEach(line => {
      const p = line.split(','); if (p.length < 3 || /^Node$/i.test(p[0].trim()) || !p[0].trim()) return;
      out.push({ name: p.slice(2).join(',').trim(), def: /true/i.test(p[1]) });
    });
    return out;
  }
  const a = await run('lpstat', ['-e']), d = await run('lpstat', ['-d']);
  const def = (d.so.match(/:\s*(.+)\s*$/m) || [])[1];
  return a.so.split(/\r?\n/).map(s => s.trim()).filter(Boolean).map(n => ({ name: n, def: n === (def || '').trim() }));
}
async function setDefaultPrinter(name) {
  const list = await listPrinters();
  if (!list.some(p => p.name === name)) return { ok: false, error: 'not_found' };
  if (list.some(p => p.name === name && p.def)) return { ok: true, def: name, already: true };
  if (process.env.PHARM_PRINTERS) { process.env.PHARM_DEFAULT = name; return { ok: true, def: name, fake: true }; }
  if (WIN) {
    let r = await run('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
      '$p=Get-CimInstance Win32_Printer | Where-Object { $_.Name -eq $env:PNAME }; if($p){ $x=Invoke-CimMethod -InputObject $p -MethodName SetDefaultPrinter; exit [int]$x.ReturnValue } else { exit 99 }'],
      { env: Object.assign({}, process.env, { PNAME: name }) });
    if (r.e) r = await run('rundll32', ['printui.dll,PrintUIEntry', '/y', '/n', name]);
  } else {
    await run('lpoptions', ['-d', name]);
  }
  const after = await listPrinters();
  const ok = after.some(p => p.name === name && p.def);
  return { ok, def: (after.find(p => p.def) || {}).name || '' };
}

/* توجيه المستند إلى طابعته: نجعلها الافتراضية لحظة الطباعة ثم نعيد الأصلية بعد ثوانٍ */
let origDefault = null, restoreTimer = null;
const routeLog = [];
async function routePrinter(name) {
  const list = await listPrinters();
  if (origDefault === null) origDefault = (list.find(p => p.def) || {}).name || '';
  clearTimeout(restoreTimer);
  const r = await setDefaultPrinter(name);
  routeLog.push({ name, ok: !!r.ok, t: now() });
  restoreTimer = setTimeout(async () => {
    const o = origDefault; origDefault = null;
    if (o) { try { const rr = await setDefaultPrinter(o); routeLog.push({ restore: o, ok: !!rr.ok, t: now() }); } catch (e) {} }
  }, +process.env.PHARM_RESTORE_MS || 12000);
  return r;
}

/* ---------- فحص الطباعة: حالة النافذة والطابعات والمهام العالقة ليعرف المستخدم لماذا لا تخرج الورقة ---------- */
async function psJson(script) {
  const r = await run('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
    '[Console]::OutputEncoding=[Text.Encoding]::UTF8; ' + script]);
  const t = r.so.trim();
  if (!t) return r.e ? null : [];
  try { const j = JSON.parse(t); return Array.isArray(j) ? j : (j == null ? [] : [j]); } catch (e) { return null; }
}
async function browserProcs() {
  const l = await psJson("Get-CimInstance Win32_Process | Where-Object { $_.Name -in 'chrome.exe','msedge.exe' } | Select-Object ProcessId,Name,CommandLine | ConvertTo-Json -Compress");
  if (l === null) return null;
  const prof = path.join(DATA, 'browser').toLowerCase();
  return l.filter(p => p && p.CommandLine).map(p => {
    const c = String(p.CommandLine);
    return { pid: +p.ProcessId, name: String(p.Name || ''), main: !/--type=/.test(c), ours: c.toLowerCase().indexOf(prof) >= 0, kiosk: /--kiosk-printing/.test(c) };
  }).filter(p => p.ours);
}
async function printDiag() {
  if (process.env.PHARM_DIAG) return JSON.parse(process.env.PHARM_DIAG);
  const d = { ok: true, win: WIN, procs: [], printers: [], jobs: [], route: routeLog.slice(-6), err: [] };
  if (!WIN) return d;
  const pr = await browserProcs();
  if (pr === null) d.err.push('procs'); else d.procs = pr.filter(p => p.main).map(p => ({ name: p.name, kiosk: p.kiosk }));
  const pl = await psJson('Get-CimInstance Win32_Printer | Select-Object Name,Default,PrinterStatus,WorkOffline,DetectedErrorState,PortName,DriverName | ConvertTo-Json -Compress');
  if (pl === null) d.err.push('printers');
  else d.printers = pl.filter(p => p && p.Name).map(p => ({ name: String(p.Name), def: !!p.Default, status: +p.PrinterStatus || 0, offline: !!p.WorkOffline, errState: +p.DetectedErrorState || 0, port: String(p.PortName || ''), drv: String(p.DriverName || '') }));
  const jl = await psJson('Get-CimInstance Win32_PrintJob | Select-Object Name,Document,JobStatus,Status,PagesPrinted,TotalPages | ConvertTo-Json -Compress');
  if (jl === null) d.err.push('jobs');
  else d.jobs = jl.filter(Boolean).map(j => ({ name: String(j.Name || ''), pr: String(j.Name || '').replace(/,\s*\d+\s*$/, ''), doc: String(j.Document || '').slice(0, 60), st: String(j.JobStatus || j.Status || ''), pg: (+j.PagesPrinted || 0) + '/' + (+j.TotalPages || 0) }));
  return d;
}
async function clearPrintJobs() {
  if (process.env.PHARM_DIAG || !WIN) return { ok: true, fake: true };
  const r = await run('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
    'Get-CimInstance Win32_PrintJob | ForEach-Object { Invoke-CimMethod -InputObject $_ -MethodName Delete | Out-Null }']);
  const j = await psJson('Get-CimInstance Win32_PrintJob | Select-Object Name | ConvertTo-Json -Compress');
  return { ok: !r.e, left: j ? j.length : -1 };
}
/* عدّادات طوابير الطباعة في ويندوز (مهام منتهية، صفحات، أخطاء): الفرق قبل الطباعة وبعدها يُظهر أين ذهبت المهمة */
let fakeCtr = 0;
async function printCounters() {
  if (process.env.PHARM_DIAG) {
    fakeCtr++;
    const mode = process.env.PHARM_FAKE_WATCH || 'ok', late = fakeCtr % 2 === 0 ? 1 : 0;
    const ep = { name: 'EPSON TM-T20II Receipt5', jobs: 10, pages: 10, queued: 0, err: 0, notready: 0, paper: 0 };
    const cn = { name: 'Canon LBP6030/6040/6018L', jobs: 3, pages: 3, queued: 8, err: 0, notready: 0, paper: 0 };
    if (mode === 'ok') { ep.jobs += late; ep.pages += late; }
    if (mode === 'wrong') { cn.jobs += late; cn.pages += late; }
    if (mode === 'err') { ep.jobs += late; ep.err += late; }
    return { ok: true, q: [ep, cn] };
  }
  if (!WIN) return { ok: true, q: [] };
  const l = await psJson("Get-CimInstance Win32_PerfFormattedData_Spooler_PrintQueue | Where-Object { $_.Name -ne '_Total' } | Select-Object Name,TotalJobsPrinted,TotalPagesPrinted,Jobs,JobErrors,NotReadyErrors,OutOfPaperErrors | ConvertTo-Json -Compress");
  if (l === null) return { ok: false, q: [] };
  return { ok: true, q: l.filter(x => x && x.Name).map(x => ({ name: String(x.Name), jobs: +x.TotalJobsPrinted || 0, pages: +x.TotalPagesPrinted || 0, queued: +x.Jobs || 0, err: +x.JobErrors || 0, notready: +x.NotReadyErrors || 0, paper: +x.OutOfPaperErrors || 0 })) };
}
/* صفحة اختبار ويندوز لطابعة بعينها: تفصل بين عطل الطابعة/التعريف وعطل البرنامج */
async function winTestPage(name) {
  name = String(name || '').slice(0, 200);
  if (!name) return { ok: false };
  if (process.env.PHARM_DIAG || !WIN) return { ok: true, fake: true, name };
  const env = Object.assign({}, process.env, { PHARM_PN: name });
  let r = await run('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
    "$n=$env:PHARM_PN; $p=Get-CimInstance Win32_Printer | Where-Object { $_.Name -eq $n } | Select-Object -First 1; if(-not $p){ exit 3 }; $r=Invoke-CimMethod -InputObject $p -MethodName PrintTestPage; if($r.ReturnValue -ne 0){ exit 4 }"], { env });
  if (r.e) r = await run('rundll32', ['printui.dll,PrintUIEntry', '/k', '/n', name]);
  return { ok: !r.e, name };
}
/* إعادة فتح نافذة البرنامج بالطباعة الصامتة: تُنهى كل عمليات المتصفح الخاصة بملف البرنامج ثم تُفتح من جديد */
async function relaunchApp() {
  if (WIN && !process.env.PHARM_DIAG) {
    const pr = await psJson("Get-CimInstance Win32_Process | Where-Object { $_.Name -in 'chrome.exe','msedge.exe' } | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress");
    const prof = path.join(DATA, 'browser').toLowerCase();
    (pr || []).filter(p => p && p.CommandLine && String(p.CommandLine).toLowerCase().indexOf(prof) >= 0).forEach(p => { run('taskkill', ['/PID', String(p.ProcessId), '/F', '/T']); });
    await new Promise(r => setTimeout(r, 1800));
  }
  openApp();
}

/* ---------- جلسات الهاتف ---------- */
const sessions = new Map();
function newSession() {
  const s = { token: crypto.randomBytes(9).toString('base64url'), created: now(), lastSeen: 0, items: [], nextId: 1, waiters: [] };
  sessions.set(s.token, s);
  return s;
}
function currentSession(fresh) {
  let cur = null;
  sessions.forEach(s => { if (!cur || s.created > cur.created) cur = s; });
  if (!cur || fresh || now() - cur.created > 24 * 3600e3) cur = newSession();
  return cur;
}
const online = s => now() - s.lastSeen < 12000;
function meta(it) { return { id: it.id, kind: it.kind, name: it.name || '', size: it.size || 0, ts: it.ts }; }
function pushItem(s, it) {
  it.id = s.nextId++; it.ts = now(); s.items.push(it);
  if (s.items.length > 60) s.items.splice(0, s.items.length - 60);
  flush(s);
  return it;
}
function flush(s) {
  const w = s.waiters.splice(0);
  w.forEach(x => { clearTimeout(x.timer); send(x.res, 200, { ok: true, items: s.items.filter(i => i.id > x.after).map(meta), online: online(s) }); });
}
function pcName() { try { return os.hostname(); } catch (e) { return ''; } }

/* ---------- صفحة الهاتف ---------- */
const PHONE_PAGE = `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1">
<meta name="theme-color" content="#0F393B"><title>صيدليتي — كاميرا الفاتورة</title>
<style>
*{box-sizing:border-box}body{margin:0;font:16px/1.5 system-ui,-apple-system,"Segoe UI",Tahoma,sans-serif;background:#F1F5F4;color:#10282A;padding:18px 16px 40px;max-width:520px;margin:auto}
h1{font-size:22px;margin:4px 0 2px}p.s{margin:0 0 14px;color:#4B6567;font-size:14px}
#st{display:flex;align-items:center;gap:8px;background:#fff;border:1px solid #D5E1DF;border-radius:14px;padding:11px 14px;font-weight:600;font-size:15px;margin-bottom:14px}
#st i{width:11px;height:11px;border-radius:50%;background:#bbb;flex:none}#st.ok i{background:#1FA97A}#st.bad i{background:#D0382E}
.btn{display:flex;align-items:center;justify-content:center;gap:10px;width:100%;min-height:68px;border-radius:18px;border:0;font:700 19px inherit;cursor:pointer;margin-bottom:10px;text-align:center}
.pri{background:#F0AB3D;color:#2A1B00}.sec{background:#fff;border:1.5px solid #B9CCCA;color:#0F393B;min-height:54px;font-size:16px}
.fin{background:#0C6B63;color:#fff}.btn[disabled]{opacity:.45}
input[type=file]{display:none}
#list{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin:14px 0}
.th{position:relative;border-radius:12px;overflow:hidden;background:#dfe8e6;aspect-ratio:3/4}
.th img{width:100%;height:100%;object-fit:cover;display:block}
.th b{position:absolute;inset:auto 0 0 0;padding:3px 6px;font-size:12px;text-align:center;background:rgba(15,57,59,.82);color:#fff}
.th.ok b{background:rgba(31,169,122,.92)}.th.err b{background:rgba(208,56,46,.94)}
.hint{font-size:13.5px;color:#4B6567;background:#fff;border-radius:12px;padding:10px 12px;margin-top:12px}
.fr{color:#6b8280;font-size:12.5px;display:block;font-weight:400}
</style></head><body>
<h1>صيدليتي <span class="fr" style="display:inline">· Pharmacie</span></h1>
<p class="s">صوّر فاتورة المورد وستظهر فوراً على شاشة الحاسوب.<span class="fr">Photographiez la facture : elle apparaît sur l'ordinateur.</span></p>
<div id="st"><i></i><span id="stt">جارٍ الاتصال بالحاسوب…</span></div>
<label class="btn pri"><input id="cam" type="file" accept="image/*" capture="environment">📷 التقط صورة الفاتورة<span class="fr" style="color:#5a3d00">Prendre une photo</span></label>
<label class="btn sec"><input id="gal" type="file" accept="image/*" multiple>🖼 اختر من المعرض · Galerie</label>
<div id="list"></div>
<button class="btn fin" id="done" disabled>✅ انتهيت — اقرأ الفاتورة على الحاسوب<span class="fr" style="color:#bfe">Terminé — lire la facture</span></button>
<div class="hint">• ضع الفاتورة على سطح مستوٍ وبإضاءة جيدة، واجعل كل أسطرها داخل الصورة.<br>• إن كانت الفاتورة أكثر من صفحة فصوّر كل صفحة ثم اضغط «انتهيت».<br>• يجب أن يكون الهاتف على نفس شبكة الواي فاي التي يتصل بها الحاسوب.</div>
<script>
(function(){
var T=location.pathname.split('/').pop(),B='/api/phone/'+T,sent=0,busy=0;
var $=function(i){return document.getElementById(i);};
function status(ok,t){var s=$('st');s.className=ok?'ok':'bad';$('stt').textContent=t;}
function hello(){var x=new XMLHttpRequest();x.open('GET',B+'/hello?pc=1');x.timeout=6000;
 x.onload=function(){if(x.status===200){try{var j=JSON.parse(x.responseText);status(true,'متصل بالحاسوب'+(j.pc?' ('+j.pc+')':'')+' ✓');}catch(e){status(true,'متصل ✓');}}else status(false,'الرابط منتهي — أعد مسح رمز QR من الحاسوب');};
 x.onerror=x.ontimeout=function(){status(false,'لا يوجد اتصال بالحاسوب — تأكد من الواي فاي');};x.send();}
hello();setInterval(hello,4000);
function load(file){return new Promise(function(ok,no){
 if(window.createImageBitmap){createImageBitmap(file,{imageOrientation:'from-image'}).then(ok,function(){fb();});}else fb();
 function fb(){var im=new Image();im.onload=function(){ok(im);};im.onerror=no;im.src=URL.createObjectURL(file);}});}
function shrink(file){return load(file).then(function(b){var w=b.width||b.naturalWidth,h=b.height||b.naturalHeight,k=Math.min(1,2600/Math.max(w,h)),c=document.createElement('canvas');
 c.width=Math.round(w*k);c.height=Math.round(h*k);c.getContext('2d').drawImage(b,0,0,c.width,c.height);
 return new Promise(function(ok){c.toBlob(function(bl){ok({blob:bl,url:c.toDataURL('image/jpeg',.3)});},'image/jpeg',.88);});});}
function upload(blob,name,cell){return new Promise(function(ok,no){var x=new XMLHttpRequest();x.open('POST',B+'/upload?name='+encodeURIComponent(name));x.setRequestHeader('Content-Type',blob.type||'image/jpeg');
 x.upload.onprogress=function(e){if(e.lengthComputable)cell.querySelector('b').textContent=Math.round(e.loaded/e.total*100)+'%';};
 x.onload=function(){x.status===200?ok():no();};x.onerror=x.ontimeout=no;x.timeout=60000;x.send(blob);});}
var OKT={'image/jpeg':1,'image/png':1,'image/webp':1};
async function handle(files){
 for(var i=0;i<files.length;i++){var f=files[i],cell=document.createElement('div');cell.className='th';cell.innerHTML='<img><b>…</b>';$('list').appendChild(cell);
  try{var blob=f,turl;
   if(!(OKT[f.type]&&f.size<=14*1048576)){var r=await shrink(f);blob=r.blob;}
   cell.querySelector('img').src=URL.createObjectURL(blob);busy++;
   await upload(blob,'p'+(++sent)+'.jpg',cell);cell.classList.add('ok');cell.querySelector('b').textContent='تم ✓';$('done').disabled=false;}
  catch(e){cell.classList.add('err');cell.querySelector('b').textContent='فشل — أعد الالتقاط';}
  busy--;}}
['cam','gal'].forEach(function(id){$(id).addEventListener('change',function(){var fs=Array.prototype.slice.call(this.files||[]);this.value='';if(fs.length)handle(fs);});});
$('done').addEventListener('click',function(){var b=this;b.disabled=true;var x=new XMLHttpRequest();x.open('POST',B+'/done');
 x.onload=function(){b.innerHTML='تم الإرسال للحاسوب ✓<span class="fr" style="color:#bfe">Envoyé</span>';setTimeout(function(){$('list').innerHTML='';b.innerHTML='✅ انتهيت — اقرأ الفاتورة على الحاسوب<span class="fr" style="color:#bfe">Terminé — lire la facture</span>';},2500);};
 x.onerror=function(){b.disabled=false;};x.send('1');});
})();
</script></body></html>`;

/* ---------- تحديث البرنامج من الإنترنت ----------
   يجلب version.json من موقع النسخة (GitHub Pages)، ويحمّل الملفات المتغيّرة فقط، ويتحقق من حجمها وبصمتها (sha256)،
   ثم يستبدلها بعد أخذ نسخة احتياطية. لا يمسّ بيانات الصيدلية أبداً (هي في data\browser). */
const UPD_BASE = (process.env.PHARM_UPDATE_URL || 'https://babaadel.github.io/pharmacy/win/').replace(/\/?$/, '/');
const UPD_OK_PATH = /^(index\.html|server\.js|icon-(192|512)\.png|vendor\/[A-Za-z0-9_.\-\/]+)$/;
const UPD = { busy: false };
const BOOT = crypto.randomBytes(5).toString('hex');
(function () { const u = new URL(UPD_BASE); if (u.protocol !== 'https:' && !(u.protocol === 'http:' && /^(localhost|127\.0\.0\.1)$/.test(u.hostname))) { console.log('  Bad update address - updates disabled.'); UPD.off = true; } })();
const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');
function localVersion() {
  try { const j = JSON.parse(fs.readFileSync(path.join(APP, 'version.json'), 'utf8')); return { ver: String(j.ver || ''), n: +j.n || 0 }; }
  catch (e) { return { ver: 'dev', n: 0 }; }
}
async function fetchBuf(url, max, ms) {
  if (typeof fetch !== 'function') throw new Error('node_old');
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { signal: ctl.signal, cache: 'no-store' });
    if (!r.ok) throw new Error('http_' + r.status);
    const b = Buffer.from(await r.arrayBuffer());
    if (b.length > max) throw new Error('too_big');
    return b;
  } catch (e) { throw new Error(e && e.name === 'AbortError' ? 'timeout' : String((e && e.message) || e)); }
  finally { clearTimeout(t); }
}
function destOf(p) { return p === 'server.js' ? path.join(ROOT, 'server.js') : path.join(APP, p); }
async function updCheck() {
  if (UPD.off) throw new Error('offline:disabled');
  const cur = localVersion(), murl = new URL('version.json', UPD_BASE);
  murl.searchParams.set('t', String(now()));
  let man;
  try { man = JSON.parse((await fetchBuf(murl.href, 2e6, 15000)).toString('utf8')); } catch (e) { throw new Error('offline:' + e.message); }
  if (!man || typeof man.ver !== 'string' || !Array.isArray(man.files) || !man.files.length || man.files.length > 600) throw new Error('bad_manifest');
  const need = []; let bytes = 0;
  for (const f of man.files) {
    if (!f || !UPD_OK_PATH.test(String(f.p || '')) || String(f.p).includes('..') || !/^[0-9a-f]{64}$/.test(String(f.h || '')) || !(f.s >= 0 && f.s <= 60e6) || typeof f.u !== 'string') throw new Error('bad_manifest');
    const url = new URL(f.u, new URL('version.json', UPD_BASE));
    if (url.origin !== new URL(UPD_BASE).origin) throw new Error('bad_manifest');
    url.searchParams.set('v', f.h.slice(0, 12));
    f._url = url.href;
    let same = false;
    try { same = sha256(fs.readFileSync(destOf(f.p))) === f.h; } catch (e) {}
    if (!same) { need.push(f); bytes += f.s; }
  }
  const available = need.length > 0 && (+man.n || 0) > cur.n;
  return { cur, man, need, bytes, available };
}
async function updApply() {
  if (UPD.busy) throw new Error('busy');
  UPD.busy = true;
  try {
    const { cur, man, need, available } = await updCheck();
    if (!available) return { ok: true, updated: false, ver: cur.ver };
    const udir = path.join(DATA, 'update'), stage = path.join(udir, 'stage');
    fs.rmSync(stage, { recursive: true, force: true }); fs.mkdirSync(stage, { recursive: true });
    for (const f of need) {
      const buf = await fetchBuf(f._url, 61e6, 180000);
      if (buf.length !== f.s || sha256(buf) !== f.h) throw new Error('bad_file:' + f.p);
      const dst = path.join(stage, f.p); fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.writeFileSync(dst, buf);
    }
    const srv = need.find(f => f.p === 'server.js');
    if (srv) { const r = await run(process.execPath, ['--check', path.join(stage, 'server.js')], { timeout: 30000 }); if (r.e) throw new Error('bad_server'); }
    const bk = path.join(udir, 'backup-' + String(cur.ver).replace(/[^\w.\-]/g, '_'));
    fs.rmSync(bk, { recursive: true, force: true });
    for (const f of need) { try { const src = destOf(f.p); if (fs.existsSync(src)) { const d2 = path.join(bk, f.p); fs.mkdirSync(path.dirname(d2), { recursive: true }); fs.copyFileSync(src, d2); } } catch (e) {} }
    if (srv) { try { fs.copyFileSync(path.join(ROOT, 'server.js'), path.join(ROOT, 'server.prev.js')); fs.writeFileSync(path.join(udir, 'pending'), man.ver); } catch (e) {} }
    for (const f of need) {
      const dst = destOf(f.p), tmp = dst + '.new';
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(path.join(stage, f.p), tmp);
      try { fs.renameSync(tmp, dst); } catch (e) { fs.copyFileSync(tmp, dst); try { fs.unlinkSync(tmp); } catch (x) {} }
    }
    const vj = path.join(APP, 'version.json');
    fs.writeFileSync(vj + '.new', JSON.stringify({ ver: man.ver, n: +man.n || 0, notes: man.notes || '' }));
    fs.renameSync(vj + '.new', vj);
    fs.rmSync(stage, { recursive: true, force: true });
    try { fs.readdirSync(udir).filter(x => /^backup-/.test(x)).map(x => ({ x, t: fs.statSync(path.join(udir, x)).mtimeMs })).sort((a, b) => b.t - a.t).slice(3).forEach(o => fs.rmSync(path.join(udir, o.x), { recursive: true, force: true })); } catch (e) {}
    return { ok: true, updated: true, ver: man.ver, restart: !!srv, files: need.length };
  } finally { UPD.busy = false; }
}

/* ---------- نسخة احتياطية على فلاشة ---------- */
const USB_DIR = 'Saydaliyati-backup', USB_NAME = /^backup-[\w-]+\.json$/;
function usbRoots() {
  // for tests only: PHARM_USB_TEST="/some/dir|/other/dir" acts as removable disks T1, T2
  if (process.env.PHARM_USB_TEST) return process.env.PHARM_USB_TEST.split('|').filter(Boolean).map((p, i) => ({ id: 'T' + (i + 1), path: p }));
  if (process.platform !== 'win32') return [];
  const sys = String(process.env.SystemDrive || 'C:').slice(0, 1).toUpperCase(), out = [];
  for (let c = 67; c <= 90; c++) {   // C..Z, the system drive is skipped
    const L = String.fromCharCode(c);
    if (L === sys) continue;
    try { if (fs.existsSync(L + ':\\')) out.push({ id: L, path: L + ':\\' }); } catch (e) {}
  }
  return out;
}
const INV_IMG = /^inv-\d+-[0-9a-f]{6}\.jpg$/;
function usbRoot(id) { id = String(id || ''); return usbRoots().find(r => r.id === id) || null; }

/* ---------- المسارات ---------- */
async function api(req, res, u) {
  const p = u.pathname, m = req.method, local = isLocal(req);
  let mt;

  /* --- صفحة الهاتف وواجهاته: مسموحة من الشبكة بشرط الرمز --- */
  if ((mt = p.match(/^\/api\/phone\/([\w-]{8,})\/(hello|upload|done)$/))) {
    const s = sessions.get(mt[1]);
    if (!s) return send(res, 404, { ok: false, error: 'expired' });
    const wasOn = online(s);
    s.lastSeen = now();
    if (mt[2] === 'hello') { if (!wasOn) flush(s); return send(res, 200, { ok: true, pc: pcName() }); }
    if (m !== 'POST') return send(res, 405, { ok: false });
    if (mt[2] === 'done') { pushItem(s, { kind: 'done' }); return send(res, 200, { ok: true }); }
    const body = await readBody(req, 25 * 1024 * 1024);
    if (body.length < 500) return send(res, 400, { ok: false, error: 'empty' });
    const name = (u.searchParams.get('name') || 'p.jpg').replace(/[^\w.\-]/g, '_').slice(0, 40);
    const ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    const type = ['image/jpeg', 'image/png', 'image/webp'].includes(ct) ? ct : 'image/jpeg';
    const it = pushItem(s, { kind: 'img', name, size: body.length, buf: body, type });
    try {
      const d = new Date(), z = n => String(n).padStart(2, '0');
      fs.writeFileSync(path.join(DATA, 'inbox', `${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}-${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}-${it.id}.jpg`), body);
    } catch (e) { /* الحفظ للتشخيص فقط */ }
    return send(res, 200, { ok: true, id: it.id });
  }

  /* --- كل ما يلي للحاسوب نفسه فقط --- */
  if (!local) return send(res, 403, { ok: false, error: 'local_only' });

  if (p === '/api/ping') return send(res, 200, { ok: true, app: 'sayidaliyati-server', version: VERSION, appVer: localVersion().ver, boot: BOOT, platform: process.platform, pc: pcName(), port: PORT });
  if (p === '/api/update/check' && m === 'GET') {
    try {
      const r = await updCheck();
      return send(res, 200, { ok: true, cur: r.cur, latest: { ver: r.man.ver, n: +r.man.n || 0, notes: String(r.man.notes || '').slice(0, 600), notesFr: String(r.man.notesFr || '').slice(0, 600) }, available: r.available, files: r.need.length, bytes: r.bytes });
    } catch (e) { const s = String(e.message || e); return send(res, 200, { ok: false, error: /^offline/.test(s) ? 'offline' : s, cur: localVersion() }); }
  }
  if (p === '/api/update/apply' && m === 'POST') {
    if (req.headers['x-sayd'] !== '1') return send(res, 403, { ok: false, error: 'header' });
    try {
      const r = await updApply();
      send(res, 200, r);
      if (r.restart) setTimeout(() => process.exit(75), 700);
      return;
    } catch (e) { return send(res, 200, { ok: false, error: String(e.message || e) }); }
  }
  /* --- نسخة احتياطية على فلاشة أو قرص آخر (كل المسارات محلية فقط) --- */
  if (p === '/api/usb/drives' && m === 'GET') return send(res, 200, { ok: true, drives: usbRoots().map(r => ({ id: r.id })) });
  if (p === '/api/usb/backup' && m === 'POST') {
    if (req.headers['x-sayidaliyati'] !== '1') return send(res, 403, { ok: false, error: 'forbidden' });
    const body = await readBody(req, 120 * 1024 * 1024);
    let j; try { j = JSON.parse(body.toString('utf8')); } catch (e) { return send(res, 400, { ok: false, error: 'json' }); }
    const r = usbRoot(j && j.drive);
    if (!r) return send(res, 200, { ok: false, error: 'drive not found' });
    if (!j.data || typeof j.data !== 'object' || !Array.isArray(j.data.meds)) return send(res, 400, { ok: false, error: 'shape' });
    try {
      const dir = path.join(r.path, USB_DIR), d = new Date(), z = n => String(n).padStart(2, '0');
      fs.mkdirSync(dir, { recursive: true });
      const name = `backup-${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}_${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}.json`, f = path.join(dir, name), txt = JSON.stringify(j.data);
      fs.writeFileSync(f, txt);
      if (fs.statSync(f).size !== Buffer.byteLength(txt)) throw new Error('write check failed');
      try { fs.readdirSync(dir).filter(x => USB_NAME.test(x)).sort().slice(0, -30).forEach(x => fs.unlinkSync(path.join(dir, x))); } catch (e) {}
      return send(res, 200, { ok: true, name, path: f, bytes: Buffer.byteLength(txt) });
    } catch (e) { return send(res, 200, { ok: false, error: String(e.message || e).slice(0, 160) }); }
  }
  if (p === '/api/usb/list' && m === 'GET') {
    const r = usbRoot(u.searchParams.get('drive'));
    if (!r) return send(res, 200, { ok: false, files: [] });
    let files = [];
    try {
      const dir = path.join(r.path, USB_DIR);
      files = fs.readdirSync(dir).filter(x => USB_NAME.test(x)).map(x => { const st = fs.statSync(path.join(dir, x)); return { name: x, size: st.size, at: Math.floor(st.mtimeMs) }; }).sort((a, b) => b.at - a.at).slice(0, 50);
    } catch (e) {}
    return send(res, 200, { ok: true, files });
  }
  if (p === '/api/usb/read' && m === 'GET') {
    const r = usbRoot(u.searchParams.get('drive')), name = String(u.searchParams.get('name') || '');
    if (!r || !USB_NAME.test(name)) return send(res, 404, { ok: false, error: 'not_found' });
    const f = path.join(r.path, USB_DIR, name);
    if (!fs.existsSync(f)) return send(res, 404, { ok: false, error: 'not_found' });
    return send(res, 200, fs.readFileSync(f), 'application/json; charset=utf-8');
  }
  /* --- صور فواتير الموردين (تُحفظ في data\invoices) --- */
  if (p === '/api/invoice-img' && m === 'POST') {
    if (req.headers['x-sayidaliyati'] !== '1') return send(res, 403, { ok: false, error: 'forbidden' });
    let body;
    try { body = await readBody(req, 8 * 1024 * 1024); } catch (e) { return send(res, 413, { ok: false, error: 'too_big' }); }
    if (body.length < 1000 || !(body[0] === 0xFF && body[1] === 0xD8 && body[2] === 0xFF)) return send(res, 400, { ok: false, error: 'not_jpeg' });
    const name = 'inv-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex') + '.jpg';
    try {
      fs.mkdirSync(path.join(DATA, 'invoices'), { recursive: true });
      const f = path.join(DATA, 'invoices', name);
      fs.writeFileSync(f, body);
      if (fs.statSync(f).size !== body.length) throw new Error('write check failed');
    } catch (e) { return send(res, 200, { ok: false, error: 'write_failed' }); }
    return send(res, 200, { ok: true, name });
  }
  if (p === '/api/invoice-img' && m === 'GET') {
    const name = String(u.searchParams.get('name') || '');
    if (!INV_IMG.test(name)) return send(res, 404, { ok: false, error: 'not_found' });
    const f = path.join(DATA, 'invoices', name);
    if (!fs.existsSync(f)) return send(res, 404, { ok: false, error: 'not_found' });
    return send(res, 200, fs.readFileSync(f), 'image/jpeg', { 'Cache-Control': 'private, max-age=31536000' });
  }
  if (p === '/api/usb/imgs' && m === 'POST') {
    // نسخ صور الفواتير الناقصة من الفلاشة وإليها (dir=to: من الجهاز إلى الفلاشة، dir=from: من الفلاشة إلى الجهاز)
    if (req.headers['x-sayidaliyati'] !== '1') return send(res, 403, { ok: false, error: 'forbidden' });
    let j = {};
    try { j = JSON.parse((await readBody(req, 4096)).toString() || '{}'); } catch (e) {}
    const r = usbRoot(j.drive);
    if (!r || (j.dir !== 'to' && j.dir !== 'from')) return send(res, 200, { ok: false, copied: 0 });
    const a = path.join(DATA, 'invoices'), b = path.join(r.path, USB_DIR, 'invoices'), src = j.dir === 'to' ? a : b, dst = j.dir === 'to' ? b : a;
    let copied = 0, failed = 0;
    try {
      fs.mkdirSync(dst, { recursive: true });
      fs.readdirSync(src).filter(x => INV_IMG.test(x)).forEach(x => {
        const to = path.join(dst, x);
        try { if (!fs.existsSync(to)) { fs.copyFileSync(path.join(src, x), to); copied++; } } catch (e) { failed++; }
      });
    } catch (e) {}
    return send(res, 200, { ok: true, copied, failed });
  }
  if (p === '/api/quit' && m === 'POST') {
    // custom header => a web page on another site cannot trigger this (it would need a CORS preflight)
    if (req.headers['x-sayidaliyati'] !== '1') return send(res, 403, { ok: false, error: 'forbidden' });
    send(res, 200, { ok: true });
    setTimeout(() => process.exit(0), 400);
    return;
  }
  if (p === '/api/net') return send(res, 200, { ok: true, port: PORT, addrs: lanAddrs() });

  if (p === '/api/phone/session' && m === 'POST') {
    let fresh = false;
    try { fresh = !!JSON.parse((await readBody(req, 4096)).toString() || '{}').fresh; } catch (e) {}
    const s = currentSession(fresh), addrs = lanAddrs();
    return send(res, 200, { ok: true, token: s.token, port: PORT, addrs, urls: addrs.map(a => `http://${a.ip}:${PORT}/m/${s.token}`), online: online(s), last: s.items.length ? s.items[s.items.length - 1].id : 0 });
  }
  if ((mt = p.match(/^\/api\/phone\/([\w-]{8,})\/poll$/))) {
    const s = sessions.get(mt[1]);
    if (!s) return send(res, 404, { ok: false, error: 'expired' });
    const after = +u.searchParams.get('after') || 0, wait = Math.min(25, +u.searchParams.get('wait') || 0);
    const items = s.items.filter(i => i.id > after);
    if (items.length || wait <= 0) return send(res, 200, { ok: true, items: items.map(meta), online: online(s) });
    const w = { res, after };
    w.timer = setTimeout(() => { const k = s.waiters.indexOf(w); if (k >= 0) s.waiters.splice(k, 1); send(res, 200, { ok: true, items: [], online: online(s) }); }, wait * 1000);
    s.waiters.push(w);
    res.on('close', () => { clearTimeout(w.timer); const k = s.waiters.indexOf(w); if (k >= 0) s.waiters.splice(k, 1); });
    return;
  }
  if ((mt = p.match(/^\/api\/phone\/([\w-]{8,})\/img\/(\d+)$/))) {
    const s = sessions.get(mt[1]), it = s && s.items.find(i => i.id === +mt[2] && i.kind === 'img');
    if (!it) return send(res, 404, { ok: false });
    return send(res, 200, it.buf, it.type || 'image/jpeg');
  }

  if (p === '/api/printers') {
    try { const list = await listPrinters(); return send(res, 200, { ok: true, printers: list, platform: process.platform }); }
    catch (e) { return send(res, 200, { ok: false, printers: [], error: String(e.message || e) }); }
  }
  if (p === '/api/print/diag') {
    try { return send(res, 200, await printDiag()); }
    catch (e) { return send(res, 200, { ok: false, error: String(e.message || e) }); }
  }
  if (p === '/api/print/counters') {
    try { return send(res, 200, await printCounters()); }
    catch (e) { return send(res, 200, { ok: false, q: [], error: String(e.message || e) }); }
  }
  if (p === '/api/print/clear' && m === 'POST') {
    if (!local) return send(res, 403, { ok: false });
    try { return send(res, 200, await clearPrintJobs()); } catch (e) { return send(res, 200, { ok: false, error: String(e.message || e) }); }
  }
  if (p === '/api/print/testpage' && m === 'POST') {
    if (!local) return send(res, 403, { ok: false });
    try {
      let b = ''; req.on('data', c => { if (b.length < 4000) b += c; });
      await new Promise(r => req.on('end', r));
      let nm = ''; try { nm = JSON.parse(b || '{}').name; } catch (e) {}
      return send(res, 200, await winTestPage(nm));
    } catch (e) { return send(res, 200, { ok: false, error: String(e.message || e) }); }
  }
  if (p === '/api/print/relaunch' && m === 'POST') {
    if (!local) return send(res, 403, { ok: false });
    send(res, 200, { ok: true });
    setTimeout(() => { relaunchApp().catch(() => {}); }, 400);
    return;
  }
  if (p === '/api/printer/log' && process.env.PHARM_PRINTERS) return send(res, 200, { log: routeLog });
  if (p === '/api/printer/default' && m === 'POST') {
    let name = '';
    try { name = String(JSON.parse((await readBody(req, 4096)).toString()).name || ''); } catch (e) {}
    if (!name) return send(res, 400, { ok: false, error: 'name' });
    return send(res, 200, await routePrinter(name));
  }

  if (p === '/api/sample' && m === 'POST') {
    const body = await readBody(req, 60 * 1024 * 1024);
    let j; try { j = JSON.parse(body.toString('utf8')); } catch (e) { return send(res, 400, { ok: false, error: 'json' }); }
    const d = new Date(), z = n => String(n).padStart(2, '0');
    const id = `${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}-${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}`;
    const dir = path.join(DATA, 'samples', id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'ocr.txt'), String(j.ocr || ''));
    fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify({ inv: j.inv || '', initial: j.initial || [], final: j.final || [] }, null, 1));
    (Array.isArray(j.images) ? j.images : []).slice(0, 8).forEach((u, i) => {
      const mm = /^data:image\/(jpeg|png|webp);base64,(.+)$/.exec(String(u || ''));
      if (mm) fs.writeFileSync(path.join(dir, `page${i + 1}.${mm[1] === 'jpeg' ? 'jpg' : mm[1]}`), Buffer.from(mm[2], 'base64'));
    });
    return send(res, 200, { ok: true, id });
  }
  if (p === '/api/backup' && m === 'POST') {
    const body = await readBody(req, 80 * 1024 * 1024);
    let j; try { j = JSON.parse(body.toString('utf8')); } catch (e) { return send(res, 400, { ok: false, error: 'json' }); }
    if (!j || typeof j !== 'object' || !Array.isArray(j.meds)) return send(res, 400, { ok: false, error: 'shape' });
    const d = new Date(), z = n => String(n).padStart(2, '0'), day = `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}`;
    const dir = path.join(DATA, 'backups');
    const tmp = path.join(dir, '.tmp-' + process.pid);
    fs.writeFileSync(tmp, body); fs.renameSync(tmp, path.join(dir, 'latest.json'));
    const dayFile = path.join(dir, `daily-${day}.json`);
    if (!fs.existsSync(dayFile) || now() - fs.statSync(dayFile).mtimeMs > 3600e3) fs.writeFileSync(dayFile, body);
    try { fs.readdirSync(dir).filter(f => /^daily-/.test(f)).sort().slice(0, -30).forEach(f => fs.unlinkSync(path.join(dir, f))); } catch (e) {}
    return send(res, 200, { ok: true, at: now(), bytes: body.length });
  }
  if (p === '/api/backup/latest' && m === 'GET') {
    const f = path.join(DATA, 'backups', 'latest.json');
    if (!fs.existsSync(f)) return send(res, 404, { ok: false, error: 'none' });
    return send(res, 200, fs.readFileSync(f), 'application/json; charset=utf-8', { 'X-Backup-At': String(Math.floor(fs.statSync(f).mtimeMs)) });
  }
  if (p === '/api/backup/info') {
    const f = path.join(DATA, 'backups', 'latest.json');
    return send(res, 200, { ok: true, exists: fs.existsSync(f), at: fs.existsSync(f) ? Math.floor(fs.statSync(f).mtimeMs) : 0, dir: path.join(DATA, 'backups') });
  }
  return send(res, 404, { ok: false, error: 'not_found' });
}

function serveStatic(req, res, u) {
  let p = decodeURIComponent(u.pathname);
  if (p === '/') p = '/index.html';
  const f = path.normalize(path.join(APP, p));
  if (f.indexOf(path.normalize(APP + path.sep)) !== 0) return send(res, 403, 'forbidden');
  fs.stat(f, (e, st) => {
    if (e || !st.isFile()) return send(res, 404, 'not found');
    const t = MIME[path.extname(f).toLowerCase()] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': t, 'Content-Length': st.size, 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(f).pipe(res);
  });
}

const server = http.createServer((req, res) => {
  let u;
  try { u = new URL(req.url, 'http://x'); } catch (e) { return send(res, 400, 'bad url'); }
  const done = e => { if (!res.headersSent) send(res, (e && e.status) || 500, { ok: false, error: String((e && e.message) || e) }); else try { res.end(); } catch (x) {} };
  try {
    if (u.pathname.startsWith('/api/')) return api(req, res, u).catch(done);
    let mt;
    if ((mt = u.pathname.match(/^\/m\/([\w-]{8,})$/))) {
      if (!sessions.has(mt[1])) return send(res, 410, '<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width"><body dir=rtl style="font:18px system-ui;padding:30px;text-align:center">انتهت صلاحية هذا الرابط.<br>امسح رمز QR الجديد من شاشة الحاسوب.</body>', 'text/html; charset=utf-8');
      return send(res, 200, PHONE_PAGE, 'text/html; charset=utf-8');
    }
    if (!isLocal(req)) return send(res, 403, '<!doctype html><meta charset=utf-8><body dir=rtl style="font:18px system-ui;padding:30px;text-align:center">هذا العنوان مخصص لبرنامج الصيدلية على الحاسوب فقط.</body>', 'text/html; charset=utf-8');
    return serveStatic(req, res, u);
  } catch (e) { done(e); }
});
server.requestTimeout = 0;
server.headersTimeout = 30000;

/* ---------- فتح البرنامج في نافذة مستقلة (الطباعة الصامتة تحتاج هذا الخيار) ---------- */
function findBrowser() {
  if (process.env.PHARM_BROWSER) return process.env.PHARM_BROWSER;
  if (!WIN) return null;
  const e = process.env, c = [];
  [e['ProgramFiles'], e['ProgramFiles(x86)'], e['LocalAppData']].filter(Boolean).forEach(b => c.push(path.join(b, 'Google', 'Chrome', 'Application', 'chrome.exe')));
  [e['ProgramFiles(x86)'], e['ProgramFiles']].filter(Boolean).forEach(b => c.push(path.join(b, 'Microsoft', 'Edge', 'Application', 'msedge.exe')));
  return c.find(f => { try { return fs.existsSync(f); } catch (x) { return false; } }) || null;
}
function openApp() {
  const b = findBrowser(), url = `http://localhost:${PORT}/`;
  if (!b) { console.log('  Chrome/Edge not found. Open this address in your browser: ' + url); return; }
  const args = ['--kiosk-printing', '--user-data-dir=' + path.join(DATA, 'browser'), '--no-first-run', '--no-default-browser-check', '--app=' + url];
  try { cp.spawn(b, args, { detached: true, stdio: 'ignore' }).unref(); } catch (e) { console.log('  Could not open the browser automatically. Open: ' + url); }
}

server.on('error', e => {
  if (e.code === 'EADDRINUSE') {
    console.log(`\n  Already running on port ${PORT} - opening its window only.`);
    if (!NO_OPEN) openApp();
    setTimeout(() => process.exit(0), 1500);
  } else { console.error('Server error:', e.message); process.exit(1); }
});
server.listen(PORT, '0.0.0.0', () => {
  try { fs.unlinkSync(path.join(DATA, 'update', 'pending')); } catch (e) {}
  const a = lanAddrs();
  console.log('\n  Saydaliyati is running');
  console.log('  This computer : http://localhost:' + PORT + '/');
  if (a.length) console.log('  Wi-Fi address : http://' + a[0].ip + ':' + PORT + '/   (the phone opens it from the QR code inside the program)');
  console.log('  DO NOT close this black window while working.\n');
  if (!NO_OPEN) openApp();
});
process.on('uncaughtException', e => console.error('Unexpected error:', e && e.message));
