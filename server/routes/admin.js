// Operator dashboard API: network setup, fleet, staff, passengers, money and reports.
const express = require('express');
const { User, Transaction, Stop, Route, Fare, Vehicle, Ticket, Validation } = require('../models');
const wallet = require('../lib/wallet');
const { hashPin, validPin } = require('../lib/pins');
const { pair } = require('../lib/network');
const { asyncRoute, httpError, pick, isId, normalizePhone, toPesewas } = require('../lib/util');
const { requireUser } = require('../middleware/auth');

const router = express.Router();
router.use(requireUser('admin'));

const bad = (err) => {
  if (err && err.name === 'ValidationError') return httpError(400, Object.values(err.errors)[0].message);
  if (err && err.code === 11000) return httpError(409, 'That already exists.');
  return err;
};
const save = async (fn) => {
  try {
    return await fn();
  } catch (err) {
    throw bad(err);
  }
};

// ---------- Overview ----------
router.get(
  '/overview',
  asyncRoute(async (req, res) => {
    const days = 14;
    const since = new Date();
    since.setHours(0, 0, 0, 0);
    since.setDate(since.getDate() - (days - 1));
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const byDay = (match, value) => [
      { $match: { ...match, createdAt: { $gte: since } } },
      { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } }, v: value } },
    ];
    const [fareDays, topupDays, ticketDays, valToday, passengers, wallets, vehicles, routes, recent] = await Promise.all([
      Transaction.aggregate(byDay({ type: 'fare', status: 'success' }, { $sum: { $multiply: ['$amount', -1] } })),
      Transaction.aggregate(byDay({ type: 'topup', status: 'success' }, { $sum: '$amount' })),
      Ticket.aggregate(byDay({}, { $sum: 1 })),
      Validation.aggregate([{ $match: { scannedAt: { $gte: today } } }, { $group: { _id: '$result', n: { $sum: 1 } } }]),
      User.countDocuments({ role: 'passenger' }),
      User.aggregate([{ $match: { role: 'passenger' } }, { $group: { _id: null, total: { $sum: '$balance' } } }]),
      Vehicle.countDocuments({ active: true }),
      Route.countDocuments({ active: true }),
      Transaction.find({ status: 'success' }).sort({ createdAt: -1 }).limit(8).populate('user', 'phone name').lean(),
    ]);
    const series = [];
    for (let i = 0; i < days; i++) {
      const d = new Date(since);
      d.setDate(since.getDate() + i);
      const k = d.toISOString().slice(0, 10);
      const f = (arr) => (arr.find((x) => x._id === k) || {}).v || 0;
      series.push({ day: k, fares: f(fareDays), topups: f(topupDays), tickets: f(ticketDays) });
    }
    const t = series[series.length - 1];
    res.json({
      today: { fares: t.fares, topups: t.topups, tickets: t.tickets, boarded: (valToday.find((v) => v._id === 'ok') || {}).n || 0, rejected: valToday.filter((v) => v._id !== 'ok').reduce((s, v) => s + v.n, 0) },
      totals: { passengers, walletFloat: (wallets[0] && wallets[0].total) || 0, vehicles, routes },
      series,
      recent: recent.map((x) => ({ type: x.type, amount: x.amount, at: x.createdAt, who: x.user ? x.user.name || x.user.phone : '', provider: x.provider })),
    });
  })
);

// ---------- Stops ----------
router.get('/stops', asyncRoute(async (req, res) => res.json({ items: await Stop.find().sort({ name: 1 }).lean() })));
router.post('/stops', asyncRoute(async (req, res) => res.status(201).json(await save(() => Stop.create(pick(req.body, ['name', 'area', 'lat', 'lng']))))));
router.patch(
  '/stops/:id',
  asyncRoute(async (req, res) => {
    if (!isId(req.params.id)) throw httpError(404, 'Stop not found.');
    const s = await Stop.findById(req.params.id);
    if (!s) throw httpError(404, 'Stop not found.');
    s.set(pick(req.body, ['name', 'area', 'lat', 'lng', 'active']));
    res.json(await save(() => s.save()));
  })
);
router.delete(
  '/stops/:id',
  asyncRoute(async (req, res) => {
    if (!isId(req.params.id)) throw httpError(404, 'Stop not found.');
    if (await Route.exists({ stops: req.params.id })) throw httpError(409, 'This stop is on a route. Remove it from the route first, or switch it off instead.');
    await Stop.deleteOne({ _id: req.params.id });
    res.json({ ok: true });
  })
);

