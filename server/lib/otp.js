// One-time sign-in codes. Codes are stored only as a hash, expire after 5 minutes and allow 5 tries.
// Delivery:
//   arkesel  real text messages through Arkesel (Ghana). Needs ARKESEL_API_KEY; sender name from SMS_SENDER_ID.
//   console  prints the code in the server log (development only; nobody receives a text).
const crypto = require('crypto');
const config = require('../config');

const hash = (phone, code) => crypto.createHmac('sha256', config.sessionSecret || 'dev').update(`${phone}:${code}`).digest('hex');
const newCode = () => String(crypto.randomInt(0, 1000000)).padStart(6, '0');

const ARKESEL = 'https://sms.arkesel.com/api/v2';

// Send one text through Arkesel. Returns { ok, message }.
async function arkeselSend(phone, message) {
  if (!config.arkeselKey) return { ok: false, message: 'ARKESEL_API_KEY is not set' };
  try {
    const r = await fetch(`${ARKESEL}/sms/send`, {
      method: 'POST',
      headers: { 'api-key': config.arkeselKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sender: config.smsSender, message, recipients: [phone.replace(/^\+/, '')], ...(config.smsSandbox ? { sandbox: true } : {}) }),
      signal: AbortSignal.timeout(12000),
    });
    const j = await r.json().catch(() => ({}));
    if (r.ok && j.status === 'success') return { ok: true, message: config.smsSandbox ? 'Sent in Arkesel sandbox (not delivered to the phone)' : 'Sent' };
    return { ok: false, message: j.message || `Arkesel answered ${r.status}` };
  } catch (err) {
    return { ok: false, message: err.name === 'TimeoutError' ? 'Arkesel did not answer in time' : err.message };
  }
}

async function deliver(phone, code) {
  if (config.otpProvider === 'console') {
    console.log(`[otp] SwiftGo code for ${phone}: ${code}`);
    return true;
  }
  if (config.otpProvider === 'arkesel') {
    const r = await arkeselSend(phone, `Your SwiftGo code is ${code}. It expires in 5 minutes. Never share it with anyone.`);
    if (!r.ok) console.error(`[otp] Arkesel could not send to ${phone.slice(0, 7)}…: ${r.message}`);
    return r.ok;
  }
  console.error(`[otp] OTP_PROVIDER "${config.otpProvider}" is not supported; code not sent`);
  return false;
}

// SMS credit left on the Arkesel account (for the operator dashboard)
async function balance() {
  if (config.otpProvider !== 'arkesel' || !config.arkeselKey) return null;
  try {
    const r = await fetch(`${ARKESEL}/clients/balance-details`, { headers: { 'api-key': config.arkeselKey }, signal: AbortSignal.timeout(8000) });
    const j = await r.json().catch(() => ({}));
    if (j.status === 'success' && j.data) return { sms: Number(j.data.sms_balance), main: j.data.main_balance };
    return { error: j.message || `Arkesel answered ${r.status}` };
  } catch (err) {
    return { error: err.message };
  }
}

module.exports = { hash, newCode, deliver, arkeselSend, balance };
