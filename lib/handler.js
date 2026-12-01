const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { db, q, one, run, ensureDb } = require('./db');

const ADMIN_KEY = process.env.ADMIN_KEY || 'splitwoi#admin';
const isProd = process.env.NODE_ENV === 'production' || !!process.env.VERCEL;
const secureFlag = isProd ? '; Secure' : '';

const send = (res, c, o, h = {}) => {
  if (typeof res.setHeader === 'function') {
    res.statusCode = c;
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    for (const [k, v] of Object.entries(h)) {
      res.setHeader(k, v);
    }
    res.end(JSON.stringify(o));
  } else {
    res.writeHead(c, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
      'Pragma': 'no-cache',
      'Expires': '0',
      ...h
    });
    res.end(JSON.stringify(o));
  }
};

const hash = (p, s = crypto.randomBytes(16).toString('hex')) => s + ':' + crypto.scryptSync(p, s, 32).toString('hex');
const check = (p, h) => hash(p, h.split(':')[0]) === h;
const num = v => Math.max(0, Math.round(Number(v) || 0));

const isAuthorizedAdmin = async (req, b) => {
  const tok = req.headers['x-admin-token'] || b?.adminToken;
  const key = req.headers['x-admin-key'];
  if (key === ADMIN_KEY) return true;
  if (!tok) return false;
  const s = await one('select token from admin_sessions where token=?', tok);
  return !!s;
};

function split(items, tax) {
  const sub = {};
  let all = 0;
  for (const it of items) {
    const p = it.people?.length ? it.people : ['Me'];
    p.forEach(n => sub[n] = (sub[n] || 0) + it.price / p.length);
    all += it.price;
  }
  const r = {};
  for (const n in sub) r[n] = Math.round(sub[n] + (all ? tax * sub[n] / all : 0));
  return r;
}

function guessCategory(text) {
  const t = text.toLowerCase();
  if (/coffee|cafe|resto|restaurant|warung|makan|food|bakery|kitchen|bistro|burger|pizza|sushi|tea|dimsum|beverage|kopi|nasi|mie|bakso|ayam|bebek|indomie/i.test(t)) return 'Food';
  if (/mart|supermarket|indomaret|alfamart|store|shop|mall|grocer|market|hypermart|carrefour|lottemart/i.test(t)) return 'Shopping';
  if (/gojek|grab|taxi|fuel|pertamina|transport|toll|parking|spbu|shell|bensin|bbm|bus|ojek|krl|mrt/i.test(t)) return 'Transport';
  if (/cinema|bioskop|xxi|game|ktv|fun|play|karaoke|bowling|esports/i.test(t)) return 'Fun';
  if (/pln|pdam|telkom|wifi|electric|water|bill|token|listrik|air|internet|pulsa|iuran/i.test(t)) return 'Bills';
  return 'Other';
}

const CATEGORIES = ['Food', 'Transport', 'Shopping', 'Fun', 'Bills', 'Other'];
const SCAN_MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
const SCAN_USER_DAILY = Math.max(0, Number(process.env.SCAN_DAILY_LIMIT ?? 5));
const SCAN_GLOBAL_DAILY = Math.max(0, Number(process.env.SCAN_GLOBAL_DAILY_LIMIT ?? 100));
const MAX_IMAGE_B64 = 4e6; // ~3MB binary, under Vercel's 4.5MB body limit

const RECEIPT_TOOL = {
  name: 'save_receipt',
  description: 'Save the data read from a receipt / bill / invoice image.',
  input_schema: {
    type: 'object',
    properties: {
      is_receipt: { type: 'boolean', description: 'false if the image is not a receipt, bill or invoice' },
      merchant: { type: 'string', description: 'Store / restaurant name' },
      date: { type: 'string', description: 'YYYY-MM-DD, empty string if not visible' },
      category: { type: 'string', enum: CATEGORIES },
      items: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            qty: { type: 'number' },
            unit_price: { type: 'number' },
            line_total: { type: 'number', description: 'qty x unit price, after item-level discount' }
          },
          required: ['name', 'qty', 'line_total']
        }
      },
      tax: { type: 'number', description: 'Tax (PPN/PB1) + service charge combined, 0 if none' },
      discount: { type: 'number', description: 'Total bill-level discount as a positive number, 0 if none' },
      total: { type: 'number', description: 'Grand total printed on the receipt, 0 if not visible' }
    },
    required: ['is_receipt', 'merchant', 'items', 'tax', 'total']
  }
};

