// PINs for drivers and operators, stored with scrypt (slow on purpose, salted).
const crypto = require('crypto');

function hashPin(pin) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(String(pin), salt, 32);
  return `s1$${salt.toString('base64')}$${key.toString('base64')}`;
}

function checkPin(pin, stored) {
  const [v, s, k] = String(stored || '').split('$');
  if (v !== 's1' || !s || !k) return false;
  const key = crypto.scryptSync(String(pin), Buffer.from(s, 'base64'), 32);
  const want = Buffer.from(k, 'base64');
  return want.length === key.length && crypto.timingSafeEqual(key, want);
}

const validPin = (pin) => /^\d{4,8}$/.test(String(pin || ''));

module.exports = { hashPin, checkPin, validPin };
