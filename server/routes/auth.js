// Sign-in: passengers with phone + SMS code, drivers/operators with phone + PIN.
const express = require('express');
const rateLimit = require('express-rate-limit');
const { User, Otp } = require('../models');
const otp = require('../lib/otp');
const sessions = require('../lib/sessions');
const { checkPin } = require('../lib/pins');
const config = require('../config');
const { asyncRoute, httpError, normalizePhone } = require('../lib/util');
const { requireUser } = require('../middleware/auth');

const router = express.Router();
const limit = (n, minutes, message) =>
  rateLimit({ windowMs: minutes * 60 * 1000, limit: n, standardHeaders: 'draft-7', legacyHeaders: false, message: { error: message } });

const publicUser = (u) => ({ id: String(u._id), phone: u.phone, name: u.name, role: u.role, balance: u.balance });

router.post(
  '/otp/request',
  limit(8, 15, 'Too many code requests. Please wait a few minutes and try again.'),
  asyncRoute(async (req, res) => {
    const phone = normalizePhone(req.body && req.body.phone);
    if (!phone) throw httpError(400, 'Enter a valid Ghana phone number, e.g. 024 123 4567.');
    const recent = await Otp.countDocuments({ phone, expiresAt: { $gt: new Date() } });
    if (recent >= 3) throw httpError(429, 'We have already sent you codes. Please use the latest one or wait 5 minutes.');
    const code = otp.newCode();
    await Otp.create({ phone, codeHash: otp.hash(phone, code), expiresAt: new Date(Date.now() + 5 * 60 * 1000) });
    const sent = await otp.deliver(phone, code);
    if (!sent) throw httpError(503, 'We could not send a code right now. Please try again shortly.');
    res.json({ ok: true, phone, ...(config.otpDevEcho && !config.isProduction ? { devCode: code } : {}) });
  })
);

router.post(
  '/otp/verify',
  limit(20, 15, 'Too many attempts. Please wait a few minutes and try again.'),
  asyncRoute(async (req, res) => {
    const phone = normalizePhone(req.body && req.body.phone);
    const code = String((req.body && req.body.code) || '').replace(/\D/g, '');
    if (!phone || code.length !== 6) throw httpError(400, 'Enter the 6-digit code we sent you.');
    const rec = await Otp.findOne({ phone, expiresAt: { $gt: new Date() } }).sort({ expiresAt: -1 });
    if (!rec) throw httpError(400, 'That code has expired. Please ask for a new one.');
    if (rec.attempts >= 5) throw httpError(429, 'Too many wrong tries. Please ask for a new code.');
    if (rec.codeHash !== otp.hash(phone, code)) {
      await Otp.updateOne({ _id: rec._id }, { $inc: { attempts: 1 } });
      throw httpError(400, 'That code is not right. Please check and try again.');
    }
    await Otp.deleteMany({ phone });
    let user = await User.findOne({ phone });
    if (user && user.role !== 'passenger') throw httpError(403, 'This number belongs to a SwiftGo staff account. Please use staff sign-in.');
    if (!user) user = await User.create({ phone, role: 'passenger', name: String((req.body && req.body.name) || '').trim().slice(0, 80) });
    if (user.status !== 'active') throw httpError(403, 'This account is suspended. Please contact SwiftGo support.');
    user.lastSeenAt = new Date();
    await user.save();
    res.json({ token: sessions.issue(user), user: publicUser(user), isNew: !user.name });
  })
);

router.post(
  '/staff',
  limit(10, 15, 'Too many sign-in attempts. Please wait a few minutes.'),
  asyncRoute(async (req, res) => {
    const phone = normalizePhone(req.body && req.body.phone);
    const pin = String((req.body && req.body.pin) || '');
    const user = phone && (await User.findOne({ phone, role: { $in: ['driver', 'admin'] } }));
    if (!user || !checkPin(pin, user.pinHash)) throw httpError(401, 'Phone number or PIN is not correct.');
    if (user.status !== 'active') throw httpError(403, 'This account is suspended.');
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
