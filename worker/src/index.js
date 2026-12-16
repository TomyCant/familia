// Servidor de la app Familia (Cloudflare Worker, plan gratuito).
// - Guarda una copia de los datos de cada familia para sincronizar los móviles.
// - Envía avisos (Web Push) al resto de la familia.
// Cada familia vive en su propio Durable Object; su identificador secreto solo lo conocen sus móviles.
import { DurableObject } from 'cloudflare:workers';
import { sendPush, makeVapidKeys } from './webpush.js';
import { fetchPreview, fetchImage } from './preview.js';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
};
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS } });

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
    const url = new URL(req.url);
    const m = url.pathname.match(/^\/f\/([a-z0-9]{20,64})\/([a-z]+)$/);
    if (!m) return json({ ok: true, app: 'familia' });
    const stub = env.FAMILY.get(env.FAMILY.idFromName(m[1]));
    return stub.fetch(new Request(`https://do/${m[2]}${url.search}`, req));
  },
};

// Próxima hora de recordatorio: 9:00 o 17:00 en España (UTC+1 en invierno, UTC+2 en verano)
function nextReminder(from) {
  const d = new Date(from);
  const y = d.getUTCFullYear();
  const lastSun = m => { const t = new Date(Date.UTC(y, m + 1, 0)); return t.getUTCDate() - t.getUTCDay(); };
  const summer = from >= Date.UTC(y, 2, lastSun(2), 1) && from < Date.UTC(y, 9, lastSun(9), 1);
  const off = summer ? 2 : 1;
  for (let day = 0; day < 3; day++) for (const h of [9, 17]) {
    const t = Date.UTC(y, d.getUTCMonth(), d.getUTCDate() + day, h - off);
    if (t > from) return t;
  }
  return from + 8 * 3600e3;
}

