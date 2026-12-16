// Planes y lugares que visitar: leer fechas del texto de un enlace, y guardar fotos en el móvil.
import { meta } from './db.js';
import { ymd, pad } from './dates.js';

const MES = { ene: 1, enero: 1, jan: 1, january: 1, feb: 2, febrero: 2, february: 2, mar: 3, marzo: 3, march: 3, abr: 4, abril: 4, apr: 4, april: 4,
  may: 5, mayo: 5, jun: 6, junio: 6, june: 6, jul: 7, julio: 7, july: 7, ago: 8, agosto: 8, aug: 8, august: 8,
  sep: 9, sept: 9, septiembre: 9, setiembre: 9, september: 9, oct: 10, octubre: 10, october: 10, nov: 11, noviembre: 11, november: 11,
  dic: 12, diciembre: 12, dec: 12, december: 12 };
const MES_RE = Object.keys(MES).sort((a, b) => b.length - a.length).join('|');
const n0 = s => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');

// Sin año: este año, salvo que ya pasara hace tiempo (entonces el que viene)
function mkDate(d, m, y, today) {
  d = +d; m = +m;
  if (!(d >= 1 && d <= 31 && m >= 1 && m <= 12)) return null;
  if (y) { y = +y; if (y < 100) y += 2000; }
  else {
    y = today.getFullYear();
    if (new Date(y, m - 1, d) < new Date(today.getFullYear(), today.getMonth(), today.getDate() - 60)) y++;
  }
  const dt = new Date(y, m - 1, d);
  return dt.getMonth() === m - 1 ? ymd(dt) : null;
}

// ISO ("2026-12-05T20:00:00+01:00") → { date, time }
export function fromIso(s) {
  const m = String(s || '').match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/);
  if (!m) return null;
  const time = m[4] && !(m[4] === '00' && m[5] === '00') ? `${m[4]}:${m[5]}` : '';
  return { date: `${m[1]}-${m[2]}-${m[3]}`, time };
}