const RECEIPT_PROMPT = `Read this receipt and call save_receipt.
Rules:
- Works for any receipt type: restaurant, minimarket, supermarket, e-commerce invoice, fuel, parking, utility bill, handwritten.
- Amounts are whole numbers with no currency symbol. In Indonesian format "." is the thousands separator and "," the decimal: "15.000" = 15000.
- One entry per purchased product. Do NOT list subtotal, tax, service, payment method, change or total as items.
- Put PPN/PB1/tax and service charge together in "tax".
- Only copy what is printed. Never guess or invent items or prices. If the image is not a receipt set is_receipt=false.`;

const wibDay = () => new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10);

// Reserve one scan from the per-user and global daily quota (atomic upsert). Refund on failure.
async function reserveScan(userId) {
  const day = wibDay();
  const bump = (uid, d) => run(
    'insert into scan_usage(day,user_id,n) values(?,?,?) on conflict(day,user_id) do update set n=max(0,n+?)',
    day, uid, Math.max(0, d), d
  );
  const read = async uid => Number((await one('select n from scan_usage where day=? and user_id=?', day, uid))?.n || 0);

  await bump(userId, 1);
  if ((await read(userId)) > SCAN_USER_DAILY) {
    await bump(userId, -1);
    throw new Error(`Batas scan AI harian tercapai (${SCAN_USER_DAILY}x/hari). Pakai scanner lokal atau isi manual.`);
  }
  await bump(0, 1);
  if ((await read(0)) > SCAN_GLOBAL_DAILY) {
    await bump(0, -1);
    await bump(userId, -1);
    throw new Error('Kuota scan AI server hari ini habis. Pakai scanner lokal atau isi manual.');
  }
  return async () => { await bump(userId, -1); await bump(0, -1); };
}

function normalizeReceipt(d) {
  const toInt = v => Math.max(0, Math.round(Number(v) || 0));
  const items = [];
  for (const it of Array.isArray(d.items) ? d.items : []) {
    const name = String(it.name || '').trim().slice(0, 80);
    const qty = Math.max(1, Math.round(Number(it.qty) || 1));
    let price = toInt(it.line_total);
    const unit = toInt(it.unit_price);
    if (!price && unit) price = unit * qty;
    if (!name || price <= 0) continue;
    items.push({ name, qty, unitPrice: unit || Math.round(price / qty), price, people: [] });
  }
  const tax = toInt(d.tax);
  const discount = toInt(d.discount);
  const printedTotal = toInt(d.total);
  const sum = items.reduce((s, i) => s + i.price, 0);
  const merchant = String(d.merchant || 'Untitled').trim().slice(0, 60) || 'Untitled';
  const date = /^\d{4}-\d{2}-\d{2}$/.test(d.date || '') ? d.date : new Date().toISOString().slice(0, 10);
  const category = CATEGORIES.includes(d.category) ? d.category : guessCategory(merchant + ' ' + items.map(i => i.name).join(' '));

  let warning = '';
  if (printedTotal && Math.abs(sum + tax - discount - printedTotal) > Math.max(500, printedTotal * 0.01)) {
    warning = `Total item + pajak (${sum + tax - discount}) beda dengan total di struk (${printedTotal}). Cek lagi item-nya.`;
  }
  return { merchant, date, category, tax, items, total: printedTotal, warning };
}

