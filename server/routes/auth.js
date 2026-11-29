// Sign-in:
//   passengers  email address + emailed 6-digit code (signing in the first time creates the account),
//               or phone + SMS code once an SMS provider is connected
//   staff       phone + PIN
const express = require('express');
const rateLimit = require('express-rate-limit');
const { User, Otp } = require('../models');
const otp = require('../lib/otp');
const mail = require('../lib/mail');
const sessions = require('../lib/sessions');
const { checkPin } = require('../lib/pins');
const google = require('../lib/google');
const config = require('../config');
const { asyncRoute, httpError, normalizePhone } = require('../lib/util');
const { requireUser } = require('../middleware/auth');

const router = express.Router();
const limit = (n, minutes, message) =>
  rateLimit({ windowMs: minutes * 60 * 1000, limit: n, standardHeaders: 'draft-7', legacyHeaders: false, message: { error: message }, skip: () => process.env.NODE_ENV === 'test' }); // off only for the automated tests

const publicUser = (u) => ({ id: String(u._id), phone: u.phone || '', email: u.email || '', name: u.name, role: u.role, balance: u.balance, hasPin: u.role === 'passenger' ? !!u.pinHash : undefined, google: !!u.googleSub });
const normalizeEmail = (v) => {
  const e = String(v || '').trim().toLowerCase();
  return e.length <= 120 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e) ? e : null;
};
const showCode = (code) => (config.otpDevEcho && !config.isProduction ? { devCode: code } : {});

// Make and store a code for `to` (phone or email). At most 3 live codes per address.
async function newCodeFor(to) {
  const live = await Otp.countDocuments({ to, expiresAt: { $gt: new Date() } });
  if (live >= 3) throw httpError(429, 'We have already sent you codes. Please use the latest one or wait 5 minutes.');
  const code = otp.newCode();
  await Otp.create({ to, codeHash: otp.hash(to, code), expiresAt: new Date(Date.now() + 5 * 60 * 1000) });
  return code;
}
// Check a code; on success all codes for `to` are used up
async function checkCode(to, code) {
  const rec = await Otp.findOne({ to, expiresAt: { $gt: new Date() } }).sort({ expiresAt: -1 });
  if (!rec) throw httpError(400, 'That code has expired. Please ask for a new one.');
  if (rec.attempts >= 5) throw httpError(429, 'Too many wrong tries. Please ask for a new code.');
  if (rec.codeHash !== otp.hash(to, code)) {
    await Otp.updateOne({ _id: rec._id }, { $inc: { attempts: 1 } });
    throw httpError(400, 'That code is not right. Please check and try again.');
  }
  await Otp.deleteMany({ to });
}
async function signedIn(res, user, extra = {}) {
  if (user.status !== 'active') throw httpError(403, 'This account is suspended. Please contact SwiftGo support.');
  user.lastSeenAt = new Date();
  await user.save();
  res.json({ token: sessions.issue(user), user: publicUser(user), isNew: !user.name || !user.phone, ...extra });
}

const requestLimit = limit(8, 15, 'Too many code requests. Please wait a few minutes and try again.');
const verifyLimit = limit(20, 15, 'Too many attempts. Please wait a few minutes and try again.');

// ---------- Email (sign in or register) ----------
router.post(
  '/email/request',
  requestLimit,
  asyncRoute(async (req, res) => {
    const email = normalizeEmail(req.body && req.body.email);
    if (!email) throw httpError(400, 'Enter a valid email address, e.g. ama@gmail.com.');
    const code = await newCodeFor(email);
    const sent = await mail.sendCode(email, code);
    if (!sent.ok) {
      console.error(`[otp] email to ${email.replace(/^(.).*@/, '$1…@')} not sent: ${sent.message}`);
      throw httpError(503, 'We could not send the email right now. Please try again shortly.');
    }
    res.json({ ok: true, email, isNew: !(await User.exists({ email })), ...showCode(code) });
  })
);

router.post(
  '/email/verify',
  verifyLimit,
  asyncRoute(async (req, res) => {
    const email = normalizeEmail(req.body && req.body.email);
    const code = String((req.body && req.body.code) || '').replace(/\D/g, '');
    if (!email || code.length !== 6) throw httpError(400, 'Enter the 6-digit code we emailed you.');
    await checkCode(email, code);
    let user = await User.findOne({ email });
    if (user && user.role !== 'passenger') throw httpError(403, 'This email belongs to a SwiftGo staff account. Please use staff sign-in.');
    if (!user) {
      try {
        user = await User.create({ email, role: 'passenger' });
      } catch (err) {
        if (err.code !== 11000) throw err;
        user = await User.findOne({ email }); // created at the same moment by a double tap
      }
    }
    user.codeLoginAt = new Date();
    user.pinFails = 0;
    user.pinLockedUntil = undefined;
    await signedIn(res, user);
  })
);

// Does this email have an account, and can it sign in with a PIN? (decides which screen comes next)
router.post(
  '/email/check',
  limit(30, 15, 'Too many attempts. Please wait a few minutes and try again.'),
  asyncRoute(async (req, res) => {
    const email = normalizeEmail(req.body && req.body.email);
    if (!email) throw httpError(400, 'Enter a valid email address, e.g. ama@gmail.com.');
    const u = await User.findOne({ email, role: 'passenger' }).select('pinHash').lean();
    res.json({ email, exists: !!u, hasPin: !!(u && u.pinHash), google: !!config.googleClientId });
  })
);

