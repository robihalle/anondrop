import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import Database from 'better-sqlite3';
import { customAlphabet } from 'nanoid';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { mkdirSync, createWriteStream, createReadStream, existsSync, unlinkSync, statSync } from 'fs';
import { pipeline } from 'stream/promises';
import { timingSafeEqual } from 'crypto';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = '/opt/anondrop';
const STORAGE = join(ROOT, 'storage');
const FRONTEND = join(ROOT, 'frontend', 'dist');
mkdirSync(STORAGE, { recursive: true });

// --- ID-Generatoren (URL-sicher) ---
const nanoid = customAlphabet('0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ', 16);
const tokenid = customAlphabet('0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ', 32);

// --- Datenbank ---
const db = new Database(join(ROOT, 'anondrop.db'));
db.pragma('journal_mode = WAL');
db.exec(`
  CREATE TABLE IF NOT EXISTS files (
    id           TEXT PRIMARY KEY,
    admin_token  TEXT NOT NULL,
    meta         TEXT NOT NULL,
    size         INTEGER NOT NULL,
    created_at   INTEGER NOT NULL,
    expires_at   INTEGER,
    burn         INTEGER NOT NULL DEFAULT 0,
    downloads    INTEGER NOT NULL DEFAULT 0
  );
`);

const MAX_UPLOAD = 2 * 1024 * 1024 * 1024; // 2 GB
// --- STORAGE QUOTA PATCH ---
const QUOTA_BYTES = (Number(process.env.ANONDROP_QUOTA_GB) || 50) * 1024 * 1024 * 1024;
function usedBytes() {
  const r = db.prepare('SELECT COALESCE(SUM(size),0) AS s FROM files').get();
  return Number(r.s) || 0;
}

const app = Fastify({
  bodyLimit: MAX_UPLOAD,
  logger: { level: 'warn' }
});

// --- statisches Frontend ---
if (existsSync(FRONTEND)) {
  app.register(fastifyStatic, { root: FRONTEND });
}

// raw body parser fuer verschluesselte Blobs (octet-stream)
app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: MAX_UPLOAD }, (req, body, done) => {
  done(null, body);
});

const filePath = (id) => join(STORAGE, id + '.blob');

function purgeExpired() {
  const now = Date.now();
  const rows = db.prepare('SELECT id FROM files WHERE expires_at IS NOT NULL AND expires_at < ?').all(now);
  for (const r of rows) {
    try { if (existsSync(filePath(r.id))) unlinkSync(filePath(r.id)); } catch {}
    db.prepare('DELETE FROM files WHERE id = ?').run(r.id);
  }
}
setInterval(purgeExpired, 60 * 1000);

// --- Upload: verschluesselter Blob im Body, Metadaten als Header ---
app.post('/api/upload', async (req, reply) => {
  const buf = req.body;
  if (!Buffer.isBuffer(buf) || buf.length === 0) {
    return reply.code(400).send({ error: 'Kein Inhalt empfangen.' });
  }
  // STORAGE QUOTA PATCH: Gesamtlimit pruefen
  if (usedBytes() + buf.length > QUOTA_BYTES) {
    return reply.code(507).send({ error: 'Speicher voll. Bitte spaeter erneut versuchen.' });
  }
  let meta = {};
  try { meta = JSON.parse(req.headers['x-anondrop-meta'] || '{}'); } catch {}

  const id = nanoid();
  const adminToken = tokenid();
  const now = Date.now();

  // TTL FLEX PATCH: beliebiger Zeitwert via ttlMs, sonst ttlDays (kompatibel)
  let expires_at = null;
  const ttlMs = Number(meta.ttlMs);
  if (Number.isFinite(ttlMs) && ttlMs > 0) {
    const MAX_TTL = 365 * 86400000;          // Obergrenze: 1 Jahr
    expires_at = now + Math.min(ttlMs, MAX_TTL);
  } else {
    const ttlDays = Number(meta.ttlDays);
    expires_at = (Number.isFinite(ttlDays) && ttlDays > 0) ? now + ttlDays * 86400000
               : (meta.ttlDays === 0 || meta.ttlMs === 0) ? null
               : now + 7 * 86400000;          // Default 7 Tage
  }
  const burn = meta.burn ? 1 : 0;

  await pipeline(
    (function* () { yield buf; })(),
    createWriteStream(filePath(id))
  );

  db.prepare(`INSERT INTO files (id, admin_token, meta, size, created_at, expires_at, burn, downloads)
              VALUES (?, ?, ?, ?, ?, ?, ?, 0)`)
    .run(id, adminToken, JSON.stringify(meta.enc || {}), buf.length, now, expires_at, burn);

  return reply.send({ id, adminToken, expires_at });
});

