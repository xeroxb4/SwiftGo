// Turning phone alerts on and off (passengers)
const express = require('express');
const { PushSub } = require('../models');
const push = require('../lib/push');
const { asyncRoute, httpError } = require('../lib/util');
const { requireUser } = require('../middleware/auth');

const router = express.Router();

router.get('/key', asyncRoute(async (req, res) => res.json({ key: await push.publicKey() })));

router.post(
  '/subscribe',
  requireUser('passenger'),
  asyncRoute(async (req, res) => {
    const s = (req.body && req.body.subscription) || {};
    const endpoint = String(s.endpoint || '');
    if (!/^https:\/\/[^\s]{10,800}$/.test(endpoint) || !s.keys || !s.keys.p256dh || !s.keys.auth) throw httpError(400, 'This phone could not turn on alerts.');
    await PushSub.updateOne(
      { endpoint },
      { $set: { user: req.user._id, keys: { p256dh: String(s.keys.p256dh).slice(0, 200), auth: String(s.keys.auth).slice(0, 100) }, ua: String(req.get('user-agent') || '').slice(0, 200) } },
      { upsert: true }
    );
    res.json({ ok: true });
  })
);

router.post(
  '/unsubscribe',
  requireUser('passenger'),
  asyncRoute(async (req, res) => {
    const endpoint = String((req.body && req.body.endpoint) || '');
    if (endpoint) await PushSub.deleteOne({ endpoint, user: req.user._id });
    res.json({ ok: true });
  })
);

module.exports = router;
