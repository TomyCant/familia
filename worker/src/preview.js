// Lee una página web (evento, Instagram, Google Maps, entradas…) y saca título, lugar, fechas e imagen.
// Las fechas en texto libre las interpreta la app; aquí se devuelven los textos y lo que la web declare.

const UA_BROWSER = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
// Instagram, Facebook o TikTok solo dan los datos de la publicación a los "lectores de enlaces"
const UA_BOT = 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)';
const BOT_HOSTS = /(^|\.)(instagram\.com|facebook\.com|fb\.watch|tiktok\.com|threads\.net|x\.com|twitter\.com)$/;

const decode = s => String(s || '')
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
  .replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');

function metaTags(html) {
  const out = {};
  const re = /<meta\s+[^>]*>/gi;
  let m;
  while ((m = re.exec(html))) {
    const tag = m[0];
    const k = (tag.match(/(?:property|name|itemprop)\s*=\s*["']([^"']+)["']/i) || [])[1];
    const v = (tag.match(/content\s*=\s*"([^"]*)"/i) || tag.match(/content\s*=\s*'([^']*)'/i) || [])[1];
    if (k && v != null && !(k.toLowerCase() in out)) out[k.toLowerCase()] = decode(v).trim();
  }
  return out;
}

// Busca objetos Event / Place / etc. en los bloques JSON-LD
function jsonLd(html) {
  const found = [];
  const re = /<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  const walk = o => {
    if (!o || typeof o !== 'object') return;
    if (Array.isArray(o)) return o.forEach(walk);
    const t = [].concat(o['@type'] || []).join(' ');
    if (/Event|Festival|Exhibition|Place|Restaurant|LocalBusiness|TouristAttraction|Museum|LodgingBusiness|FoodEstablishment|Landmark|Park/i.test(t)) found.push(o);
    if (o['@graph']) walk(o['@graph']);
  };
  while ((m = re.exec(html))) { try { walk(JSON.parse(m[1].trim())); } catch {} }
  // Preferimos un evento con fecha
  return found.find(o => o.startDate) || found[0] || null;
}

function placeOf(loc) {
  if (!loc) return { place: '', address: '' };
  if (typeof loc === 'string') return { place: loc, address: '' };
  if (Array.isArray(loc)) return placeOf(loc[0]);
  const a = loc.address;
  const address = typeof a === 'string' ? a : a ? [a.streetAddress, a.postalCode, a.addressLocality].filter(Boolean).join(', ') : '';
  return { place: loc.name || '', address };
}

const firstImage = img => !img ? '' : typeof img === 'string' ? img : Array.isArray(img) ? firstImage(img[0]) : img.url || img.contentUrl || '';

// Google Maps: el nombre del sitio va en la dirección final ( /maps/place/Nombre+del+sitio/@lat,lng )
function mapsPlace(u) {
  try {
    const url = new URL(u);
    if (!/google\.[a-z.]+$|goo\.gl$/.test(url.hostname) || !url.pathname.includes('/maps')) {
      if (url.hostname === 'maps.apple.com') return { name: url.searchParams.get('q') || url.searchParams.get('name') || '', address: url.searchParams.get('address') || '' };
      return null;
    }
    const m = url.pathname.match(/\/place\/([^/]+)/);
    if (m) return { name: decodeURIComponent(m[1].replace(/\+/g, ' ')), address: '' };
    const q = url.searchParams.get('q') || url.searchParams.get('query');
    return q ? { name: q, address: '' } : { name: '', address: '' };
  } catch { return null; }
}

// Instagram: "Nombre en Instagram: \"texto de la publicación\"" → texto
function cleanSocial(title, desc) {
  const pick = s => { const m = String(s || '').match(/[:：]\s*["“](.+)["”]\s*$/s); return m ? m[1] : ''; };
  const caption = pick(desc) || pick(title);
  const author = (String(title || '').match(/^(.+?)\s+(?:on|en)\s+(?:Instagram|Facebook|TikTok)/i) || [])[1] || '';
  return { caption, author };
}