// ---------- Routes ----------
router.get('/routes', asyncRoute(async (req, res) => res.json({ items: await Route.find().populate('stops', 'name area').sort({ code: 1 }).lean() })));

async function checkStops(ids) {
  if (!Array.isArray(ids) || ids.length < 2) throw httpError(400, 'A route needs at least two stops.');
  if (!ids.every(isId) || new Set(ids).size !== ids.length) throw httpError(400, 'Each stop can appear once on a route.');
  if ((await Stop.countDocuments({ _id: { $in: ids } })) !== ids.length) throw httpError(400, 'One of the stops no longer exists.');
}

router.post(
  '/routes',
  asyncRoute(async (req, res) => {
    const data = pick(req.body, ['code', 'name', 'color', 'stops', 'schedule', 'active']);
    await checkStops(data.stops);
    res.status(201).json(await save(() => Route.create(data)));
  })
);
router.patch(
  '/routes/:id',
  asyncRoute(async (req, res) => {
    if (!isId(req.params.id)) throw httpError(404, 'Route not found.');
    const r = await Route.findById(req.params.id);
    if (!r) throw httpError(404, 'Route not found.');
    const data = pick(req.body, ['code', 'name', 'color', 'stops', 'schedule', 'active']);
    if (data.stops) await checkStops(data.stops);
    r.set(data);
    const saved = await save(() => r.save());
    // fares for stops no longer on the route are removed
    const ids = saved.stops.map(String);
    await Fare.deleteMany({ route: saved._id, $or: [{ a: { $nin: ids } }, { b: { $nin: ids } }] });
    res.json(saved);
  })
);

// Fare table for a route: [{a, b, price}] (price in GH₵)
router.get(
  '/routes/:id/fares',
  asyncRoute(async (req, res) => {
    if (!isId(req.params.id)) throw httpError(404, 'Route not found.');
    const fares = await Fare.find({ route: req.params.id }).lean();
    res.json({ items: fares.map((f) => ({ a: String(f.a), b: String(f.b), price: f.price })) });
  })
);
router.put(
  '/routes/:id/fares',
  asyncRoute(async (req, res) => {
    if (!isId(req.params.id)) throw httpError(404, 'Route not found.');
    const route = await Route.findById(req.params.id).lean();
    if (!route) throw httpError(404, 'Route not found.');
    const onRoute = new Set(route.stops.map(String));
    const items = Array.isArray(req.body && req.body.items) ? req.body.items : [];
    const ops = [];
    for (const it of items) {
      if (!onRoute.has(String(it.a)) || !onRoute.has(String(it.b)) || it.a === it.b) continue;
      const [a, b] = pair(it.a, it.b);
      if (it.price === '' || it.price == null) {
        ops.push({ deleteOne: { filter: { route: route._id, a, b } } });
        continue;
      }
      const price = toPesewas(it.price);
      if (price == null || price < 0 || price > 100000) throw httpError(400, 'Fares must be between GH₵ 0 and GH₵ 1,000.');
      ops.push({ updateOne: { filter: { route: route._id, a, b }, update: { $set: { price } }, upsert: true } });
    }
    if (ops.length) await Fare.bulkWrite(ops);
    res.json({ ok: true, saved: ops.length });
  })
);