async function scanWithGemini(img) {
  if (!process.env.GEMINI_API_KEY) throw new Error('AI scan belum diaktifkan di server');
  const m = /^data:(image\/(?:jpeg|png|webp|gif));base64,([A-Za-z0-9+/=]+)$/.exec(img || '');
  if (!m) throw new Error('Format gambar tidak didukung (pakai JPG/PNG/WEBP)');
  if (m[2].length > MAX_IMAGE_B64) throw new Error('Gambar terlalu besar');

  const schema = {
    type: 'OBJECT', properties: {
      is_receipt: { type: 'BOOLEAN' }, merchant: { type: 'STRING' }, date: { type: 'STRING' },
      category: { type: 'STRING', enum: CATEGORIES },
      items: { type: 'ARRAY', items: { type: 'OBJECT', properties: {
        name: { type: 'STRING' }, qty: { type: 'NUMBER' }, unit_price: { type: 'NUMBER' }, line_total: { type: 'NUMBER' }
      }, required: ['name', 'qty', 'line_total'] } },
      tax: { type: 'NUMBER' }, discount: { type: 'NUMBER' }, total: { type: 'NUMBER' }
    }, required: ['is_receipt', 'merchant', 'items', 'tax', 'total']
  };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 25000);
  let r;
  try {
    r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(SCAN_MODEL)}:generateContent?key=${encodeURIComponent(process.env.GEMINI_API_KEY)}`, {
      method: 'POST', signal: ctrl.signal, headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [
          { inlineData: { mimeType: m[1], data: m[2] } }, { text: RECEIPT_PROMPT.replace('call save_receipt', 'return the receipt data as JSON') }
        ] }],
        generationConfig: { responseMimeType: 'application/json', responseSchema: schema, maxOutputTokens: 2000 }
      })
    });
  } catch (e) {
    throw new Error(e.name === 'AbortError' ? 'AI scan timeout' : 'AI scan tidak bisa dihubungi');
  } finally { clearTimeout(timer); }
  const d = await r.json().catch(() => ({}));
  if (!r.ok) {
    console.warn('Gemini scan error', r.status, d?.error?.message);
    throw new Error('AI scan gagal (' + r.status + ')');
  }
  const text = d.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('');
  if (!text) throw new Error('AI tidak mengembalikan data struk');
  let input;
  try { input = JSON.parse(text); } catch { throw new Error('AI mengembalikan format data yang tidak valid'); }
  if (input.is_receipt === false) throw new Error('Gambar ini sepertinya bukan struk');
  return normalizeReceipt(input);
}

async function scan(img, userId) {
  if (!process.env.GEMINI_API_KEY) throw new Error('AI scan belum diaktifkan di server');
  const refund = await reserveScan(userId);
  try { return await scanWithGemini(img); }
  catch (e) { await refund().catch(() => {}); throw e; }
}

function prep(b) {
  const items = (b.items || []).filter(i => i.name && (num(i.price) > 0 || (Number(i.qty) > 0 && Number(i.unitPrice) > 0))).map(i => {
    const qty = Math.max(1, Math.round(Number(i.qty) || 1));
    const unitPrice = Math.max(0, Math.round(Number(i.unitPrice) || 0));
    // If price not set or 0, derive from qty * unitPrice
    const price = num(i.price) > 0 ? num(i.price) : Math.round(qty * unitPrice);
    return {
      name: String(i.name).slice(0, 80),
      qty,
      unitPrice: unitPrice > 0 ? unitPrice : Math.round(price / qty),
      price,
      people: Array.isArray(i.people) ? i.people : []
    };
  });
  if (!items.length) throw new Error('Add at least one item');
  const tax = num(b.tax);
  const total = items.reduce((s, i) => s + i.price, 0) + tax;
  const sp = b.split ? 1 : 0;
  const sh = sp ? split(items, tax) : {};
  const paid_by = (b.paid_by || b.paidBy || 'Me').trim() || 'Me';
  return {
    items,
    tax,
    total,
    sp,
    sh,
    paid_by,
    merchant: (b.merchant || 'Untitled').slice(0, 60),
    date: b.date || new Date().toISOString().slice(0, 10),
    category: b.category || 'Other',
    mine: sp ? (sh.Me || 0) : total
  };
}

async function mkDebts(uid, rid, sh, paidBy = 'Me', myShare = 0, old = {}) {
  if (paidBy === 'Me') {
    // I paid the bill: friends owe me their share
    for (const n in sh) {
      if (n !== 'Me' && sh[n] > 0) {
        const oldKey = `${n}_they_owe`;
        const oldRec = old[oldKey] || old[n];
        await run(
          'insert into debts(user_id,receipt_id,friend,amount,paid,created,type) values(?,?,?,?,?,coalesce(?,date()),?)',
          uid,
          rid,
          n,
          sh[n],
          Math.min(sh[n], oldRec?.paid || 0),
          oldRec?.created || null,
          'they_owe'
        );
      }
    }
  } else {
    // A friend (paidBy) paid the bill: I owe this friend my share!
    if (myShare > 0) {
      const oldKey = `${paidBy}_i_owe`;
      const oldRec = old[oldKey] || old[paidBy];
      await run(
        'insert into debts(user_id,receipt_id,friend,amount,paid,created,type) values(?,?,?,?,?,coalesce(?,date()),?)',
        uid,
        rid,
        paidBy,
        myShare,
        Math.min(myShare, oldRec?.paid || 0),
        oldRec?.created || null,
        'i_owe'
      );
    }
  }
}

async function login(res, id) {
  const t = crypto.randomBytes(24).toString('hex');
  await run('insert into sessions values(?,?)', t, id);
  send(res, 200, { ok: 1 }, {
    'Set-Cookie': `sid=${t}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000${secureFlag}`
  });
}

const routes = {
  'POST /register': async ({ b, res }) => {
    if (!b.email || !b.name || (b.password || '').length < 6) throw new Error('Fill all fields (password min 6 chars)');
    try {
      const r = await run('insert into users(email,name,hash) values(?,?,?)', b.email.toLowerCase(), b.name, hash(b.password));
      return await login(res, r.lastInsertRowid);
    } catch {
      throw new Error('Email already registered');
    }
  },
  'POST /login': async ({ b, res }) => {
    const u = await one('select * from users where email=?', (b.email || '').toLowerCase());
    if (!u || !check(b.password || '', u.hash)) throw new Error('Wrong email or password');
    return await login(res, u.id);
  },
  'POST /logout': async ({ res, tok }) => {
    await run('delete from sessions where token=?', tok || '');
    send(res, 200, { ok: 1 }, { 'Set-Cookie': `sid=; Max-Age=0; Path=/${secureFlag}` });
  },
  'POST /forgot-password': async ({ b, res }) => {
    const email = (b.email || '').trim().toLowerCase();
    const newPass = (b.password || b.newPassword || '').trim();
    if (!email) throw new Error('Please enter your email address');
    if (newPass.length < 6) throw new Error('New password must be at least 6 characters');
    const u = await one('select * from users where email=?', email);
    if (!u) throw new Error('No account found with this email');
    await run('update users set hash=? where id=?', hash(newPass), u.id);
    return await login(res, u.id);
  },
  'GET /network-info': async ({ res }) => {
    const ips = [];
    const ifaces = os.networkInterfaces();
    for (const name in ifaces) {
      for (const iface of ifaces[name] || []) {
        if (iface.family === 'IPv4' && !iface.internal) ips.push({ name, ip: iface.address });
      }
    }
    ips.sort((a, b) => {
      const isVirt = n => /vEthernet|WSL|Hyper-V|Virtual|VMware/i.test(n);
      const isWifi = n => /wi-?fi|wireless|wlan/i.test(n);
      if (isWifi(a.name) && !isWifi(b.name)) return -1;
      if (!isWifi(a.name) && isWifi(b.name)) return 1;
      if (isVirt(a.name) && !isVirt(b.name)) return 1;
      if (!isVirt(a.name) && isVirt(b.name)) return -1;
      return 0;
    });
    send(res, 200, { port: process.env.PORT || 3000, ips, isVercel: !!process.env.VERCEL });
  },
  'GET /me': async ({ u, res }) => send(res, 200, { id: u.id, name: u.name, email: u.email }),
  'GET /receipts': async ({ u, res }) => {
    const recs = await q('select id,user_id,merchant,date,category,tax,total,my_share,is_split,items,coalesce(paid_by, \'Me\') as paid_by from receipts where user_id=? order by date desc,id desc', u.id);
    send(res, 200, recs.map(r => ({ ...r, items: JSON.parse(r.items || '[]') })));
  },
  'POST /receipts': async ({ u, b, res }) => {
    const p = prep(b);
    const r = await run('insert into receipts(user_id,merchant,date,category,tax,total,my_share,is_split,items,paid_by) values(?,?,?,?,?,?,?,?,?,?)',
      u.id, p.merchant, p.date, p.category, p.tax, p.total, p.mine, p.sp, JSON.stringify(p.items), p.paid_by);
    await mkDebts(u.id, r.lastInsertRowid, p.sh, p.paid_by, p.mine);
    send(res, 201, { id: r.lastInsertRowid, shares: p.sh });
  },
  'PUT /receipts': async ({ u, b, id, res }) => {
    const existing = await one('select id from receipts where id=? and user_id=?', id, u.id);
    if (!existing) throw new Error('Not found');
    const p = prep(b);
    const old = {};
    for (const d of await q('select * from debts where receipt_id=?', id)) {
      old[`${d.friend}_${d.type || 'they_owe'}`] = d;
      old[d.friend] = d;
    }
    await run('update receipts set merchant=?,date=?,category=?,tax=?,total=?,my_share=?,is_split=?,items=?,paid_by=? where id=? and user_id=?',
      p.merchant, p.date, p.category, p.tax, p.total, p.mine, p.sp, JSON.stringify(p.items), p.paid_by, id, u.id);
    await run('delete from debts where receipt_id=? and user_id=?', id, u.id);
    await mkDebts(u.id, id, p.sh, p.paid_by, p.mine, old);
    send(res, 200, { ok: 1 });
  },
  'DELETE /receipts': async ({ u, id, res }) => {
    await run('delete from debts where receipt_id=? and user_id=?', id, u.id);
    await run('delete from receipts where id=? and user_id=?', id, u.id);
    send(res, 200, { ok: 1 });
  },
  'GET /friends': async ({ u, res }) => send(res, 200, await q('select * from friends where user_id=? order by name', u.id)),
  'POST /friends': async ({ u, b, res }) => {
    const n = (b.name || '').trim().slice(0, 30);
    if (!n || n.toLowerCase() === 'me') throw new Error('Pick another name');
    try {
      await run('insert into friends(user_id,name) values(?,?)', u.id, n);
    } catch {
      throw new Error('Friend already exists');
    }
    send(res, 201, { ok: 1 });
  },
  'DELETE /friends': async ({ u, id, res }) => {
    await run('delete from friends where id=? and user_id=?', id, u.id);
    send(res, 200, { ok: 1 });
  },
  'GET /debts': async ({ u, res }) => send(res, 200, await q('select d.*, coalesce(d.type, \'they_owe\') as type, r.merchant, coalesce(r.paid_by, \'Me\') as paid_by from debts d join receipts r on r.id=d.receipt_id where d.user_id=? order by (d.paid>=d.amount),d.created desc', u.id)),
  'POST /pay': async ({ u, id, b, res }) => {
    const d = await one('select * from debts where id=? and user_id=?', id, u.id);
    if (!d) throw new Error('Not found');
    await run('update debts set paid=min(amount,paid+?) where id=?', b.amount == null ? d.amount : num(b.amount), id);
    send(res, 200, { ok: 1 });
  },
  'GET /report': async ({ u, res }) => {
    const monthly = await q('select substr(date,1,7) m,sum(my_share) v from receipts where user_id=? group by m order by m desc limit 6', u.id);
    const categories = await q(`select category c,sum(my_share) v from receipts where user_id=? and substr(date,1,7)=strftime('%Y-%m','now') group by c order by v desc`, u.id);
    const owedRow = await one("select coalesce(sum(amount-paid),0) v from debts where user_id=? and coalesce(type, 'they_owe')='they_owe'", u.id);
    const iOweRow = await one("select coalesce(sum(amount-paid),0) v from debts where user_id=? and type='i_owe'", u.id);
    const slow = await q(`select friend,count(*) n,sum(amount-paid) due,cast(julianday('now')-julianday(min(created)) as int) days from debts where user_id=? and paid<amount and coalesce(type, 'they_owe')='they_owe' group by friend order by days desc limit 5`, u.id);
    const iOweList = await q(`select friend,count(*) n,sum(amount-paid) due,cast(julianday('now')-julianday(min(created)) as int) days from debts where user_id=? and paid<amount and type='i_owe' group by friend order by days desc limit 5`, u.id);
    const countRow = await one('select count(*) n from receipts where user_id=?', u.id);
    send(res, 200, {
      monthly: monthly.reverse(),
      categories,
      owed: owedRow ? owedRow.v : 0,
      iOwe: iOweRow ? iOweRow.v : 0,
      slow,
      iOweList,
      count: countRow ? countRow.n : 0
    });
  },
  'POST /scan': async ({ u, b, res }) => send(res, 200, await scan(b.image, u.id))
};

async function handleAdmin({ req, res, b, parts }) {
  const action = parts[1] || '';
  const subId = Number(parts[2]) || 0;
  const subAction = parts[3] || '';

  if (req.method === 'POST' && action === 'login') {
    if ((b.key || '') !== ADMIN_KEY) return send(res, 401, { error: 'Access Denied: Invalid Security Key' });
    const tok = crypto.randomBytes(24).toString('hex');
    await run('insert into admin_sessions(token,created_at) values(?,?)', tok, new Date().toISOString());
    return send(res, 200, { ok: 1, token: tok });
  }

  // All subsequent admin routes require authorization
  if (!await isAuthorizedAdmin(req, b)) return send(res, 401, { error: 'Access Denied: Master passkey required' });

  if (req.method === 'GET' && action === 'stats') {
    const dbPath = path.join(process.cwd(), 'snapsplit.db');
    const totDebtsRow = await one('select coalesce(sum(amount),0) v from debts');
    const paidDebtsRow = await one('select coalesce(sum(paid),0) v from debts');
    const usersCountRow = await one('select count(*) c from users');
    const receiptsCountRow = await one('select count(*) c from receipts');
    const totalVolumeRow = await one('select coalesce(sum(total),0) v from receipts');
    const myShareVolumeRow = await one('select coalesce(sum(my_share),0) v from receipts');
    const sessionsCountRow = await one('select count(*) c from sessions');
    const friendsCountRow = await one('select count(*) c from friends');

    const totDebts = totDebtsRow ? totDebtsRow.v : 0;
    const paidDebts = paidDebtsRow ? paidDebtsRow.v : 0;

    return send(res, 200, {
      usersCount: usersCountRow ? usersCountRow.c : 0,
      receiptsCount: receiptsCountRow ? receiptsCountRow.c : 0,
      totalVolume: totalVolumeRow ? totalVolumeRow.v : 0,
      myShareVolume: myShareVolumeRow ? myShareVolumeRow.v : 0,
      totalDebts: totDebts,
      totalPaidDebts: paidDebts,
      unpaidDebts: totDebts - paidDebts,
      sessionsCount: sessionsCountRow ? sessionsCountRow.c : 0,
      friendsCount: friendsCountRow ? friendsCountRow.c : 0,
      uptime: Math.floor(process.uptime()),
      nodeVersion: process.version,
      memory: process.memoryUsage(),
      dbSize: fs.existsSync(dbPath) ? fs.statSync(dbPath).size : 0,
      aiScanEnabled: !!process.env.GEMINI_API_KEY,
      ocrProvider: 'Gemini ' + SCAN_MODEL + ' (JSON output)'
    });
  }

  if (req.method === 'GET' && action === 'users') {
    const users = await q(`
      select u.id, u.email, u.name,
             (select count(*) from receipts where user_id=u.id) as receipts_count,
             (select coalesce(sum(total),0) from receipts where user_id=u.id) as total_spent,
             (select count(*) from friends where user_id=u.id) as friends_count,
             (select coalesce(sum(amount - paid), 0) from debts where user_id=u.id) as debts_owed,
             (select count(*) from sessions where user_id=u.id) as sessions_count
      from users u order by u.id desc
    `);
    return send(res, 200, users);
  }

  if (req.method === 'POST' && action === 'users' && subAction === 'reset') {
    const newPass = (b.password || '').trim() || 'SplitWoi123!';
    if (newPass.length < 6) return send(res, 400, { error: 'Password min 6 characters' });
    await run('update users set hash=? where id=?', hash(newPass), subId);
    return send(res, 200, { ok: 1, message: 'Password reset successfully', newPass });
  }

  if (req.method === 'DELETE' && action === 'users') {
    await run('delete from sessions where user_id=?', subId);
    await run('delete from debts where user_id=?', subId);
    await run('delete from receipts where user_id=?', subId);
    await run('delete from friends where user_id=?', subId);
    await run('delete from users where id=?', subId);
    return send(res, 200, { ok: 1 });
  }

  if (req.method === 'GET' && action === 'receipts') {
    const recs = await q(`
      select r.id, r.user_id, u.name as user_name, u.email as user_email,
             r.merchant, r.date, r.category, r.tax, r.total, r.my_share, r.is_split, r.items,
             coalesce(r.paid_by, 'Me') as paid_by
      from receipts r
      left join users u on u.id = r.user_id
      order by r.id desc limit 60
    `);
    return send(res, 200, recs.map(r => ({ ...r, items: JSON.parse(r.items || '[]') })));
  }

  if (req.method === 'POST' && action === 'clean-sessions') {
    const r = await run('delete from sessions where user_id not in (select id from users)');
    await run('delete from admin_sessions where created_at < datetime("now", "-30 days")');
    return send(res, 200, { ok: 1, cleaned: r.changes });
  }

  if (req.method === 'GET' && action === 'export') {
    const recs = await q('select * from receipts');
    const data = {
      exportedAt: new Date().toISOString(),
      users: await q('select id, email, name from users'),
      receipts: recs.map(r => ({ ...r, items: JSON.parse(r.items || '[]') })),
      friends: await q('select * from friends'),
      debts: await q('select * from debts')
    };
    return send(res, 200, data);
  }

  return send(res, 404, { error: 'Admin endpoint not found' });
}

async function handleRequest(req, res) {
  // CORS Preflight handling
  if (req.method === 'OPTIONS') {
    if (typeof res.setHeader === 'function') {
      res.statusCode = 204;
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-admin-token, x-admin-key');
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      return res.end();
    } else {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, x-admin-token, x-admin-key',
        'Access-Control-Allow-Credentials': 'true'
      });
      return res.end();
    }
  }

  await ensureDb();

  let parts = [];
  if (req.query?.path) {
    parts = Array.isArray(req.query.path) ? req.query.path : String(req.query.path).split('/').filter(Boolean);
  }
  if (!parts.length || (parts.length === 1 && parts[0].startsWith('['))) {
    const url = new URL(req.url, 'http://localhost');
    let pathname = url.pathname;
    if (pathname.startsWith('/api/')) {
      pathname = pathname.slice(4);
    } else if (pathname === '/api') {
      pathname = '';
    }
    const urlParts = pathname.split('/').filter(Boolean);
    if (urlParts.length && !urlParts[0].startsWith('[')) {
      parts = urlParts;
    }
  }

  const id = Number(parts[1]) || 0;

  try {
    let b = req.body;
    if (b === undefined || typeof b === 'string') {
      let raw = typeof b === 'string' ? b : '';
      if (!raw && typeof req[Symbol.asyncIterator] === 'function') {
        for await (const chunk of req) {
          raw += chunk;
          if (raw.length > 12e6) throw new Error('File too large');
        }
      }
      b = raw ? JSON.parse(raw) : {};
    }

    const cookieHeader = req.headers.cookie || (req.headers.get ? req.headers.get('cookie') : '') || '';
    const tok = /sid=([a-zA-Z0-9]+)/.exec(cookieHeader)?.[1];

    if (parts[0] === 'admin') {
      return await handleAdmin({ req, res, b, parts });
    }

    let key = req.method + ' /' + (parts[0] || '');
    if (parts[0] === 'debts' && parts[2] === 'pay' && req.method === 'POST') {
      key = 'POST /pay';
    }

    const h = routes[key];
    if (!h) return send(res, 404, { error: 'Not found' });

    let u = null;
    if (!['POST /register', 'POST /login', 'POST /logout', 'POST /forgot-password', 'GET /network-info'].includes(key)) {
      u = tok ? (await one('select u.* from sessions s join users u on u.id=s.user_id where s.token=?', tok)) : null;
      if (!u) return send(res, 401, { error: 'Please log in' });
    }

    await h({ b, u, res, id, tok });
  } catch (e) {
    send(res, 400, { error: e.message });
  }
}

module.exports = { handleRequest };