// Busca en un texto libre: fecha de inicio, fecha final (caducidad), hora y lugar
export function parsePlanText(text, today = new Date()) {
  const raw = String(text || '');
  const t = n0(raw);
  const out = { date: '', end: '', time: '', place: '' };
  let m;
  const Y = '(?:\\s*(?:de|del)?\\s*(\\d{4}))?';
  // "del 5 de diciembre al 6 de enero (de 2027)"
  if ((m = t.match(new RegExp(`\\b(?:del?|desde el)\\s+(\\d{1,2})\\s*(?:de\\s+)?(${MES_RE})\\.?${Y}\\s*(?:al|hasta el|-|–|a)\\s*(\\d{1,2})\\s*(?:de\\s+)?(${MES_RE})\\.?${Y}`)))) {
    out.end = mkDate(m[4], MES[m[5]], m[6], today);
    out.date = mkDate(m[1], MES[m[2]], m[3] || (out.end && MES[m[2]] > MES[m[5]] ? +out.end.slice(0, 4) - 1 : out.end?.slice(0, 4)), today);
  }
  // "del 5 al 23 de diciembre", "5-23 dic", "5 y 6 de junio"
  else if ((m = t.match(new RegExp(`\\b(?:del?\\s+)?(\\d{1,2})\\s*(?:al|-|–|y|a)\\s*(\\d{1,2})\\s*(?:de\\s+)?(${MES_RE})\\b\\.?${Y}`)))) {
    out.date = mkDate(m[1], MES[m[3]], m[4], today); out.end = mkDate(m[2], MES[m[3]], m[4], today);
  }
  // "05/12 - 23/12/2026", "del 5/12 al 23/12"
  else if ((m = t.match(/\b(\d{1,2})[/.](\d{1,2})(?:[/.](\d{2,4}))?\s*(?:al|-|–|a|hasta(?: el)?)\s*(\d{1,2})[/.](\d{1,2})(?:[/.](\d{2,4}))?\b/))) {
    out.date = mkDate(m[1], m[2], m[3] || m[6], today); out.end = mkDate(m[4], m[5], m[6], today);
  }
  else {
    const all = [];
    const re1 = new RegExp(`\\b(\\d{1,2})\\s*(?:de\\s+)?(${MES_RE})\\b\\.?${Y}`, 'g');
    while ((m = re1.exec(t))) { const d = mkDate(m[1], MES[m[2]], m[3], today); if (d) all.push({ d, i: m.index }); }
    const re2 = new RegExp(`\\b(${MES_RE})\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b,?\\s*(\\d{4})?`, 'g'); // inglés: "December 5"
    while ((m = re2.exec(t))) { const d = mkDate(m[2], MES[m[1]], m[3], today); if (d) all.push({ d, i: m.index }); }
    const re3 = /\b(\d{1,2})[/.](\d{1,2})(?:[/.](\d{2,4}))?\b/g;
    while ((m = re3.exec(t))) { if (!/\d[.:]\d{2}\s*h/.test(t.slice(m.index, m.index + 8))) { const d = mkDate(m[1], m[2], m[3], today); if (d) all.push({ d, i: m.index }); } }
    if (all.length) {
      const hasta = all.find(x => /(hasta|antes del?|until|vence|caduca|ultimo dia)\s*(el\s*)?$/.test(t.slice(Math.max(0, x.i - 16), x.i).trim()));
      const ds = [...new Set(all.map(x => x.d))].sort();
      if (hasta) { out.end = hasta.d; const before = ds.filter(d => d < hasta.d); out.date = before[0] || ''; }
      else { out.date = ds[0]; if (ds.length > 1) out.end = ds[ds.length - 1]; }
    }
  }
  if (out.end && out.date && out.end < out.date) [out.date, out.end] = [out.end, out.date];
  if (out.end === out.date) out.end = '';
  // Hora: "a las 20:30", "20.30h", "20h", "8 de la tarde", "8pm" (no los horarios "de 10 a 20h")
  const th = t.replace(/\b(?:de\s+)?\d{1,2}(?:[:.]\d{2})?\s*(?:h\s*)?(?:a|-|–)\s*\d{1,2}(?:[:.]\d{2})?\s*h\b/g, ' ');
  if ((m = th.match(/\b(?:a las?\s+)?([01]?\d|2[0-3])[:.]([0-5]\d)\s*(h|hs|horas)?\b/)) && (m[3] || /a las?\s/.test(m[0]) || m[0].includes(':'))) out.time = `${pad(+m[1])}:${m[2]}`;
  else if ((m = th.match(/\b(?:a las?\s+)?([01]?\d|2[0-3])\s*(?:h|hs|horas)\b/))) out.time = `${pad(+m[1])}:00`;
  else if ((m = th.match(/\ba las?\s+(\d{1,2})\s*(?:de la\s+)?(tarde|noche|pm)\b/))) out.time = `${pad((+m[1] % 12) + 12)}:00`;
  else if ((m = th.match(/\b(\d{1,2})\s*pm\b/))) out.time = `${pad((+m[1] % 12) + 12)}:00`;
  // Lugar: "📍 Plaza Mayor", "Lugar: ...", "Dónde: ..."
  const END = '(?=\\.\\s|,\\s*(?:del?|desde|hasta|el|a las?)\\s|\\n|$|[|•·])';
  if ((m = raw.match(new RegExp(`📍\\s*([^\\n|•·]{2,80}?)${END}`))) || (m = raw.match(new RegExp(`\\b(?:Lugar|D[oó]nde|Ubicaci[oó]n|Direcci[oó]n)\\s*:\\s*([^\\n|•]{2,80}?)${END}`, 'i')))) out.place = m[1].trim().replace(/[.,;]$/, '');
  return out;
}

