// Passenger account and wallet.
const express = require('express');
const rateLimit = require('express-rate-limit');
const { Transaction } = require('../models');
const wallet = require('../lib/wallet');
const payments = require('../lib/payments');
const config = require('../config');
const { asyncRoute, httpError, toPesewas, normalizePhone } = require('../lib/util');
const { requireUser } = require('../middleware/auth');
const { publicUser } = require('./auth');
const { hashPin, checkPin, validPin } = require('../lib/pins');

const router = express.Router();

router.get(
  '/me',
  requireUser(),
  asyncRoute(async (req, res) => {
    // Stay signed in while the app is used: a fresh 30-day token at most once a day
    const iat = req.session && req.session.iat;
    const renew = !iat || Date.now() / 1000 - iat > 86400;
    res.json({
      ...(renew ? { token: require('../lib/sessions').issue(req.user) } : {}),
      user: publicUser(req.user),
      settings: {
        currency: config.currency,
        paymentsMode: config.paymentsMode,
        networks: payments.PROVIDERS,
        minTopup: config.minTopup,
        maxTopup: config.maxTopup,
        ticketValidMinutes: config.ticketValidMinutes,
        passDiscountPercent: await require('../lib/passes').getDiscount(),
      },
    });
  })
);

router.patch(
  '/me',
  requireUser(),
  asyncRoute(async (req, res) => {
    const b = req.body || {};
    if (b.name != null) {
      const name = String(b.name).trim().slice(0, 80);
      if (!name) throw httpError(400, 'Please enter your name.');
      req.user.name = name;
    }
    // Passengers who signed up with email add their phone here (their mobile money number)
    if (b.phone != null && req.user.role === 'passenger') {
      if (String(b.phone).trim() === '') {
        if (!req.user.email) throw httpError(400, 'You signed up with this number, so it cannot be removed.');
        req.user.phone = undefined;
      } else {
        const phone = normalizePhone(b.phone);
        if (!phone) throw httpError(400, 'Enter a valid Ghana phone number, e.g. 024 123 4567.');
        if (phone !== req.user.phone && (await req.user.constructor.exists({ phone, _id: { $ne: req.user._id } }))) {
          throw httpError(409, 'This phone number is already used by another SwiftGo account.');
        }
        req.user.phone = phone;
      }
    }
    // PIN for quick sign-in. Changing an existing PIN needs the current one, unless they just signed in with an emailed code.
    if (b.pin != null && req.user.role === 'passenger') {
      if (!validPin(b.pin) || String(b.pin).length > 6) throw httpError(400, 'Your PIN must be 4 to 6 digits.');
      const fresh = req.user.codeLoginAt && Date.now() - req.user.codeLoginAt.getTime() < 15 * 60 * 1000;
      if (req.user.pinHash && !fresh && !checkPin(String(b.currentPin || ''), req.user.pinHash)) throw httpError(400, 'Your current PIN is not right.');
      req.user.pinHash = hashPin(b.pin);
      req.user.pinFails = 0;
      req.user.pinLockedUntil = undefined;
    }
    if (b.name == null && b.phone == null && b.pin == null) throw httpError(400, 'Nothing to save.');
    await req.user.save();
    res.json({ user: publicUser(req.user) });
  })
);

router.get(
  '/wallet',
  requireUser('passenger'),
  asyncRoute(async (req, res) => {
    const items = await Transaction.find({ user: req.user._id, status: { $ne: 'failed' } })
      .sort({ createdAt: -1 })
      .limit(60)
      .select('type amount status provider method note createdAt balanceAfter reference')
      .lean();
    res.json({ balance: req.user.balance, items });
  })
);

const topupLimit = rateLimit({ windowMs: 10 * 60 * 1000, limit: 15, standardHeaders: 'draft-7', legacyHeaders: false, message: { error: 'Too many top-up attempts. Please wait a few minutes.' } });

router.post(
  '/wallet/topups',
  requireUser('passenger'),
  topupLimit,
  asyncRoute(async (req, res) => {
    const b = req.body || {};
    const amount = toPesewas(b.amount);
    const key = String(b.key || '');
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(key)) throw httpError(400, 'Something went wrong. Please refresh and try again.');
    if (!amount || amount < config.minTopup || amount > config.maxTopup) {
      throw httpError(400, `Top up between GH₵ ${config.minTopup / 100} and GH₵ ${config.maxTopup / 100}.`);
    }
    if (req.user.balance + amount > config.maxWallet) throw httpError(400, `Your wallet can hold up to GH₵ ${config.maxWallet / 100}.`);
    const phone = normalizePhone(b.phone) || req.user.phone;
    const reference = `tu_${req.user._id}_${key}`;
    const txn = await wallet.createPendingCredit({
      user: req.user._id,
      amount,
      reference,
      provider: config.paymentsMode,
      method: String(b.network || ''),
    });
    if (txn.status !== 'pending') {
      // a retry of a top-up we already handled
      return res.json({ reference, status: txn.status, balance: (await req.user.constructor.findById(req.user._id)).balance });
    }
    let result;
    try {
      result = await payments.startTopup({ txn, phone, network: b.network });
    } catch (err) {
      await wallet.failCredit(reference, err.message);
      throw err;
    }
    let final = txn;
    if (result.status === 'success') final = await wallet.completeCredit(reference);
    if (result.status === 'failed') final = await wallet.failCredit(reference, result.message);
    const fresh = await req.user.constructor.findById(req.user._id);
    res.status(final.status === 'failed' ? 402 : 200).json({
      reference,
      status: final.status,
      message: final.status === 'failed' ? result.message || final.note : result.message,
      demo: config.paymentsMode === 'demo',
      balance: fresh.balance,
    });
  })
);

// The app checks back on a pending mobile money top-up
router.get(
  '/wallet/topups/:reference',
  requireUser('passenger'),
  asyncRoute(async (req, res) => {
    const txn = await Transaction.findOne({ reference: req.params.reference, user: req.user._id, type: 'topup' });
    if (!txn) throw httpError(404, 'Top-up not found.');
    if (txn.status === 'pending') {
      const check = await payments.checkTopup(txn.reference);
      if (check && check.status === 'success' && check.currency === 'GHS') await wallet.completeCredit(txn.reference, { expectAmount: check.amount });
      if (check && ['failed', 'abandoned', 'reversed'].includes(check.status)) await wallet.failCredit(txn.reference, `Payment ${check.status}`);
    }
    const t = await Transaction.findById(txn._id);
    const fresh = await req.user.constructor.findById(req.user._id);
    res.json({ reference: t.reference, status: t.status, balance: fresh.balance, message: t.note });
  })
);

module.exports = router;