// ---------- Vehicles ----------
router.get('/vehicles', asyncRoute(async (req, res) => res.json({ items: await Vehicle.find().populate('route', 'code name').sort({ label: 1, plate: 1 }).lean() })));
router.post('/vehicles', asyncRoute(async (req, res) => res.status(201).json(await save(() => Vehicle.create(pick(req.body, ['plate', 'label', 'capacity', 'route', 'active']))))));
router.patch(
  '/vehicles/:id',
  asyncRoute(async (req, res) => {
    if (!isId(req.params.id)) throw httpError(404, 'Vehicle not found.');
    const v = await Vehicle.findById(req.params.id);
    if (!v) throw httpError(404, 'Vehicle not found.');
    const data = pick(req.body, ['plate', 'label', 'capacity', 'route', 'active']);
    if (data.route === '') data.route = null;
    v.set(data);
    res.json(await save(() => v.save()));
  })
);

// ---------- Staff (drivers and operators) ----------
const staffOut = (u) => ({ id: String(u._id), phone: u.phone, name: u.name, role: u.role, status: u.status, lastSeenAt: u.lastSeenAt });
router.get('/staff', asyncRoute(async (req, res) => res.json({ items: (await User.find({ role: { $in: ['driver', 'admin'] } }).sort({ role: 1, name: 1 })).map(staffOut) })));
router.post(
  '/staff',
  asyncRoute(async (req, res) => {
    const b = req.body || {};
    const phone = normalizePhone(b.phone);
    if (!phone) throw httpError(400, 'Enter a valid Ghana phone number.');
    if (!['driver', 'admin'].includes(b.role)) throw httpError(400, 'Choose driver or operator.');
    if (!validPin(b.pin)) throw httpError(400, 'The PIN must be 4 to 8 digits.');
    if (await User.exists({ phone })) throw httpError(409, 'This phone number already has an account.');
    const u = await save(() => User.create({ phone, name: String(b.name || '').trim().slice(0, 80), role: b.role, pinHash: hashPin(b.pin) }));
    res.status(201).json(staffOut(u));
  })
);
router.patch(
  '/staff/:id',
  asyncRoute(async (req, res) => {
    if (!isId(req.params.id)) throw httpError(404, 'Staff member not found.');
    const u = await User.findOne({ _id: req.params.id, role: { $in: ['driver', 'admin'] } });
    if (!u) throw httpError(404, 'Staff member not found.');
    const b = req.body || {};
    if (String(u._id) === String(req.user._id) && (b.status === 'suspended' || (b.role && b.role !== 'admin'))) throw httpError(400, 'You cannot suspend or demote your own account.');
    if (b.name != null) u.name = String(b.name).trim().slice(0, 80);
    if (['driver', 'admin'].includes(b.role)) u.role = b.role;
    if (['active', 'suspended'].includes(b.status)) {
      u.status = b.status;
      if (b.status === 'suspended') u.tokenVersion += 1; // signs them out everywhere
    }
    if (b.pin != null) {
      if (!validPin(b.pin)) throw httpError(400, 'The PIN must be 4 to 8 digits.');
      u.pinHash = hashPin(b.pin);
      u.tokenVersion += 1;
    }
    await save(() => u.save());
    res.json(staffOut(u));
  })
);

