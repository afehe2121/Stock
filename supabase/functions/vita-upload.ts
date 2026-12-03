// Supabase Edge Function: vita-upload
// Takes a queued purchase-order job (table vita_jobs) and creates the purchase order in Vita Garden (Odoo 15)
// as a DRAFT. Odoo email + password come in the request, are used once and are never stored or logged.
// It only talks to the one Odoo address below, so it can't be used as an open proxy.
const ODOO = 'https://ibrand.vitacareonline.com';
const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'authorization, apikey, content-type, x-client-info',
  'access-control-allow-methods': 'POST, OPTIONS',
};
const out = (o: unknown, s = 200) => new Response(JSON.stringify(typeof o === 'object' && o !== null ? { v: VER, ...o } : o), { status: s, headers: { ...CORS, 'content-type': 'application/json' } });
class Fail extends Error {}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// v24: 15s per Odoo call, so the whole run stays well under the Supabase wall-clock limit
const T = () => AbortSignal.timeout(15000);
// v24b: version marker - shows in the job result text so the tracking screen proves which version ran
const VER = 'v28';

function jar(res: Response, j: Record<string, string>) {
  const sc: string[] = (res.headers as any).getSetCookie ? (res.headers as any).getSetCookie() : [];
  for (const c of sc) { const kv = c.split(';')[0]; const i = kv.indexOf('='); if (i > 0) j[kv.slice(0, i).trim()] = kv.slice(i + 1).trim(); }
}
const ck = (j: Record<string, string>) => Object.entries(j).map(([k, v]) => k + '=' + v).join('; ');

async function odooLogin(login: string, password: string) {
  const j: Record<string, string> = {};
  let r = await fetch(ODOO + '/web/login', { redirect: 'manual', signal: T() });
  jar(r, j);
  const html = await r.text();
  const m = /name="csrf_token"\s+value="([^"]+)"/.exec(html);
  if (!m) throw new Fail('صفحة دخول فيتا مش بالشكل المتوقع (مفيش csrf).');
  r = await fetch(ODOO + '/web/login', {
    method: 'POST', redirect: 'manual', signal: T(),
    headers: { cookie: ck(j), 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ csrf_token: m[1], login, password, redirect: '' }).toString(),
  });
  jar(r, j);
  const loc = r.headers.get('location') || '';
  if (r.status >= 300 && r.status < 400) {
    if (/\/web\/login\/totp/.test(loc)) throw new Fail('حساب فيتا عليه تحقق بخطوتين (2FA)، الرفع الأوتوماتيك مش هيشتغل بيه.');
    if (/\/web\/login/.test(loc)) throw new Fail('الإيميل أو الباسورد غلط في فيتا جاردين.');
  } else {
    const t = await r.text();
    if (/alert-danger|Wrong login/i.test(t)) throw new Fail('الإيميل أو الباسورد غلط في فيتا جاردين.');
    throw new Fail('دخول فيتا رجّع رد غير متوقع (' + r.status + ').');
  }
  const si: any = await rpc(j, '/web/session/get_session_info', {});
  if (!si || !si.uid) throw new Fail('دخول فيتا ماتمّش (مفيش جلسة).');
  return j;
}

async function rpc(j: Record<string, string>, path: string, params: unknown) {
  const r = await fetch(ODOO + path, {
    method: 'POST', signal: T(),
    headers: { cookie: ck(j), 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'call', params, id: 1 }),
  });
  let d: any = null;
  try { d = await r.json(); } catch (_e) { throw new Fail('رد غير مفهوم من فيتا (' + r.status + ').'); }
  if (d.error) {
    const e = d.error;
    if (e.code === 100) throw new Fail('جلسة فيتا انتهت، جرب تاني.');
    throw new Fail('فيتا رفض: ' + String((e.data && e.data.message) || e.message || 'خطأ').slice(0, 300));
  }
  return d.result;
}
const kw = (j: Record<string, string>, model: string, method: string, args: unknown[], kwargs: Record<string, unknown> = {}) =>
  rpc(j, '/web/dataset/call_kw/' + model + '/' + method, { model, method, args, kwargs });