export class Family extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY, data TEXT NOT NULL, upd INTEGER NOT NULL, srv INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS items_srv ON items(srv);
      CREATE TABLE IF NOT EXISTS subs (endpoint TEXT PRIMARY KEY, member TEXT NOT NULL, sub TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS photos (id TEXT PRIMARY KEY, type TEXT NOT NULL, data BLOB NOT NULL, at INTEGER NOT NULL);`);
  }

  now() {
    // Reloj del servidor estrictamente creciente, sirve como "cursor" de sincronización
    const last = Number(this.kvGet('clock') || 0);
    const t = Math.max(Date.now(), last + 1);
    this.kvSet('clock', String(t));
    return t;
  }
  kvGet(k) { const r = this.sql.exec('SELECT v FROM kv WHERE k = ?', k).toArray(); return r.length ? r[0].v : null; }
  kvSet(k, v) { this.sql.exec('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)', k, v); }

  // Envía un aviso a varias suscripciones y guarda el resultado para poder diagnosticar
  async pushTo(subs, payload) {
    const keys = await this.vapid();
    let sent = 0;
    const log = JSON.parse(this.kvGet('pushlog') || '[]');
    await Promise.all(subs.map(async r => {
      const host = (() => { try { return new URL(r.endpoint).host; } catch { return '?'; } })();
      const entry = { at: Date.now(), member: r.member, host, status: 0, info: '' };
      try {
        // Número del globo del icono, calculado para cada persona
        let pl = payload;
        try { const o = JSON.parse(payload); o.badge = this.badgeFor(r.member); pl = JSON.stringify(o); } catch {}
        let res = await sendPush(JSON.parse(r.sub), pl, keys, 'https://tomycant.github.io/familia/');
        if (res.status === 403 || res.status === 400) {
          // Algunos servicios (Apple) son quisquillosos con el "sub" del JWT: probamos con mailto
          const first = `${res.status} ${(await res.text()).slice(0, 120)}`;
          res = await sendPush(JSON.parse(r.sub), pl, keys);
          entry.info = 'reintento tras ' + first + '; ';
        }
        entry.status = res.status;
        entry.info += res.ok ? 'ok' : (await res.text()).slice(0, 160);
        if (res.status === 404 || res.status === 410) this.sql.exec('DELETE FROM subs WHERE endpoint = ?', r.endpoint);
        else if (res.ok) sent++;
      } catch (e) { entry.info = 'error: ' + String(e).slice(0, 160); }
      log.unshift(entry);
    }));
    if (!subs.length) log.unshift({ at: Date.now(), member: '', host: '', status: 0, info: 'nadie suscrito para este aviso' });
    this.kvSet('pushlog', JSON.stringify(log.slice(0, 15)));
    return sent;
  }

  liveItems() {
    return this.sql.exec('SELECT data FROM items').toArray().map(r => { try { return JSON.parse(r.data); } catch { return null; } }).filter(i => i && !i.deleted);
  }
  pendingShop() { return this.liveItems().filter(i => i.kind === 'shop' && !i.done); }
  badgeFor(member) {
    const items = this.liveItems();
    const shop = items.filter(i => i.kind === 'shop' && !i.done).length;
    const tasks = items.filter(i => i.kind === 'task' && !i.done && (i.to === member || (i.to === 'all' && i.from !== member))).length;
    return shop + tasks;
  }

  // Recordatorio de la compra cada 8 horas (9:00 y 17:00 hora de España; de noche no se avisa)
  async scheduleReminder() {
    if (await this.ctx.storage.getAlarm()) return;
    await this.ctx.storage.setAlarm(nextReminder(Date.now()));
  }
  async alarm() {
    const pend = this.pendingShop();
    const subs = this.sql.exec('SELECT endpoint, member, sub FROM subs').toArray();
    if (pend.length && subs.length) {
      const names = pend.slice(0, 6).map(i => i.name).join(', ') + (pend.length > 6 ? '…' : '');
      await this.pushTo(subs, JSON.stringify({ title: `🛒 Falta comprar ${pend.length === 1 ? '1 cosa' : pend.length + ' cosas'}`, body: names, tab: 'compra', tag: 'recordatorio' }));
    }
    if (subs.length) await this.ctx.storage.setAlarm(nextReminder(Date.now() + 60000));
  }

  async vapid() {
    let v = this.kvGet('vapid');
    if (!v) { v = JSON.stringify(await makeVapidKeys()); this.kvSet('vapid', v); }
    return JSON.parse(v);
  }

  async fetch(req) {
    const url = new URL(req.url);
    const action = url.pathname.slice(1);
    const PHOTO_ID = /^[a-z0-9]{8,40}$/;
    // Fotos de los planes: se guardan aparte (no caben en la sincronización normal)
    if (action === 'photo') {
      const id = url.searchParams.get('id') || '';
      if (!PHOTO_ID.test(id)) return json({ error: 'id' }, 400);
      if (req.method === 'POST') {
        const buf = await req.arrayBuffer();
        if (!buf.byteLength || buf.byteLength > 1_900_000) return json({ error: 'size' }, 413);
        const type = (req.headers.get('content-type') || 'image/jpeg').slice(0, 40);
        this.sql.exec('INSERT OR REPLACE INTO photos (id, type, data, at) VALUES (?, ?, ?, ?)', id, type, buf, Date.now());
        return json({ ok: true });
      }
      const r = this.sql.exec('SELECT type, data FROM photos WHERE id = ?', id).toArray()[0];
      if (!r) return json({ error: 'not found' }, 404);
      return new Response(r.data, { headers: { 'Content-Type': r.type, 'Cache-Control': 'private, max-age=31536000, immutable', ...CORS } });
    }
    const rawBody = req.method === 'POST' ? await req.text() : '';
    let body = {}; try { body = JSON.parse(rawBody) || {}; } catch {}

    switch (action) {
      case 'items': {
        if (req.method === 'GET') {
          const since = Number(url.searchParams.get('since') || 0);
          const rows = this.sql.exec('SELECT data FROM items WHERE srv > ? ORDER BY srv LIMIT 2000', since).toArray();
          const last = this.sql.exec('SELECT MAX(srv) AS m FROM items').toArray()[0]?.m || 0;
          return json({ items: rows.map(r => JSON.parse(r.data)), cursor: last, more: rows.length === 2000 });
        }
        const list = Array.isArray(body.items) ? body.items.slice(0, 500) : [];
        let changed = 0;
        for (const it of list) {
          if (!it || typeof it.id !== 'string' || it.id.length > 64) continue;
          const upd = Number(it.updatedAt) || 0;
          const cur = this.sql.exec('SELECT upd FROM items WHERE id = ?', it.id).toArray()[0];
          if (cur && cur.upd >= upd) continue; // gana el cambio más reciente
          const data = JSON.stringify(it);
          if (data.length > 20000) continue;
          this.sql.exec('INSERT OR REPLACE INTO items (id, data, upd, srv) VALUES (?, ?, ?, ?)', it.id, data, upd, this.now());
          if (it.kind === 'plan' && it.deleted && typeof it.photo === 'string') this.sql.exec('DELETE FROM photos WHERE id = ?', it.photo);
          changed++;
        }
        return json({ ok: true, changed });
      }
      case 'quick': {
        // Encargo rápido desde un Atajo de iPhone: POST /f/<familia>/quick?de=<miembro>&para=<miembro|all>
        // Cuerpo: JSON {"texto": "..."} o texto plano.
        const de = url.searchParams.get('de') || '';
        const para = url.searchParams.get('para') || 'all';
        let texto = '';
        if (req.method === 'POST') {
          try { const j = JSON.parse(rawBody); texto = typeof j === 'string' ? j : (j.texto || j.text || j.Texto || ''); } catch { texto = /^texto=/.test(rawBody) ? new URLSearchParams(rawBody).get('texto') : rawBody; }
          if (!texto) texto = url.searchParams.get('texto') || '';
        } else texto = url.searchParams.get('texto') || '';
        texto = String(texto).trim().slice(0, 300);
        const memberName = id => { const r = this.sql.exec('SELECT data FROM items WHERE id = ?', id).toArray()[0]; try { return JSON.parse(r.data).name; } catch { return ''; } };
        const fromName = memberName(de);
        if (!texto || !fromName) return new Response(!texto ? 'Falta el texto del encargo' : 'Atajo mal configurado', { status: 400, headers: { 'Content-Type': 'text/plain; charset=utf-8', ...CORS } });
        const now = Date.now();
        const id = 't' + crypto.randomUUID().replace(/-/g, '').slice(0, 19);
        const task = { id, kind: 'task', title: texto[0].toUpperCase() + texto.slice(1), from: de, to: para, done: false, createdAt: now, updatedAt: now, by: de };
        this.sql.exec('INSERT OR REPLACE INTO items (id, data, upd, srv) VALUES (?, ?, ?, ?)', id, JSON.stringify(task), now, this.now());
        const payload = JSON.stringify({ title: `📣 ${fromName} te pide`, body: task.title, tab: 'tareas', tag: '' });
        const subs = (para !== 'all'
          ? this.sql.exec('SELECT endpoint, member, sub FROM subs WHERE member = ?', para)
          : this.sql.exec('SELECT endpoint, member, sub FROM subs WHERE member != ?', de)).toArray();
        const sent = await this.pushTo(subs, payload);
        const toName = para === 'all' ? 'la familia' : (memberName(para) || 'la familia');
        return new Response(sent ? `✅ Encargo enviado a ${toName}` : `✅ Encargo guardado. ${toName} lo verá al abrir la app (no tiene los avisos activados).`, { headers: { 'Content-Type': 'text/plain; charset=utf-8', ...CORS } });
      }
      case 'preview': {
        // Lee un enlace y devuelve sus datos; la imagen se guarda como foto del plan
        const u = url.searchParams.get('url') || body.url || '';
        try {
          const out = await fetchPreview(u);
          if (out.image) {
            const img = await fetchImage(out.image);
            if (img) {
              const id = 'w' + crypto.randomUUID().replace(/-/g, '').slice(0, 19);
              this.sql.exec('INSERT OR REPLACE INTO photos (id, type, data, at) VALUES (?, ?, ?, ?)', id, img.type, img.buf, Date.now());
              out.photo = id;
            }
          }
          return json(out);
        } catch (e) { return json({ error: String(e).slice(0, 200) }, 502); }
      }
      case 'vapid':
        return json({ key: (await this.vapid()).publicKey });
      case 'subscribe': {
        const s = body.sub;
        if (!s?.endpoint || !s?.keys?.p256dh || !s?.keys?.auth || !body.member) return json({ error: 'bad' }, 400);
        this.sql.exec('INSERT OR REPLACE INTO subs (endpoint, member, sub) VALUES (?, ?, ?)', s.endpoint, String(body.member), JSON.stringify(s));
        await this.scheduleReminder();
        return json({ ok: true });
      }
      case 'unsubscribe': {
        if (body.endpoint) this.sql.exec('DELETE FROM subs WHERE endpoint = ?', body.endpoint);
        if (body.member) this.sql.exec('DELETE FROM subs WHERE member = ?', String(body.member));
        return json({ ok: true });
      }
      case 'notify': {
        const payload = JSON.stringify({
          title: String(body.title || 'Familia').slice(0, 120),
          body: String(body.body || '').slice(0, 400),
          tab: String(body.tab || ''),
          tag: String(body.tag || ''),
        });
        const to = String(body.to || '');
        const subs = (to && to !== 'all'
          ? this.sql.exec('SELECT endpoint, member, sub FROM subs WHERE member = ?', to)
          : this.sql.exec('SELECT endpoint, member, sub FROM subs WHERE member != ?', String(body.from || ''))).toArray();
        const sent = await this.pushTo(subs, payload);
        return json({ ok: true, sent, total: subs.length, log: JSON.parse(this.kvGet('pushlog') || '[]').slice(0, subs.length || 1) });
      }
      case 'remindnow': { await this.alarm(); return json({ ok: true, log: JSON.parse(this.kvGet('pushlog') || '[]').slice(0, 3) }); }
      case 'pushstatus': {
        if (this.sql.exec('SELECT COUNT(*) AS n FROM subs').toArray()[0].n) await this.scheduleReminder();
        const subs = this.sql.exec('SELECT member, endpoint FROM subs').toArray().map(r => ({ member: r.member, host: (() => { try { return new URL(r.endpoint).host; } catch { return '?'; } })() }));
        return json({ subs, log: JSON.parse(this.kvGet('pushlog') || '[]') });
      }
    }
    return json({ error: 'not found' }, 404);
  }
}