// ---------- Passengers ----------
router.get(
  '/passengers',
  asyncRoute(async (req, res) => {
    const q = String(req.query.q || '').trim();
    const filter = { role: 'passenger' };
    if (q) {
      const phone = normalizePhone(q);
      filter.$or = [{ name: { $regex: q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' } }, ...(phone ? [{ phone }] : []), { phone: { $regex: q.replace(/\D/g, '') || '^$' } }];
    }
    const items = await User.find(filter).sort({ createdAt: -1 }).limit(100).select('phone name balance status createdAt lastSeenAt').lean();
    res.json({ items });
  })
);
router.patch(
  '/passengers/:id',
  asyncRoute(async (req, res) => {
    if (!isId(req.params.id)) throw httpError(404, 'Passenger not found.');
    const u = await User.findOne({ _id: req.params.id, role: 'passenger' });
    if (!u) throw httpError(404, 'Passenger not found.');
    if (['active', 'suspended'].includes(req.body && req.body.status)) {
      u.status = req.body.status;
      if (u.status === 'suspended') u.tokenVersion += 1;
    }
    await u.save();
    res.json({ ok: true, status: u.status });
  })
);
// Manual wallet correction, with a reason (kept in the ledger)
router.post(
  '/passengers/:id/adjust',
  asyncRoute(async (req, res) => {
    if (!isId(req.params.id)) throw httpError(404, 'Passenger not found.');
    const u = await User.findOne({ _id: req.params.id, role: 'passenger' });
    if (!u) throw httpError(404, 'Passenger not found.');
    const amount = toPesewas(req.body && req.body.amount);
    const note = String((req.body && req.body.note) || '').trim().slice(0, 200);
    const key = String((req.body && req.body.key) || '');
    if (!amount || Math.abs(amount) > 100000) throw httpError(400, 'Enter an amount between -GH₵ 1,000 and GH₵ 1,000 (not zero).');
    if (!note) throw httpError(400, 'Give a reason for the adjustment.');
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(key)) throw httpError(400, 'Something went wrong. Please refresh and try again.');
    const reference = `adj_${u._id}_${key}`;
    if (amount > 0) {
      await wallet.createPendingCredit({ user: u._id, amount, reference, provider: 'admin', type: 'adjustment', note });
      await Transaction.updateOne({ reference }, { by: req.user._id });
      await wallet.completeCredit(reference);
    } else {
      const done = await User.findOneAndUpdate({ _id: u._id, balance: { $gte: -amount } }, { $inc: { balance: amount } }, { returnDocument: 'after' });
      if (!done) throw httpError(400, 'The passenger does not have that much in their wallet.');
      await save(() => Transaction.create({ user: u._id, type: 'adjustment', amount, balanceAfter: done.balance, status: 'success', reference, provider: 'admin', note, by: req.user._id }));
    }
    res.json({ ok: true, balance: (await User.findById(u._id)).balance });
  })
);

// ---------- Money and tickets ----------
router.get(
  '/transactions',
  asyncRoute(async (req, res) => {
    const f = {};
    if (['topup', 'fare', 'refund', 'adjustment'].includes(req.query.type)) f.type = req.query.type;
    if (['pending', 'success', 'failed'].includes(req.query.status)) f.status = req.query.status;
    const items = await Transaction.find(f).sort({ createdAt: -1 }).limit(200).populate('user', 'phone name').lean();
    res.json({ items });
  })
);
router.get(
  '/tickets',
  asyncRoute(async (req, res) => {
    const f = {};
    if (['issued', 'used', 'expired', 'refunded'].includes(req.query.status)) f.status = req.query.status;
    if (req.query.code) f.code = String(req.query.code).toUpperCase().trim();
    const items = await Ticket.find(f)
      .sort({ createdAt: -1 })
      .limit(200)
      .select('-token')
      .populate([{ path: 'user', select: 'phone name' }, { path: 'route', select: 'code' }, { path: 'from', select: 'name' }, { path: 'to', select: 'name' }, { path: 'vehicle', select: 'plate label' }])
      .lean();
    res.json({ items });
  })
);
// Refund an unused ticket to the passenger's wallet
router.post(
  '/tickets/:id/refund',
  asyncRoute(async (req, res) => {
    if (!isId(req.params.id)) throw httpError(404, 'Ticket not found.');
    const t = await Ticket.findOneAndUpdate({ _id: req.params.id, status: { $in: ['issued', 'expired'] } }, { status: 'refunded' }, { returnDocument: 'after' });
    if (!t) throw httpError(409, 'Only unused tickets can be refunded.');
    await wallet.refund({ user: t.user, amount: t.fare, reference: `rf_${t._id}`, ticket: t._id, note: String((req.body && req.body.note) || 'Refunded by operator').slice(0, 200), by: req.user._id });
    res.json({ ok: true });
  })
);
router.get(
  '/validations',
  asyncRoute(async (req, res) => {
    const items = await Validation.find()
      .sort({ scannedAt: -1 })
      .limit(200)
      .populate([{ path: 'vehicle', select: 'plate label' }, { path: 'driver', select: 'name phone' }, { path: 'ticket', select: 'code fare' }])
      .lean();
    res.json({ items });
  })
);

module.exports = router;