// Saca la URL de un texto copiado ("Mira esto https://...")
export function findUrl(s) {
  const m = String(s || '').match(/https?:\/\/[^\s<>"']+/i);
  if (m) return m[0].replace(/[).,;!?]+$/, '');
  const w = String(s || '').trim().match(/^(?:www\.)?[a-z0-9-]+(\.[a-z0-9-]+)+(\/\S*)?$/i);
  return w ? 'https://' + w[0] : '';
}

// Junta lo que devolvió el servidor al leer un enlace en los campos de un plan
export function planFromPreview(p, today = new Date()) {
  const txt = [p.title, p.description].filter(Boolean).join('\n');
  const guess = parsePlanText(txt, today);
  const s = fromIso(p.start), e = fromIso(p.end);
  const plan = {
    title: p.title || '',
    place: p.place || guess.place || '',
    address: p.address || '',
    date: s?.date || guess.date || '',
    end: e?.date || guess.end || '',
    time: s?.time || guess.time || '',
    note: p.description && p.description !== p.title ? p.description.slice(0, 600) : '',
    photo: p.photo || '',
  };
  if (plan.end && plan.end === plan.date) plan.end = '';
  // Quitamos del título el trozo de fecha o el "📍 sitio" si iba todo junto
  plan.title = plan.title.replace(/\s*📍.*$/, '').trim() || p.site || 'Plan';
  return plan;
}

// ---------------------------------------------------------------- fotos
// Se guardan comprimidas en el móvil (sirven sin internet) y se suben al servidor para el resto de la familia.
const urls = new Map();

export async function compressImage(file, max = 1280, q = 0.8) {
  let bmp;
  try { bmp = await createImageBitmap(file); }
  catch {
    bmp = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = URL.createObjectURL(file); });
  }
  const w0 = bmp.width, h0 = bmp.height, k = Math.min(1, max / Math.max(w0, h0));
  const c = document.createElement('canvas');
  c.width = Math.round(w0 * k); c.height = Math.round(h0 * k);
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
  return new Promise(res => c.toBlob(b => res(b), 'image/jpeg', q));
}

export async function storePhoto(id, blob, upload = true) {
  await meta.set('ph:' + id, blob);
  if (upload) { const out = (await meta.get('phOut')) || []; if (!out.includes(id)) { out.push(id); await meta.set('phOut', out); } }
  urls.set(id, URL.createObjectURL(blob));
}

// Sube las fotos pendientes (se llama al sincronizar)
export async function flushPhotos(base) {
  const out = (await meta.get('phOut')) || [];
  if (!out.length) return;
  const done = [];
  for (const id of out) {
    const blob = await meta.get('ph:' + id);
    if (!blob) { done.push(id); continue; }
    const r = await fetch(`${base}/photo?id=${id}`, { method: 'POST', headers: { 'Content-Type': blob.type || 'image/jpeg' }, body: blob });
    if (r.ok || r.status === 413) done.push(id);
  }
  if (done.length) await meta.set('phOut', ((await meta.get('phOut')) || []).filter(x => !done.includes(x)));
}

// URL para mostrar una foto: del móvil, o se descarga una vez y se guarda
const loading = new Map();
export function photoUrlNow(id) { return urls.get(id) || ''; }
export function photoUrl(id, base) {
  if (!id) return Promise.resolve('');
  if (urls.has(id)) return Promise.resolve(urls.get(id));
  if (loading.has(id)) return loading.get(id);
  const p = (async () => {
    let blob = await meta.get('ph:' + id);
    if (!blob && base) {
      try { const r = await fetch(`${base}/photo?id=${id}`); if (r.ok) { blob = await r.blob(); await meta.set('ph:' + id, blob); } } catch {}
    }
    if (!blob) return '';
    const u = URL.createObjectURL(blob); urls.set(id, u); return u;
  })().finally(() => loading.delete(id));
  loading.set(id, p);
  return p;
}

export async function dropPhoto(id) {
  if (!id) return;
  try { await meta.set('ph:' + id, null); } catch {}
  urls.delete(id);
}