// Email + PIN: quick sign-in for passengers who set a PIN. 5 wrong tries lock PIN sign-in for 15 minutes.
router.post(
  '/email/pin',
  verifyLimit,
  asyncRoute(async (req, res) => {
    const email = normalizeEmail(req.body && req.body.email);
    const pin = String((req.body && req.body.pin) || '');
    const user = email && (await User.findOne({ email, role: 'passenger' }));
    if (!user || !user.pinHash) throw httpError(400, 'Sign in with an email code first, then set a PIN.');
    if (user.pinLockedUntil && user.pinLockedUntil > new Date()) throw httpError(429, 'Too many wrong PINs. Use "Email me a code" instead, or wait 15 minutes.');
    if (!checkPin(pin, user.pinHash)) {
      user.pinFails = (user.pinFails || 0) + 1;
      if (user.pinFails >= 5) {
        user.pinFails = 0;
        user.pinLockedUntil = new Date(Date.now() + 15 * 60 * 1000);
      }
      await user.save();
      throw httpError(401, user.pinLockedUntil && user.pinLockedUntil > new Date() ? 'Too many wrong PINs. Use "Email me a code" instead, or wait 15 minutes.' : 'That PIN is not right.');
    }
    user.pinFails = 0;
    user.pinLockedUntil = undefined;
    await signedIn(res, user);
  })
);

// ---------- Continue with Google ----------
router.post(
  '/google',
  verifyLimit,
  asyncRoute(async (req, res) => {
    if (!config.googleClientId) throw httpError(400, 'Google sign-in is not switched on.');
    const g = await google.verify(req.body && req.body.credential);
    if (!g) throw httpError(401, 'Google sign-in did not work. Please try again, or use your email.');
    let user = (await User.findOne({ googleSub: g.sub })) || (await User.findOne({ email: g.email }));
    if (user && user.role !== 'passenger') throw httpError(403, 'This email belongs to a SwiftGo staff account. Please use staff sign-in.');
    if (!user) {
      try {
        user = await User.create({ email: g.email, name: g.name, googleSub: g.sub, role: 'passenger' });
      } catch (err) {
        if (err.code !== 11000) throw err;
        user = await User.findOne({ email: g.email });
      }
    }
    if (!user.googleSub) user.googleSub = g.sub;
    if (!user.name && g.name) user.name = g.name;
    await signedIn(res, user);
  })
);

// ---------- Phone + SMS (used once an SMS provider is connected) ----------
router.post(
  '/otp/request',
  requestLimit,
  asyncRoute(async (req, res) => {
    const phone = normalizePhone(req.body && req.body.phone);
    if (!phone) throw httpError(400, 'Enter a valid Ghana phone number, e.g. 024 123 4567.');
    const code = await newCodeFor(phone);
    const sent = await otp.deliver(phone, code);
    if (!sent) throw httpError(503, 'We could not send a code right now. Please try again shortly.');
    res.json({ ok: true, phone, ...showCode(code) });
  })
);

router.post(
  '/otp/verify',
  verifyLimit,
  asyncRoute(async (req, res) => {
    const phone = normalizePhone(req.body && req.body.phone);
    const code = String((req.body && req.body.code) || '').replace(/\D/g, '');
    if (!phone || code.length !== 6) throw httpError(400, 'Enter the 6-digit code we sent you.');
    await checkCode(phone, code);
    let user = await User.findOne({ phone });
    if (user && user.role !== 'passenger') throw httpError(403, 'This number belongs to a SwiftGo staff account. Please use staff sign-in.');
    if (!user) user = await User.create({ phone, role: 'passenger', name: String((req.body && req.body.name) || '').trim().slice(0, 80) });
    await signedIn(res, user);
  })
);

// ---------- Staff: phone + PIN ----------
router.post(
  '/staff',
  limit(10, 15, 'Too many sign-in attempts. Please wait a few minutes.'),
  asyncRoute(async (req, res) => {
    const phone = normalizePhone(req.body && req.body.phone);
    const pin = String((req.body && req.body.pin) || '');
    const user = phone && (await User.findOne({ phone, role: { $in: ['driver', 'admin'] } }));
    if (!user || !checkPin(pin, user.pinHash)) throw httpError(401, 'Phone number or PIN is not correct.');
    if (user.status !== 'active') throw httpError(403, user.status === 'removed' ? 'This account has been closed.' : 'This account is suspended. Please speak to your operator.');
    user.lastSeenAt = new Date();
    await user.save();
    res.json({ token: sessions.issue(user), user: publicUser(user) });
  })
);

// Sign out on every device
router.post(
  '/signout-all',
  requireUser(),
  asyncRoute(async (req, res) => {
    await User.updateOne({ _id: req.user._id }, { $inc: { tokenVersion: 1 } });
    res.json({ ok: true });
  })
);

module.exports = router;
module.exports.publicUser = publicUser;
module.exports.normalizeEmail = normalizeEmail;
