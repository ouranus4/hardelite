/* =========================================================
   HARDELITE — приймання заявок у Telegram

   Змінні у Vercel → Settings → Environment Variables:
     TELEGRAM_BOT_TOKEN — токен від @BotFather
     TELEGRAM_CHAT_ID   — куди слати, кілька через кому
     BLOCK_COUNTRIES    — коди країн через кому, типово RU.
                          Порожнє значення вимикає фільтр.
     ALLOWED_ORIGINS    — додаткові дозволені домени через кому

   Рубежі проти спаму, по порядку:
     1. Origin або Referer зі свого домену
     2. підписаний талон, вік 2 с – 3 год
     3. пастка company
     4. не більше 10 заявок з IP за годину
     5. посилання в імені — спам. Дивний нік чи телефон — не спам:
        заявка доходить із позначкою «Перевірте»
     6. фільтр країни за номером
   ========================================================= */

const crypto = require('crypto');

const MAX = 300;
const NL = String.fromCharCode(10);
const TICKET_MIN_MS = 2000;
const TICKET_MAX_MS = 3 * 60 * 60 * 1000;
const RATE_LIMIT = 10;
const RATE_WINDOW_MS = 60 * 60 * 1000;

const HOSTS = [
  'hard-elite.com',
  'www.hard-elite.com',
  'hardelite-bmie.vercel.app',
  'hardelite.vercel.app',
  'localhost'
];

const clean = v => String(v == null ? '' : v)
  .replace(/[\u0000-\u001F\u007F]/g, ' ')
  .trim()
  .slice(0, MAX);

const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/* ---------- рубіж 1: звідки прийшов запит ---------- */

