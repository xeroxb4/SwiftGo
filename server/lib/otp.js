// One-time sign-in codes. Codes are stored only as a hash, expire after 5 minutes and allow 5 tries.
// Delivery: "console" prints to the server log (development). Add an SMS provider here for production.
const crypto = require('crypto');
const config = require('../config');

const hash = (phone, code) => crypto.createHmac('sha256', config.sessionSecret || 'dev').update(`${phone}:${code}`).digest('hex');
const newCode = () => String(crypto.randomInt(0, 1000000)).padStart(6, '0');

async function deliver(phone, code) {
  if (config.otpProvider === 'console') {
    console.log(`[otp] SwiftGo code for ${phone}: ${code}`);
    return true;
  }
  // An SMS provider (e.g. mNotify or Hubtel) goes here once an account exists.
  console.error(`[otp] OTP_PROVIDER "${config.otpProvider}" is not set up; code not sent`);
  return false;
}

module.exports = { hash, newCode, deliver };
