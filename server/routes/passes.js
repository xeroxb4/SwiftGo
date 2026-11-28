// Passenger passes: price check, buy, list, cancel upcoming days.
const express = require('express');
const { Pass, Ticket, User } = require('../models');
const passes = require('../lib/passes');
const { asyncRoute, httpError, isId } = require('../lib/util');
const { requireUser } = require('../middleware/auth');

const router = express.Router();
router.use(requireUser('passenger'));

const pick = (b) => ({ route: b.route, from: b.from, to: b.to, out: b.out, back: b.back || undefined, dates: b.dates });

// Price and seats for a pass, before paying
router.post(
  '/quote',
  asyncRoute(async (req, res) => {
    const p = await passes.plan(pick(req.body || {}));
    res.json({
      fare: p.fare,
      perTrip: p.perTrip,
      discountPercent: p.discountPercent,
      trips: p.trips,
      total: p.total,
      balance: req.user.balance,
      items: p.items.map((i) => ({ which: i.which, date: i.date, label: i.label, time: i.time, boardTime: i.boardTime, seatsLeft: i.seatsLeft })),
    });
  })
);

router.post(
  '/',
  asyncRoute(async (req, res) => {
    const b = req.body || {};
    const { pass, replay } = await passes.buy(req.user, pick(b), b.key);
    res.status(replay ? 200 : 201).json({ pass: await out(pass), balance: (await User.findById(req.user._id)).balance, replay });
  })
);

async function out(p) {
  await p.populate([
    { path: 'route', select: 'code name color' },
    { path: 'from', select: 'name' },
    { path: 'to', select: 'name' },
    { path: 'out', select: 'time direction' },
    { path: 'back', select: 'time direction' },
  ]);
  const tks = await Ticket.find({ pass: p._id }).select('status validFrom expiresAt serviceDate from code usedAt').sort({ validFrom: 1 }).lean();
  const now = new Date();
  const next = tks.find((t) => t.status === 'issued' && t.expiresAt > now);
  return {
    id: String(p._id),
    status: p.status,
    route: p.route && { id: String(p.route._id), code: p.route.code, name: p.route.name, color: p.route.color },
    from: p.from && p.from.name,
    to: p.to && p.to.name,
    outTime: p.out && p.out.time,
    backTime: p.back ? p.back.time : null,
    dates: p.dates,
    trips: p.trips,
    perTrip: p.perTrip,
    total: p.total,
    discountPercent: p.discountPercent,
    createdAt: p.createdAt,
    counts: {
      upcoming: tks.filter((t) => t.status === 'issued' && t.expiresAt > now).length,
      ridden: tks.filter((t) => t.status === 'used').length,
      refunded: tks.filter((t) => t.status === 'refunded').length,
    },
    canCancel: tks.some((t) => t.status === 'issued' && t.validFrom > now),
    next: next ? { id: String(next._id), validFrom: next.validFrom, date: next.serviceDate, code: next.code } : null,
  };
}

router.get(
  '/',
  asyncRoute(async (req, res) => {
    await passes.settleMissed({ user: req.user._id });
    const list = await Pass.find({ user: req.user._id }).sort({ createdAt: -1 }).limit(20);
    const items = [];
    for (const p of list) items.push(await out(p));
    res.json({ passes: items });
  })
);

router.post(
  '/:id/cancel',
  asyncRoute(async (req, res) => {
    if (!isId(req.params.id)) throw httpError(404, 'Pass not found.');
    const r = await passes.cancel(req.params.id, { user: req.user._id });
    res.json({ ...r, balance: (await User.findById(req.user._id)).balance });
  })
);

module.exports = router;
