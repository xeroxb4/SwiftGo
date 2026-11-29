// Signed sign-in tokens: base64url(payload).base64url(HMAC-SHA256). No database lookup needed to read one;
// each user also has a `tokenVersion`, so signing out everywhere just bumps the number.
const crypto = require('crypto');
const config = require('../config');

const b64 = (buf) => Buffer.from(buf).toString('base64url');

function issue(user) {
  const payload = {
    sub: String(user._id),
    role: user.role,
    v: user.tokenVersion || 0,
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + config.sessionDays * 86400,
  };
  const body = b64(JSON.stringify(payload));
  const sig = b64(crypto.createHmac('sha256', config.sessionSecret).update(body).digest());
  return `${body}.${sig}`;
}

function read(token) {
  if (!token || typeof token !== 'string' || !config.sessionSecret) return null;
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  const expected = b64(crypto.createHmac('sha256', config.sessionSecret).update(body).digest());
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString());
    if (!p.exp || p.exp < Date.now() / 1000) return null;
    return p;
  } catch {
    return null;
  }
}

module.exports = { issue, read };