// --- Metadaten abrufen ---
app.get('/api/file/:id', async (req, reply) => {
  purgeExpired();
  const row = db.prepare('SELECT id, meta, size, created_at, expires_at, burn, downloads FROM files WHERE id = ?').get(req.params.id);
  if (!row) return reply.code(404).send({ error: 'Datei nicht gefunden oder abgelaufen.' });
  return reply.send({
    id: row.id,
    enc: JSON.parse(row.meta),
    size: row.size,
    created_at: row.created_at,
    expires_at: row.expires_at,
    burn: !!row.burn,
    downloads: row.downloads
  });
});

// --- Download: liefert verschluesselten Blob ---
app.get('/api/download/:id', async (req, reply) => {
  purgeExpired();
  const row = db.prepare('SELECT * FROM files WHERE id = ?').get(req.params.id);
  if (!row || !existsSync(filePath(row.id))) {
    return reply.code(404).send({ error: 'Datei nicht gefunden oder abgelaufen.' });
  }

  db.prepare('UPDATE files SET downloads = downloads + 1 WHERE id = ?').run(row.id);

  reply.header('Content-Type', 'application/octet-stream');
  reply.header('Content-Length', String(row.size));
  const stream = createReadStream(filePath(row.id));

  // burn-after-reading: nach Auslieferung loeschen
  if (row.burn) {
    stream.on('close', () => {
      try { if (existsSync(filePath(row.id))) unlinkSync(filePath(row.id)); } catch {}
      db.prepare('DELETE FROM files WHERE id = ?').run(row.id);
    });
  }
  return reply.send(stream);
});

// --- Loeschen mit adminToken ---
app.delete('/api/file/:id', async (req, reply) => {
  const token = req.headers['x-anondrop-token'];
  const row = db.prepare('SELECT * FROM files WHERE id = ?').get(req.params.id);
  if (!row) return reply.code(404).send({ error: 'Nicht gefunden.' });
  if (!token || token !== row.admin_token) return reply.code(403).send({ error: 'Falscher Token.' });
  try { if (existsSync(filePath(row.id))) unlinkSync(filePath(row.id)); } catch {}
  db.prepare('DELETE FROM files WHERE id = ?').run(row.id);
  return reply.send({ ok: true });
});


// =================== ADMIN ANONDROP ADMIN PATCH ===================
const ADMIN_USER = process.env.ANONDROP_ADMIN_USER || 'admin';
const ADMIN_PASS = process.env.ANONDROP_ADMIN_PASS || '';