const allowedHosts = () => HOSTS.concat(
  String(process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map(v => v.trim().replace(/^https?:\/\//, '').replace(/\/.*$/, ''))
    .filter(Boolean)
);

function originOk(req) {
  const raw = req.headers.origin || req.headers.referer || '';
  if (!raw) return false;                 // curl без заголовків — одразу повз
  let host;
  try { host = new URL(raw).hostname; } catch (_) { return false; }
  return allowedHosts().some(h => host === h || host.endsWith('.' + h));
}

/* ---------- рубіж 2: підписаний талон ---------- */

const secret = () => crypto
  .createHash('sha256')
  .update(String(process.env.TELEGRAM_BOT_TOKEN || '') + '|hardelite-lead-ticket')
  .digest();

const sign = ts => crypto
  .createHmac('sha256', secret())
  .update(String(ts))
  .digest('hex')
  .slice(0, 32);

function issueTicket() {
  const ts = Date.now();
  return ts + '.' + sign(ts);
}

function ticketOk(value) {
  const parts = String(value || '').split('.');
  if (parts.length !== 2) return false;
  const ts = Number(parts[0]);
  if (!Number.isFinite(ts)) return false;

  const age = Date.now() - ts;
  if (age < TICKET_MIN_MS || age > TICKET_MAX_MS) return false;

  const want = Buffer.from(sign(ts));
  const got = Buffer.from(String(parts[1]));
  if (want.length !== got.length) return false;
  return crypto.timingSafeEqual(want, got);
}

/* ---------- рубіж 4: ліміт на IP ---------- */
/* Пам'ять живе стільки, скільки живий інстанс Vercel. Це не повний
   захист, але відсікає серії з одного джерела, а вони саме серіями й ідуть. */

const hits = new Map();

function ipOf(req) {
  const fwd = String(req.headers['x-forwarded-for'] || '');
  return fwd.split(',')[0].trim() || String(req.socket && req.socket.remoteAddress || 'unknown');
}

function rateOk(ip) {
  const now = Date.now();
  for (const [key, list] of hits) {
    const kept = list.filter(t => now - t < RATE_WINDOW_MS);
    if (kept.length) hits.set(key, kept); else hits.delete(key);
  }
  const list = hits.get(ip) || [];
  if (list.length >= RATE_LIMIT) return false;
  list.push(now);
  hits.set(ip, list);
  return true;
}

/* ---------- рубіж 5 і 6: зміст полів ---------- */

const hasLink = s => /https?:\/\/|www\.|t\.me\/|<a\s|\[url/i.test(s);

const digitsOf = s => String(s).replace(/\D/g, '');

function blockedCountry(phone) {
  const codes = String(process.env.BLOCK_COUNTRIES == null ? 'RU' : process.env.BLOCK_COUNTRIES)
    .split(',')
    .map(v => v.trim().toUpperCase())
    .filter(Boolean);
  if (!codes.includes('RU')) return false;

  const d = digitsOf(phone);
  // російський: 11 цифр, перша 7 або 8, друга не нуль.
  // Навмисно не ловимо саму «8» на початку — частина українців
  // пише свій номер як «8 067 …».
  return d.length === 11 && /^[78]/.test(d) && d[1] !== '0';
}

const HANDLE = /^[A-Za-z0-9._]{1,40}$/;

// Люди часто вставляють посилання на профіль замість ніка — дістаємо нік.
// Посилання на допис чи Reels ніка не містить, тож лишається як є.
function toHandle(raw) {
  const m = raw.match(/(?:instagram\.com|instagr\.am|ig\.me)\/(?:_u\/|m\/|stories\/)?@?([A-Za-z0-9._]+)/i);
  if (m && !/^(p|reels?|tv|explore|share|stories|accounts)$/i.test(m[1])) return m[1];
  return raw.replace(/^[@\s]+/, '');
}

// Явний спам: відкидаємо мовчки
function looksLikeSpam({ name, phone, service, calc }) {
  if ([name, service, calc].some(hasLink)) return 'link';
  if (phone && blockedCountry(phone)) return 'country';
  return '';
}

// Схоже на помилку живої людини: надсилаємо, але з позначкою
function doubts({ instagram, phone }) {
  const list = [];
  if (!HANDLE.test(instagram)) list.push('Instagram не схожий на нік');
  if (phone) {
    const n = digitsOf(phone).length;
    if (n < 7 || n > 15) list.push('телефон не схожий на номер');
  }
  return list;
}

/* ---------- обробник ---------- */

module.exports = async (req, res) => {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatIds = String(process.env.TELEGRAM_CHAT_ID || '')
    .split(',')
    .map(v => v.trim())
    .filter(Boolean);

  if (req.method === 'GET') {
    // сторінка просить талон перед надсиланням заявки
    if (req.query && (req.query.ticket === '1' || req.query.ticket === 'true')) {
      if (!originOk(req)) {
        res.status(403).json({ ok: false, error: 'origin' });
        return;
      }
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json({ ok: true, ticket: issueTicket() });
      return;
    }

    // діагностика: чи налаштовані змінні. Токен і повні id не віддаємо
    res.status(200).json({
      ok: true,
      hasToken: Boolean(token),
      chats: chatIds.length,
      guard: true,
      shape: chatIds.map(v => ({
        valid: /^-?\d+$/.test(v),
        group: v.startsWith('-'),
        len: v.length,
        tail: v.slice(-4)
      }))
    });
    return;
  }

  if (req.method !== 'POST') {
    res.status(405).json({ ok: false, error: 'method' });
    return;
  }

  if (!originOk(req)) {
    console.warn('lead: чужий origin —', req.headers.origin || req.headers.referer || '(порожньо)');
    res.status(403).json({ ok: false, error: 'origin' });
    return;
  }

  if (!token || !chatIds.length) {
    console.error('lead: не задані TELEGRAM_BOT_TOKEN або TELEGRAM_CHAT_ID');
    res.status(500).json({ ok: false, error: 'not_configured' });
    return;
  }

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch (_) { body = {}; }
  }
  if (!body || typeof body !== 'object') body = {};

  if (!ticketOk(body.ticket)) {
    console.warn('lead: талон не пройшов');
    res.status(403).json({ ok: false, error: 'ticket' });
    return;
  }

  // пастка: поле сховане від людей, тож заповнене = робот.
  // Відповідаємо 200, щоб бот не бачив, що його впізнали.
  if (clean(body.company)) {
    console.warn('lead: спрацювала пастка');
    res.status(200).json({ ok: true });
    return;
  }

  const ip = ipOf(req);
  if (!rateOk(ip)) {
    console.warn('lead: перевищено ліміт для', ip);
    res.status(429).json({ ok: false, error: 'rate' });
    return;
  }

  const fields = {
    name: clean(body.name),
    instagram: toHandle(clean(body.instagram)),
    service: clean(body.service),
    phone: clean(body.phone),
    calc: clean(body.calc)
  };

  if (!fields.name || !fields.instagram) {
    res.status(400).json({ ok: false, error: 'required' });
    return;
  }

  const reason = looksLikeSpam(fields);
  if (reason) {
    console.warn('lead: відсіяно як спам —', reason, '|', fields.instagram, fields.phone);
    res.status(200).json({ ok: true });
    return;
  }

  const rows = ['<b>Нова заявка з сайту</b>', ''];
  rows.push('Ім’я: ' + esc(fields.name));
  rows.push('Instagram: ' + (HANDLE.test(fields.instagram) ? '@' : '') + esc(fields.instagram));
  if (fields.service) rows.push('Послуга: ' + esc(fields.service));
  if (fields.phone) rows.push('Телефон: ' + esc(fields.phone));
  if (fields.calc) rows.push('Калькулятор: ' + esc(fields.calc));
  const warn = doubts(fields);
  if (warn.length) rows.push('', '⚠️ Перевірте: ' + warn.join(', '));
  rows.push('', 'hard-elite.com');

  const text = rows.join(NL);

  const send = async chat_id => {
    const r = await fetch('https://api.telegram.org/bot' + token + '/sendMessage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id,
        text,
        parse_mode: 'HTML',
        disable_web_page_preview: true
      })
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok || !data.ok) {
      throw new Error('chat ' + chat_id + ': ' + r.status + ' ' + JSON.stringify(data));
    }
  };

  const results = await Promise.allSettled(chatIds.map(send));
  const failed = results.filter(x => x.status === 'rejected');

  failed.forEach(x => console.error('lead: Telegram не прийняв —', x.reason && x.reason.message));

  if (failed.length === results.length) {
    res.status(502).json({ ok: false, error: 'telegram' });
    return;
  }

  res.status(200).json({ ok: true, sent: results.length - failed.length, failed: failed.length });
};