const esc = (s: string) => s.replace(/([\\%_])/g, '\\$1');

async function createPO(j: Record<string, string>, tag: string, vendor: string, rows: [string, number, string, string][], ref = '') {
  // v22: independent lookups run in parallel (they used to run one after another)
  const dgFields = ['picking_type_id', 'operation_type', 'company_id', 'currency_id', 'user_id', 'priority', 'flag_order_source', 'discount_type', 'wasfaty_order_type', 'state_a', 'temp'];
  const codes = [...new Set(rows.map((r) => r[0]))];
  const chunks: string[][] = [];
  for (let i = 0; i < codes.length; i += 200) chunks.push(codes.slice(i, i + 200));
  // v28: does this Odoo have the custom batch/expiry fields on purchase lines? (read-only metadata call)
  let lotT = '', expT = '';
  try { const fg: any = await kw(j, 'purchase.order.line', 'fields_get', [['ph_lot', 'ph_expiration_date']], { attributes: ['type'] }); lotT = fg && fg.ph_lot ? String(fg.ph_lot.type) : ''; expT = fg && fg.ph_expiration_date ? String(fg.ph_expiration_date.type) : ''; } catch (_e) { /* fall back to the line description */ }
  const [ex, ps, dg, prChunks]: [any[], any[], any, any[][]] = await Promise.all([
    // already created for this job? (safe retry)
    kw(j, 'purchase.order', 'search_read', [[['origin', '=', tag]]], { fields: ['name', 'state'], limit: 1 }),
    // vendor: exact name (case-insensitive), must exist, nothing is created for you
    kw(j, 'res.partner', 'search_read', [[['name', '=ilike', esc(vendor)]]], { fields: ['name', 'supplier_rank'], limit: 10 }),
    // Vita's purchase.order has required custom fields (operation type, deliver-to), so start from Odoo's own defaults
    kw(j, 'purchase.order', 'default_get', [dgFields]),
    Promise.all(chunks.map((ch) => kw(j, 'product.product', 'search_read', [[['default_code', 'in', ch]]], { fields: ['default_code', 'display_name', 'uom_po_id', 'uom_id', 'product_tmpl_id', 'standard_price'] }))),
  ]);
  if (ex.length) return { name: ex[0].name, already: true, lines: rows.length };
  let partner: any = null;
  if (ps.length === 1) partner = ps[0];
  else if (ps.length > 1) { const sup = ps.filter((p) => p.supplier_rank > 0); if (sup.length === 1) partner = sup[0]; else throw new Fail('في أكتر من مورد بنفس الاسم "' + vendor + '" في فيتا، سمّيه بالظبط.'); }
  if (!partner) throw new Fail('المورد "' + vendor + '" مش موجود في فيتا جاردين. اكتب اسمه زي ما هو في فيتا.');
  const byCode = new Map<string, any[]>();
  for (const pr of prChunks) for (const p of pr) { const k = String(p.default_code); if (!byCode.has(k)) byCode.set(k, []); byCode.get(k)!.push(p); }
  const missing = codes.filter((c) => !byCode.has(c));
  const dup = codes.filter((c) => (byCode.get(c) || []).length > 1);
  if (missing.length || dup.length) {
    const parts: string[] = [];
    if (missing.length) parts.push(missing.length + ' كود مش موجود في فيتا: ' + missing.slice(0, 15).join('، ') + (missing.length > 15 ? ' ...' : ''));
    if (dup.length) parts.push(dup.length + ' كود متكرر على اكتر من منتج: ' + dup.slice(0, 10).join('، '));
    throw new Fail('ماتعملش أمر شراء. ' + parts.join(' | '));
  }
  // Price like Odoo's own purchase line: vendor price (valid date, min qty, lowest) else the product's cost (standard_price).
  // v22: sellers, company currency, UoM factors and currency rates are fetched in single batched reads, then priced locally.
  const today = new Date().toISOString().slice(0, 10);
  const orderCur = Number((dg && dg.currency_id) || 0);
  const uomIds = new Set<number>();
  for (const [c] of rows) { const p = byCode.get(c)![0]; if (p.uom_id && p.uom_po_id && p.uom_id[0] !== p.uom_po_id[0]) { uomIds.add(p.uom_id[0]); uomIds.add(p.uom_po_id[0]); } }
  const [sellers, comp, uoms]: [any[], any, any[]] = await Promise.all([
    kw(j, 'product.supplierinfo', 'search_read', [[['name', '=', partner.id]]], { fields: ['product_id', 'product_tmpl_id', 'min_qty', 'price', 'date_start', 'date_end', 'currency_id'], limit: 20000 }).catch(() => []),
    dg && dg.company_id ? kw(j, 'res.company', 'read', [[Number(dg.company_id)]], { fields: ['currency_id'] }).catch(() => []) : Promise.resolve([]),
    uomIds.size ? kw(j, 'uom.uom', 'read', [[...uomIds]], { fields: ['factor'] }).catch(() => []) : Promise.resolve([]),
  ]);
  const companyCur = comp && comp[0] && comp[0].currency_id ? comp[0].currency_id[0] : 0;
  const factor = new Map<number, number>(); for (const u of uoms) factor.set(u.id, Number(u.factor));
  const curIds = new Set<number>(); if (orderCur) curIds.add(orderCur); if (companyCur) curIds.add(companyCur);
  for (const x of sellers) if (x.currency_id) curIds.add(x.currency_id[0]);
  const rate = new Map<number, number>();
  if (curIds.size > 1) { try { for (const c of await kw(j, 'res.currency', 'read', [[...curIds]], { fields: ['rate'] })) rate.set(c.id, Number(c.rate)); } catch (_e) { /* keep prices as they are */ } }
  const toOrder = (price: number, cur: number) => {
    if (!cur || !orderCur || cur === orderCur) return price;
    const a = rate.get(cur), b = rate.get(orderCur);
    return a && b ? price * b / a : price;
  };
  const price = new Map<string, number>();
  for (const [c, q] of rows) {
    const p = byCode.get(c)![0];
    if (price.has(p.id + '|' + q)) continue;
    const ok = sellers.filter((x) => ((x.product_id && x.product_id[0] === p.id) || (!x.product_id && x.product_tmpl_id && x.product_tmpl_id[0] === p.product_tmpl_id[0]))
      && (!x.date_start || x.date_start <= today) && (!x.date_end || x.date_end >= today) && Number(x.min_qty || 0) <= q);
    if (ok.length) {
      ok.sort((a, b) => a.price - b.price);
      price.set(p.id + '|' + q, Math.round(toOrder(Number(ok[0].price), ok[0].currency_id ? ok[0].currency_id[0] : 0) * 1e6) / 1e6);
      continue;
    }
    let cost = Number(p.standard_price || 0);
    if (p.uom_id && p.uom_po_id && p.uom_id[0] !== p.uom_po_id[0]) {
      const f1 = factor.get(p.uom_id[0]), f2 = factor.get(p.uom_po_id[0]);
      if (f1 && f2) cost = cost * f1 / f2;
    }
    if (cost && companyCur && orderCur && companyCur !== orderCur) cost = toOrder(cost, companyCur);
    price.set(p.id + '|' + q, Math.round(cost * 1e6) / 1e6);
  }
  const lines = rows.map(([c, q, b, e]) => {
    const p = byCode.get(c)![0];
    const v: Record<string, unknown> = { product_id: p.id, name: p.display_name, product_qty: q, product_uom: p.uom_po_id[0], price_unit: price.get(p.id + '|' + q) || 0 };
    if (b || e) {
      const notes: string[] = [];
      if (b) { if (lotT === 'char' || lotT === 'text') v.ph_lot = b; else notes.push('Batch: ' + b); }
      if (e) { if (expT === 'date') v.ph_expiration_date = e; else if (expT === 'datetime') v.ph_expiration_date = e + ' 00:00:00'; else notes.push('Exp: ' + e); }
      if (notes.length) v.name = p.display_name + '\n' + notes.join(' | ');
    }
    return [0, 0, v];
  });
  const vals: Record<string, unknown> = {};
  if (dg && typeof dg === 'object') for (const [k, v] of Object.entries(dg)) if (v !== null && v !== false) vals[k] = v;
  vals.partner_id = partner.id; vals.origin = tag; if (ref) vals.partner_ref = ref; vals.order_line = lines;
  const id = await kw(j, 'purchase.order', 'create', [vals]);
  const poId = Array.isArray(id) ? id[0] : id;
  const rd: any[] = await kw(j, 'purchase.order', 'read', [[poId]], { fields: ['name', 'state'] });
  return { name: rd[0] ? rd[0].name : String(poId), state: rd[0] ? rd[0].state : 'draft', lines: rows.length, vendor: partner.name };
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (req.method !== 'POST') return out({ error: 'method' }, 405);
  const url = Deno.env.get('SUPABASE_URL')!, key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
  const auth = req.headers.get('authorization') || '';
  if (!auth.startsWith('Bearer ')) return out({ error: 'no session' }, 401);
  const anon = req.headers.get('apikey') || key;
  let body: any = null;
  try { body = await req.json(); } catch (_e) { return out({ error: 'bad body' }, 400); }
  const jobId = String(body && body.job_id || ''), login = String(body && body.login || '').trim(), password = String(body && body.password || '');
  if (!UUID.test(jobId)) return out({ error: 'job_id غلط' }, 400);
  if (!login || !password || login.length > 200 || password.length > 500) return out({ error: 'اكتب إيميل وباسورد فيتا في حسابي' }, 400);
  const ur = await fetch(url + '/auth/v1/user', { headers: { apikey: anon, authorization: auth } });
  if (!ur.ok) return out({ error: 'bad session' }, 401);
  const uid = (await ur.json()).id;
  const mine = { apikey: anon, authorization: auth };
  // v22: the three checks below are independent, so start them together
  const grP = fetch(url + '/rest/v1/rpc/gate', { method: 'POST', headers: { apikey: anon, authorization: auth, 'content-type': 'application/json' }, body: '{}' });
  const jrP = fetch(url + '/rest/v1/vita_jobs?select=id,file_name,template,payload,status,result,requested_by&id=eq.' + jobId, { headers: mine });
  const pr = await fetch(url + '/rest/v1/profiles?select=status,is_admin,perms&id=eq.' + encodeURIComponent(uid), { headers: mine });
  const pj: any = await pr.json().catch(() => null);
  const p = Array.isArray(pj) ? pj[0] : null;
  const isAdm = !!p && (p.is_admin === true || p.is_admin === 'true');
  const canUp = !!p && !!p.perms && (p.perms.upload === true || p.perms.upload === 'true');
  if (!p || String(p.status).toLowerCase() !== 'active' || !(isAdm || canUp)) return out({ error: 'مفيش صلاحية رفع' }, 403);
  // v21 gate: emergency lockdown freezes this function for everyone; an admin enrolled in 2FA must be at aal2
  {
    const gr = await grP;
    if (gr.status !== 404) { // 404 = v21 SQL patch not installed yet, so there is no lockdown to apply
      const gt: any = gr.ok ? await gr.json().catch(() => null) : null;
      if (!gt) return out({ error: 'تعذر فحص حالة الأمان، جرب تاني' }, 503);
      if (gt.lockdown === true) return out({ error: 'وضع الطوارئ شغال: الرفع والمزامنة متوقفين لحد ما الأدمن يفكه', lockdown: true }, 423);
      if (gt.mfa_blocked === true) return out({ error: 'لازم تأكيد الدخول بالكود (2FA) الأول', mfa: true }, 403);
    }
  }
  const jr = await jrP;
  const jj: any = await jr.json().catch(() => null);
  const job = Array.isArray(jj) ? jj[0] : null;
  if (!job || job.requested_by !== uid) return out({ error: 'الطلب مش موجود أو مش بتاعك' }, 404);
  if (job.template !== 'po') return out({ error: 'نوع الطلب مش مدعوم' }, 400);
  if (job.status === 'done') return out({ ok: true, already: true, result: job.result });
  if (job.status === 'canceled') return out({ error: 'الطلب اتلغى', canceled: true }, 409);
  const vendor = String(job.payload && job.payload.vendor || '').trim();
  const ref = String(job.payload && job.payload.ref || '').trim().slice(0, 200);
  const rows: [string, number, string, string][] = Array.isArray(job.payload && job.payload.rows) ? job.payload.rows.map((r: any) => [String(r[0]).trim(), Number(r[1]), String(r[2] || '').trim().slice(0, 100), /^\d{4}-\d{2}-\d{2}$/.test(String(r[3] || '').trim()) ? String(r[3]).trim() : '']) : [];
  if (!vendor || !rows.length || rows.length > 3000 || rows.some((r) => !r[0] || !(r[1] > 0))) return out({ error: 'بيانات الطلب غلط' }, 400);
  if (new Set(rows.map((r) => r[0] + '|' + r[2] + '|' + r[3])).size !== rows.length) return out({ error: 'في سطر متكرر (نفس الكود والباتش والانتهاء) في الطلب' }, 400);
  const svc = { apikey: key, authorization: 'Bearer ' + key, 'content-type': 'application/json', prefer: 'return=representation' };
  const setJob = (b: Record<string, unknown>, extra = '') => fetch(url + '/rest/v1/vita_jobs?id=eq.' + jobId + extra, { method: 'PATCH', headers: svc, body: JSON.stringify({ ...b, updated_at: new Date().toISOString() }) });
  const stale = new Date(Date.now() - 5 * 60 * 1000).toISOString();
  const cl = await setJob({ status: 'running', result: null }, '&or=' + encodeURIComponent('(status.in.(queued,failed),and(status.eq.running,updated_at.lt.' + stale + '))'));
  const clTxt = await cl.text().catch(() => '');
  let cj: any = null; try { cj = JSON.parse(clTxt); } catch (_e) { cj = null; }
  if (!Array.isArray(cj) || !cj.length) {
    if (!cl.ok || !Array.isArray(cj)) return out({ error: 'تعذر حجز الطلب (' + cl.status + '): ' + clTxt.slice(0, 300) + ' · ' + VER, claim_status: cl.status }, 500);
    return out({ error: 'الطلب شغال دلوقتي، استنى.' }, 409);
  }
  try {
    const j = await odooLogin(login, password);
    // v22b: honor a cancel that landed while we were claiming the job / logging in. Checked right before
    // createPO: cancel before this point guarantees no purchase order is created. A cancel that lands
    // after createPO cannot be undone here; the job is then recorded as done with the real PO name.
    {
      const chk = await fetch(url + '/rest/v1/vita_jobs?select=status&id=eq.' + jobId, { headers: svc });
      const cs: any = await chk.json().catch(() => null);
      if (Array.isArray(cs) && cs[0] && cs[0].status === 'canceled') {
        await setJob({ status: 'canceled', result: 'اتلغى قبل إنشاء أمر الشراء. مفيش أمر اتعمل في فيتا.' });
        return out({ ok: false, canceled: true, error: 'الطلب اتلغى قبل إنشاء أمر الشراء' }, 409);
      }
    }
    const r: any = await createPO(j, 'StockApp:' + jobId, vendor, rows, ref);
    const text = (r.already ? 'أمر الشراء موجود: ' : 'اتعمل أمر شراء (مسودة): ') + r.name + ' | ' + r.lines + ' صنف · ' + VER;
    await setJob({ status: 'done', result: text });
    return out({ ok: true, po_name: r.name, lines: r.lines, already: !!r.already, result: text });
  } catch (e) {
    const msg = (e instanceof Fail ? e.message : 'خطأ غير متوقع في الاتصال بفيتا: ' + String((e as Error).message || e).slice(0, 150)) + ' · ' + VER;
    await setJob({ status: 'failed', result: msg });
    return out({ ok: false, error: msg });
  }
});