function safeEqual(a, b) {
  const ba = Buffer.from(a), bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

function requireAdmin(req, reply) {
  if (!ADMIN_PASS) {
    reply.code(503).send({ error: 'Admin nicht konfiguriert (ANONDROP_ADMIN_PASS fehlt).' });
    return false;
  }
  const h = req.headers['authorization'] || '';
  if (h.startsWith('Basic ')) {
    const decoded = Buffer.from(h.slice(6), 'base64').toString('utf8');
    const idx = decoded.indexOf(':');
    const user = decoded.slice(0, idx);
    const pass = decoded.slice(idx + 1);
    if (safeEqual(user, ADMIN_USER) && safeEqual(pass, ADMIN_PASS)) return true;
  }
  reply.code(401).header('WWW-Authenticate', 'Basic realm="anondrop admin", charset="UTF-8"')
       .send('Authentication required');
  return false;
}

app.get('/api/admin/stats', async (req, reply) => {
  if (!requireAdmin(req, reply)) return;
  purgeExpired();
  const rows = db.prepare(`
    SELECT id, size, created_at, expires_at, burn, downloads, meta
    FROM files ORDER BY created_at DESC
  `).all();
  const now = Date.now();
  const files = rows.map(r => {
    let name = '';
    try { name = (JSON.parse(r.meta) || {}).name || ''; } catch {}
    return { id: r.id, name, size: r.size, created_at: r.created_at,
             expires_at: r.expires_at, burn: !!r.burn, downloads: r.downloads };
  });
  const totalSize = files.reduce((s, f) => s + f.size, 0);
  return reply.send({ now, count: files.length, totalSize, files, quotaBytes: QUOTA_BYTES, usedBytes: usedBytes() });
});

// --- ADMIN DELETE PATCH: Datei per Admin-Auth loeschen ---
app.delete('/api/admin/file/:id', async (req, reply) => {
  if (!requireAdmin(req, reply)) return;
  const row = db.prepare('SELECT id FROM files WHERE id = ?').get(req.params.id);
  if (!row) return reply.code(404).send({ error: 'Nicht gefunden.' });
  try { if (existsSync(filePath(row.id))) unlinkSync(filePath(row.id)); } catch {}
  db.prepare('DELETE FROM files WHERE id = ?').run(row.id);
  return reply.send({ ok: true });
});

app.get('/admin', async (req, reply) => {
  if (!requireAdmin(req, reply)) return;
  reply.type('text/html').send(ADMIN_HTML);
});

app.get('/api/health', async () => ({ ok: true, ts: Date.now() }));

const ADMIN_HTML = `<!DOCTYPE html>
<html lang="de"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>anondrop &middot; admin</title>
<style>
  :root{--bg:#070b16;--panel:#0e1422;--panel-2:#131b2e;--line:#1e2940;--text:#e8ecf4;--muted:#8a97b2;--accent:#4d7cff;--accent-2:#6f9bff;--ok:#3ddc91;--warn:#ffb454;--bad:#ff6b6b;}
  *{box-sizing:border-box;}
  body{margin:0;background:radial-gradient(1200px 600px at 50% -10%,#111c33 0%,var(--bg) 60%);color:var(--text);font-family:ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;min-height:100vh;}
  header{display:flex;align-items:center;gap:12px;padding:22px 24px;max-width:1100px;margin:0 auto;}
  .logo{width:14px;height:14px;border-radius:50%;background:var(--accent);box-shadow:0 0 18px var(--accent);}
  .brand{font-weight:700;letter-spacing:.5px;font-size:18px;}
  .brand span{color:var(--accent-2);}
  .tag{margin-left:auto;color:var(--muted);font-size:13px;}
  main{max-width:1100px;margin:0 auto;padding:8px 24px 60px;}
  h1{font-size:24px;margin:14px 0 18px;font-weight:650;}
  .cards{display:flex;gap:14px;flex-wrap:wrap;margin-bottom:22px;}
  .stat{flex:1;min-width:180px;background:linear-gradient(180deg,var(--panel) 0%,var(--panel-2) 100%);border:1px solid var(--line);border-radius:14px;padding:18px;}
  .stat .k{color:var(--muted);font-size:13px;}
  .stat .v{font-size:28px;font-weight:700;margin-top:6px;}
  .tablewrap{background:linear-gradient(180deg,var(--panel) 0%,var(--panel-2) 100%);border:1px solid var(--line);border-radius:14px;overflow-x:auto;-webkit-overflow-scrolling:touch;} /* MOBILE SCROLL PATCH */ table{min-width:760px;} @media(max-width:640px){ main{padding:8px 14px 60px;} th,td{padding:10px 10px;} .stat{min-width:130px;} }
  table{width:100%;border-collapse:collapse;font-size:14px;}
  th,td{text-align:left;padding:12px 14px;border-bottom:1px solid var(--line);white-space:nowrap;}
  th{color:var(--muted);font-weight:600;font-size:12px;text-transform:uppercase;letter-spacing:.4px;}
  tr:last-child td{border-bottom:0;}
  td.name{max-width:240px;overflow:hidden;text-overflow:ellipsis;}
  .pill{display:inline-block;padding:2px 9px;border-radius:999px;font-size:12px;border:1px solid var(--line);}
  .pill.burn{color:var(--warn);border-color:var(--warn);}
  .pill.soon{color:var(--bad);border-color:var(--bad);}
  .muted{color:var(--muted);}
  .empty{padding:40px;text-align:center;color:var(--muted);}
  .bar{display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;}
  button{background:var(--accent);color:#fff;border:0;border-radius:10px;padding:9px 16px;font-size:14px;font-weight:600;cursor:pointer;}
  button:hover{background:var(--accent-2);}
  .qbar{height:7px;background:#0a1124;border-radius:5px;overflow:hidden;margin-top:10px;}\n  .qbar>i{display:block;height:100%;width:0;background:var(--ok);transition:width .3s,background .3s;}\n  .del{background:transparent;color:var(--muted);border:1px solid var(--line);border-radius:8px;padding:5px 11px;font-size:13px;}\n  .del:hover{color:var(--bad);border-color:var(--bad);background:transparent;}\n  .foot{text-align:center;color:var(--muted);font-size:12px;margin-top:26px;}
</style></head>
<body>
<header>
  <div class="logo"></div><div class="brand">anon<span>drop</span></div>
  <div class="tag">admin dashboard</div>
</header>
<main>
  <div class="bar"><h1 style="margin:0">Stored files</h1><button id="refresh">Refresh</button></div>
  <div class="cards">
    <div class="stat"><div class="k">Files stored</div><div class="v" id="cCount">&ndash;</div></div>
    <div class="stat"><div class="k">Total size</div><div class="v" id="cSize">&ndash;</div></div>
    <div class="stat"><div class="k">Total downloads</div><div class="v" id="cDl">&ndash;</div></div>\n    <div class="stat"><div class="k">Storage used</div><div class="v" id="cUsed" style="font-size:20px">&ndash;</div><div class="qbar"><i id="qbarFill"></i></div></div>
  </div>
  <div class="tablewrap">
    <table>
      <thead><tr>
        <th>ID</th><th>Name</th><th>Size</th><th>Uploaded</th><th>Deletes</th><th>DL</th><th>Mode</th><th></th>
      </tr></thead>
      <tbody id="tb"><tr><td colspan="8" class="empty">Loading&hellip;</td></tr></tbody>
    </table>
  </div>
  <p class="foot">anondrop &middot; admin &middot; IPv4 test path only</p>
</main>
<script>
function fmtSize(n){if(n<1024)return n+' B';if(n<1048576)return (n/1024).toFixed(1)+' KB';if(n<1073741824)return (n/1048576).toFixed(1)+' MB';return (n/1073741824).toFixed(2)+' GB';}
function fmtDate(ts){if(!ts)return '\u2013';return new Date(ts).toLocaleString();}
function relDelete(exp,now){
  if(!exp)return {txt:'never',cls:''};
  const ms=exp-now;
  if(ms<=0)return {txt:'expired',cls:'soon'};
  const h=ms/3600000;
  let txt;
  if(h<1)txt='in '+Math.max(1,Math.round(ms/60000))+' min';
  else if(h<48)txt='in '+Math.round(h)+' h';
  else txt='in '+Math.round(h/24)+' d';
  return {txt:fmtDate(exp)+' ('+txt+')',cls:h<24?'soon':''};
}
async function load(){
  const tb=document.getElementById('tb');
  try{
    const r=await fetch('/api/admin/stats',{cache:'no-store'});
    if(!r.ok)throw new Error('HTTP '+r.status);
    const d=await r.json();
    document.getElementById('cCount').textContent=d.count;
    document.getElementById('cSize').textContent=fmtSize(d.totalSize);
    document.getElementById('cDl').textContent=d.files.reduce(function(s,f){return s+f.downloads;},0);\n    if(d.quotaBytes){var pct=Math.min(100,Math.round(d.usedBytes/d.quotaBytes*100));document.getElementById('cUsed').textContent=fmtSize(d.usedBytes)+' / '+fmtSize(d.quotaBytes)+' ('+pct+'%)';var fill=document.getElementById('qbarFill');fill.style.width=pct+'%';fill.style.background=pct>=90?'var(--bad)':(pct>=75?'var(--warn)':'var(--ok)');}
    if(!d.files.length){tb.innerHTML='<tr><td colspan="8" class="empty">No files stored.</td></tr>';return;}
    tb.innerHTML='';
    for(const f of d.files){
      const del=relDelete(f.expires_at,d.now);
      const tr=document.createElement('tr');
      tr.innerHTML=
        '<td class="muted">'+f.id+'</td>'+
        '<td class="name" title="'+(f.name||'')+'">'+(f.name?f.name.replace(/</g,'&lt;'):'<span class="muted">\u2013</span>')+'</td>'+
        '<td>'+fmtSize(f.size)+'</td>'+
        '<td class="muted">'+fmtDate(f.created_at)+'</td>'+
        '<td class="'+(del.cls==='soon'?'':'muted')+'">'+(del.cls==='soon'?'<span class="pill soon">'+del.txt+'</span>':del.txt)+'</td>'+
        '<td>'+f.downloads+'</td>'+
        '<td>'+(f.burn?'<span class="pill burn">burn</span>':'<span class="muted">normal</span>')+'</td>'+'<td><button class="del" data-id="'+f.id+'" data-name="'+(f.name||f.id).replace(/"/g,'&quot;')+'">Delete</button></td>';
      tb.appendChild(tr);
    }
  }catch(e){tb.innerHTML='<tr><td colspan="8" class="empty">Error: '+e.message+'</td></tr>';}
}
document.getElementById('refresh').onclick=load;\ndocument.getElementById('tb').addEventListener('click', async function(ev){
  const btn = ev.target.closest('.del');
  if(!btn) return;
  const id = btn.getAttribute('data-id');
  const name = btn.getAttribute('data-name') || id;
  if(!confirm('Datei \\'' + name + '\\' wirklich loeschen? Das kann nicht rueckgaengig gemacht werden.')) return;
  btn.disabled = true; btn.textContent = '...';
  try{
    const r = await fetch('/api/admin/file/' + id, { method:'DELETE' });
    if(!r.ok) throw new Error('HTTP ' + r.status);
    load();
  }catch(e){ alert('Loeschen fehlgeschlagen: ' + e.message); btn.disabled=false; btn.textContent='Delete'; }
});

load();
setInterval(load,30000);
</script>
</body></html>`;

const PORT = 1081;
app.listen({ host: '127.0.0.1', port: PORT })
  .then(() => console.log('anondrop backend on 127.0.0.1:' + PORT))
  .catch((err) => { console.error(err); process.exit(1); });
