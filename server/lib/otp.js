// One-time sign-in codes. Codes are stored only as a hash, expire after 5 minutes and allow 5 tries.
// Delivery:
//   mnotify  real text messages through mNotify (Ghana). Needs MNOTIFY_API_KEY; sender name from SMS_SENDER_ID.
//   console  prints the code in the server log (development only; nobody receives a text).
const crypto = require('crypto');
const config = require('../config');

const hash = (phone, code) => crypto.createHmac('sha256', config.sessionSecret || 'dev').update(`${phone}:${code}`).digest('hex');
const newCode = () => String(crypto.randomInt(0, 1000000)).padStart(6, '0');

const MNOTIFY = 'https://api.mnotify.com/api';
const local = (phone) => phone.replace(/^\+233/, '0'); // mNotify takes Ghana numbers as 0XXXXXXXXX
const keyQ = () => `key=${encodeURIComponent(config.mnotifyKey)}`;

// Send one text through mNotify. Returns { ok, message }. The key is never written to the log.
async function mnotifySend(phone, message) {
  if (!config.mnotifyKey) return { ok: false, message: 'MNOTIFY_API_KEY is not set' };
  try {
    const r = await fetch(`${MNOTIFY}/sms/quick?${keyQ()}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ recipient: [local(phone)], sender: config.smsSender, message, is_schedule: false, schedule_date: '' }),
      signal: AbortSignal.timeout(12000),
    });
    const j = await r.json().catch(() => ({}));
    if (r.ok && j.status === 'success') return { ok: true, message: 'Sent' };
    if (r.status === 401) return { ok: false, message: config.mnotifyKey.includes('*') ? 'mNotify refused the key: it looks like the masked copy (with *****) was pasted, not the real key' : `mNotify refused the key (401). Check MNOTIFY_API_KEY is the full key (${config.mnotifyKey.length} characters set)` };
    return { ok: false, message: j.message || `mNotify answered ${r.status}` };
  } catch (err) {
    return { ok: false, message: err.name === 'TimeoutError' ? 'mNotify did not answer in time' : err.message };
  }
}

async function deliver(phone, code) {
  if (config.otpProvider === 'console') {
    console.log(`[otp] SwiftGo code for ${phone}: ${code}`);
    return true;
  }
  if (config.otpProvider === 'mnotify') {
    const r = await mnotifySend(phone, `Your SwiftGo code is ${code}. It expires in 5 minutes. Never share it with anyone.`);
    if (!r.ok) console.error(`[otp] mNotify could not send to ${phone.slice(0, 7)}…: ${r.message}`);
    return r.ok;
  }
  console.error(`[otp] OTP_PROVIDER "${config.otpProvider}" is not supported; code not sent`);
  return false;
}

// SMS credit left on the mNotify account (for the operator dashboard)
async function balance() {
  if (config.otpProvider !== 'mnotify' || !config.mnotifyKey) return null;
  try {
    const r = await fetch(`${MNOTIFY}/balance/sms?${keyQ()}`, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
    const j = await r.json().catch(() => ({}));
    if (j.status === 'success') return { sms: Number(j.balance) || 0, bonus: Number(j.bonus) || 0 };
    return { error: j.message || `mNotify answered ${r.status}` };
  } catch (err) {
    return { error: err.message };
  }
}

module.exports = { hash, newCode, deliver, mnotifySend, balance };
