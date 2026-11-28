// Wallet top-up providers.
//   demo:     credits straight away, no real money (pilots and testing). Clearly labelled in the app.
//   paystack: real mobile money (MTN, Telecel, AirtelTigo) through Paystack's Charge API + webhook.
//   off:      top-ups disabled.
const crypto = require('crypto');
const config = require('../config');
const { httpError } = require('./util');

const PROVIDERS = { mtn: 'MTN MoMo', vod: 'Telecel Cash', atl: 'AirtelTigo Money' };

async function paystack(path, body, method = 'POST') {
  const r = await fetch(`https://api.paystack.co${path}`, {
    method,
    headers: { Authorization: `Bearer ${config.paystackSecret}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok && !j.data) throw httpError(502, 'The payment service did not respond properly. Please try again.');
  return j;
}

// Start a top-up. Returns { status: 'success' | 'pending' | 'failed', message }
async function startTopup({ txn, phone, network }) {
  if (config.paymentsMode === 'off') throw httpError(503, 'Top-ups are not available yet.');
  if (config.paymentsMode === 'demo') return { status: 'success', message: 'Demo top-up: no real money was charged.' };

  if (!PROVIDERS[network]) throw httpError(400, 'Choose your mobile money network.');
  const local = '0' + phone.replace('+233', '');
  const j = await paystack('/charge', {
    email: `wallet-${phone.replace('+', '')}@swiftgo.app`,
    amount: txn.amount, // pesewas
    currency: 'GHS',
    reference: txn.reference,
    mobile_money: { phone: local, provider: network },
    metadata: { swiftgo_user: String(txn.user) },
  });
  const st = j.data && j.data.status;
  if (st === 'success') return { status: 'success', message: 'Payment received.' };
  if (st === 'failed') return { status: 'failed', message: (j.data && j.data.gateway_response) || 'The payment was declined.' };
  return { status: 'pending', message: 'Approve the payment on your phone to finish your top-up.' };
}

// Ask Paystack for the latest state of a payment (used when the app checks back)
async function checkTopup(reference) {
  if (config.paymentsMode !== 'paystack') return null;
  const j = await paystack(`/transaction/verify/${encodeURIComponent(reference)}`, null, 'GET');
  if (!j.data) return null;
  return { status: j.data.status, amount: j.data.amount, currency: j.data.currency };
}

// Paystack signs webhooks with HMAC-SHA512 of the raw body using your secret key
function verifyWebhook(rawBody, signature) {
  if (!config.paystackSecret || !signature) return false;
  const expected = crypto.createHmac('sha512', config.paystackSecret).update(rawBody).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(String(signature));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

module.exports = { startTopup, checkTopup, verifyWebhook, PROVIDERS };
