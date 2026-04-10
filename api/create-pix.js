/**
 * /api/create-pix
 * Single clean handler (CommonJS) - forwards to Freepay using global fetch
 */
module.exports = async function (req, res) {
  try {
    console.log('create-pix invoked', req.method);
    if (req.method === 'GET') return res.status(200).json({ ok: true });
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

    const body = req.body || {};
    try { console.log('incoming create-pix body:', JSON.stringify(body)); } catch(e) {}
    const amount = body.amount;

    // helper to parse money-like values into integer cents
    const parseMoneyToCents = v => {
      if (v == null) return null;
      if (typeof v === 'number') return Number.isInteger(v) ? v : Math.round(v * 100);
      if (typeof v === 'string') {
        const cleaned = v.replace(/[^0-9,\.]/g, '').replace(',', '.');
        const parsed = Number(cleaned);
        if (!Number.isNaN(parsed)) return Math.round(parsed * 100);
      }
      return null;
    };

    // Normalize amount to integer cents if provided directly
    let amountCents = parseMoneyToCents(amount);

    const publicKey = process.env.FREEPAY_PUBLIC_KEY || process.env.PUBLIC_KEY || process.env.FREEPAY_API_PUBLIC_KEY;
    const secretKey = process.env.FREEPAY_SECRET_KEY || process.env.SECRET_KEY || process.env.FREEPAY_API_SECRET_KEY;
    if (!publicKey || !secretKey) return res.status(500).json({ error: 'freepay_keys_missing' });

    const forwardedProto = (req.headers['x-forwarded-proto'] || '').split(',')[0] || 'https';
    const host = req.headers['x-forwarded-host'] || req.headers.host || '';
    const fallbackPostbackUrl = host ? `${forwardedProto}://${host}/api/freepay-webhook` : null;

    const auth = Buffer.from(`${publicKey}:${secretKey}`).toString('base64');

    // Build Freepay payload with normalized values according to Freepay docs
    const fpPayload = { payment_method: 'pix' };

    // postback url is marked as required in docs, so we prefer env and fallback to current host
    fpPayload.postback_url = process.env.FREEPAY_POSTBACK_URL || fallbackPostbackUrl;

    if (!fpPayload.postback_url) {
      return res.status(500).json({ error: 'freepay_postback_missing' });
    }

    // Simplificar customer para o formato básico exigido
    if (body.customer) {
      const digits = String(body.customer.document || '').replace(/\D/g, '');
      fpPayload.customer = {
        name: body.customer.name || 'Cliente',
        email: body.customer.email || 'cliente@email.com',
        phone: (body.customer.phone || '').replace(/\D/g, ''),
        document: {
          type: digits.length === 14 ? 'cnpj' : 'cpf',
          number: digits
        }
      };
    }

    // Normalize items: ensure unit_price in cents and integer quantity
    if (Array.isArray(body.items) && body.items.length) {
      const items = body.items.map(it => {
        const unit = it.unit_price;
        let unitCents = 0;
        if (typeof unit === 'number') unitCents = Number.isInteger(unit) ? unit : Math.round(unit * 100);
        else if (typeof unit === 'string') {
          const parsed = Number(unit.replace(',', '.'));
          if (!Number.isNaN(parsed)) unitCents = Math.round(parsed * 100);
        }
        const quantity = Number.isNaN(Number(it.quantity)) ? 1 : Math.max(1, parseInt(it.quantity, 10));
        return {
          name: it.name || 'item',
          quantity,
          unit_price: unitCents,
          description: it.description,
          metadata: it.metadata
        };
      });
      fpPayload.items = items;
      // compute amount from items sum (in cents)
      const sum = items.reduce((s, it) => s + (Number(it.unit_price || 0) * Number(it.quantity || 0)), 0);
      fpPayload.amount = sum;
    } else {
      // fallback to provided amount (already normalized to cents)
      // try alternate keys if amount wasn't provided directly
      if (!amountCents) {
        const altKeys = ['total','price','preco','valor','value','ida_total','volta_total','calculatedAmount','total_out','total_in'];
        for (const k of altKeys) {
          if (body[k] != null) {
            amountCents = parseMoneyToCents(body[k]);
            if (amountCents) break;
          }
        }
      }

      // also check singular item fields
      if (!amountCents && body.item) {
        const it = body.item;
        amountCents = parseMoneyToCents(it.price || it.preco || it.unit_price || it.valor || it.total);
      }

      fpPayload.amount = amountCents;
    }

    // Enviar metadata como objeto vazio para evitar erro "Feature is disabled"
    fpPayload.metadata = {};

    const _fetch = (typeof fetch !== 'undefined') ? fetch : (global && global.fetch) ? global.fetch : null;
    if (!_fetch) {
      console.error('fetch not available');
      return res.status(500).json({ error: 'fetch_not_available' });
    }

    // Heuristic: scan all string fields in the incoming body for money-like values
    // and prefer the largest detected money value when the provided amount looks wrong.
    const moneyCandidates = [];
    const moneyRegex = /(?:R\$\s*)?((?:\d{1,3}(?:[.,]\d{3})*|\d+)(?:[.,]\d{2}))/g;
    const collectStrings = (obj) => {
      if (!obj) return;
      if (typeof obj === 'string') {
        let m; while ((m = moneyRegex.exec(obj)) !== null) {
          const s = m[1];
          const cleaned = s.replace(/\./g, '').replace(',', '.');
          const v = Number(cleaned);
          if (!Number.isNaN(v)) moneyCandidates.push(Math.round(v * 100));
        }
      } else if (Array.isArray(obj)) {
        for (const it of obj) collectStrings(it);
      } else if (typeof obj === 'object') {
        for (const k of Object.keys(obj)) collectStrings(obj[k]);
      }
    };
    try { collectStrings(body); } catch (e) { console.warn('collectStrings error', e && e.stack || e); }

    // choose the largest candidate if present
    const maxDetected = moneyCandidates.length ? Math.max(...moneyCandidates) : null;
    try { console.log('detected money candidates (cents):', moneyCandidates, 'max:', maxDetected); } catch(e) {}

    // if we have items, server already set fpPayload.amount to the items sum; use it
    // otherwise, prefer an explicit amount if provided, but override it when there's
    // a larger detected amount in textual fields (common when UI prints total but sends smaller flag)
    if (fpPayload.amount && Number(fpPayload.amount) > 0) {
      // if there's a larger detected money in the body, and it exceeds the provided amount by margin, override
      if (maxDetected && maxDetected > Number(fpPayload.amount)) {
        try { console.log('Overriding provided amount', fpPayload.amount, 'with detected', maxDetected); } catch(e) {}
        fpPayload.amount = maxDetected;
      }
    } else {
      // no amount set yet; prefer explicit normalized amountCents, else detected max
      if (amountCents) fpPayload.amount = amountCents;
      else if (maxDetected) fpPayload.amount = maxDetected;
    }

    // final validation for amount
    if (!fpPayload.amount || Number(fpPayload.amount) <= 0) return res.status(400).json({ error: 'invalid_amount' });

    try { console.log('fpPayload to send:', JSON.stringify(fpPayload)); } catch(e) {}

    const resp = await _fetch('https://api.freepaybrasil.com/v1/payment-transaction/create', {
      method: 'POST',
      headers: {
        'Authorization': `Basic ${auth}`,
        'Accept': 'application/json',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(fpPayload)
    });
    const text = await resp.text();
    try { console.log('freepay response status:', resp.status, 'body:', text); } catch (e) {}
    let json;
    try { json = JSON.parse(text); } catch (e) { json = { raw: text }; }

    // Normalize Freepay response to include the fields frontend expects
    try {
      const d = json && json.data ? json.data : json || {};
      const pixObj = d.pix || d.payment || d.data || json.pix || json.payment || {};
      const normalizedPixCode = d.pixCode || d.pix_code || json.pixCode || json.pix_code || pixObj.qr_code || pixObj.qrcode || pixObj.code || pixObj.payload || null;
      const normalizedTransactionId = d.transactionId || d.id || json.transactionId || json.id || null;
      const normalizedAmount = d.calculatedAmount || d.amount || d.total || json.calculatedAmount || json.amount || json.total || null;

      if (json && typeof json === 'object') {
        json.pixCode = normalizedPixCode;
        json.pix_code = normalizedPixCode;
        json.transactionId = normalizedTransactionId;
        json.calculatedAmount = normalizedAmount;
        if (!json.data || typeof json.data !== 'object') json.data = {};
        json.data.pixCode = normalizedPixCode;
        json.data.transactionId = normalizedTransactionId;
        json.data.calculatedAmount = normalizedAmount;
      }
    } catch (e) { console.warn('normalize response error', e && e.stack || e); }

    return res.status(resp.status || 200).json(json);
  } catch (err) {
    console.error('create-pix error', err && err.stack || err);
    return res.status(500).json({ error: 'internal_error', detail: String(err) });
  }
};