export function extract(html, finalUrl) {
  const mt = metaTags(html);
  const ld = jsonLd(html);
  const titleTag = decode((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '').trim();
  let title = (ld && ld.name) || mt['og:title'] || mt['twitter:title'] || titleTag;
  let description = (ld && typeof ld.description === 'string' && ld.description) || mt['og:description'] || mt['description'] || mt['twitter:description'] || '';
  let { place, address } = placeOf(ld && (ld.location || (ld.address ? ld : null)));
  if (ld && !ld.startDate && !place && ld.name && /Place|Restaurant|Business|Attraction|Museum|Food|Landmark|Park|Lodging/i.test([].concat(ld['@type']).join(' '))) {
    place = ld.name; address = placeOf(ld).address;
  }
  const host = (() => { try { return new URL(finalUrl).hostname.replace(/^www\./, ''); } catch { return ''; } })();
  let text = '';
  if (BOT_HOSTS.test(host)) {
    const { caption, author } = cleanSocial(mt['og:title'] || titleTag, description);
    if (caption) { text = caption; title = caption.split(/\n|(?<=[.!?¡])\s/)[0]; description = caption; }
    if (author && !text) title = author;
  }
  const mp = mapsPlace(finalUrl);
  if (mp && mp.name) { title = mp.name; place = place || mp.name; }
  if (mp && mp.address) address = address || mp.address;
  return {
    title: decode(title).replace(/\s+/g, ' ').trim().slice(0, 140),
    description: decode(description).trim().slice(0, 1500),
    place: decode(place).trim().slice(0, 140),
    address: decode(address).trim().slice(0, 200),
    start: (ld && ld.startDate) || mt['event:start_time'] || mt['startdate'] || '',
    end: (ld && ld.endDate) || mt['event:end_time'] || mt['enddate'] || '',
    image: firstImage(ld && ld.image) || mt['og:image'] || mt['og:image:url'] || mt['twitter:image'] || '',
    site: mt['og:site_name'] || host,
    isMap: !!mp,
    url: finalUrl,
  };
}

export async function fetchPreview(rawUrl) {
  let url;
  try { url = new URL(rawUrl); } catch { return { error: 'url' }; }
  if (!/^https?:$/.test(url.protocol)) return { error: 'url' };
  const bot = BOT_HOSTS.test(url.hostname.replace(/^www\./, ''));
  const res = await fetch(url.href, {
    redirect: 'follow',
    headers: { 'User-Agent': bot ? UA_BOT : UA_BROWSER, 'Accept': 'text/html,application/xhtml+xml', 'Accept-Language': 'es-ES,es;q=0.9' },
    cf: { cacheTtl: 300 },
  });
  const type = res.headers.get('content-type') || '';
  if (type.startsWith('image/')) return { title: '', description: '', place: '', address: '', start: '', end: '', image: res.url, site: url.hostname, url: res.url };
  // Solo leemos el principio de la página (ahí están los datos)
  const reader = res.body.getReader();
  let html = '', size = 0;
  const dec = new TextDecoder();
  while (size < 1_500_000) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length; html += dec.decode(value, { stream: true });
  }
  try { reader.cancel(); } catch {}
  const out = extract(html, res.url || url.href);
  if (out.image) { try { out.image = new URL(out.image, out.url).href; } catch { out.image = ''; } }
  return out;
}

// Descarga la imagen de la página para guardarla con el plan (los enlaces de Instagram caducan)
export async function fetchImage(src) {
  try {
    const r = await fetch(src, { headers: { 'User-Agent': UA_BROWSER } });
    const type = r.headers.get('content-type') || '';
    if (!r.ok || !type.startsWith('image/')) return null;
    const buf = await r.arrayBuffer();
    if (buf.byteLength > 1_800_000) return null;
    return { type, buf };
  } catch { return null; }
}
