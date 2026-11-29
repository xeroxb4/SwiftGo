// Operator dashboard API: network setup, fleet, staff, passengers, money and reports.
const express = require('express');
const mongoose = require('mongoose');
const { User, Transaction, Stop, Route, Fare, Vehicle, Ticket, Validation, Trip, Departure, SeatCount, Pass, Setting, Rating, Report, ReportChunk, Charter, DriverDoc } = require('../models');
const charters = require('./charters');
const passes = require('../lib/passes');
const otp = require('../lib/otp');
const wallet = require('../lib/wallet');
const trips = require('../lib/trips');
const config = require('../config');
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
    await passes.settleMissed();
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
    const live = await Trip.find(trips.activeFilter()).select('boarded alighted').lean();
    const [fareDays, topupDays, ticketDays, valToday, passengers, wallets, vehicles, routes, recent] = await Promise.all([
      Transaction.aggregate(byDay({ type: 'fare', status: 'success' }, { $sum: { $multiply: ['$amount', -1] } })),
      Transaction.aggregate(byDay({ type: 'topup', status: 'success' }, { $sum: '$amount' })),
      Ticket.aggregate(byDay({}, { $sum: 1 })),
      Validation.aggregate([{ $match: { scannedAt: { $gte: today } } }, { $group: { _id: '$result', n: { $sum: 1 } } }]),
      User.countDocuments({ role: 'passenger' }),
      User.aggregate([{ $match: { role: 'passenger' } }, { $group: { _id: null, total: { $sum: '$balance' } } }]),
      Vehicle.countDocuments({ active: true }),
      Route.countDocuments({ active: true }),
      Transaction.find({ status: 'success' }).sort({ createdAt: -1 }).limit(8).populate('user', 'phone email name').lean(),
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
      live: { buses: live.length, onBoard: live.reduce((s, t) => s + Math.max(0, t.boarded - t.alighted), 0) },
      series,
      recent: recent.map((x) => ({ type: x.type, amount: x.amount, at: x.createdAt, who: x.user ? x.user.name || x.user.phone || x.user.email : '', provider: x.provider })),
    });
  })
);

// ---------- Stops ----------
router.get(
  '/stops',
  asyncRoute(async (req, res) => {
    const [items, rs] = await Promise.all([Stop.find().sort({ name: 1 }).lean(), Route.find().select('code stops').lean()]);
    res.json({ items: items.map((s) => ({ ...s, routes: rs.filter((r) => r.stops.some((x) => String(x) === String(s._id))).map((r) => r.code) })) });
  })
);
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
    const data = pick(req.body, ['code', 'name', 'color', 'stops', 'schedule', 'minutesPerStop', 'active']);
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
    const data = pick(req.body, ['code', 'name', 'color', 'stops', 'schedule', 'minutesPerStop', 'active']);
    if (data.stops) await checkStops(data.stops);
    r.set(data);
    const saved = await save(() => r.save());
    // fares for stops no longer on the route are removed
    const ids = saved.stops.map(String);
    await Fare.deleteMany({ route: saved._id, $or: [{ a: { $nin: ids } }, { b: { $nin: ids } }] });
    res.json(saved);
  })
);

router.delete(
  '/routes/:id',
  asyncRoute(async (req, res) => {
    if (!isId(req.params.id)) throw httpError(404, 'Route not found.');
    if (await Ticket.exists({ route: req.params.id })) throw httpError(409, 'Tickets have been sold on this route, so it is kept for the records. Pause it instead.');
    await Promise.all([Fare.deleteMany({ route: req.params.id }), Vehicle.updateMany({ route: req.params.id }, { $unset: { route: 1 } }), Route.deleteOne({ _id: req.params.id })]);
    res.json({ ok: true });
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
const startOfDay = () => {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d;
};
router.get(
  '/vehicles',
  asyncRoute(async (req, res) => {
    const today = startOfDay();
    const [items, live, scans, tripsToday] = await Promise.all([
      Vehicle.find().populate('route', 'code name color').sort({ label: 1, plate: 1 }).lean(),
      Trip.find(trips.activeFilter()).populate('driver', 'name phone').populate('stops', 'name').lean(),
      Validation.aggregate([{ $match: { result: 'ok', scannedAt: { $gte: today } } }, { $group: { _id: '$vehicle', n: { $sum: 1 } } }]),
      Trip.aggregate([{ $match: { startedAt: { $gte: today } } }, { $group: { _id: '$vehicle', n: { $sum: 1 } } }]),
    ]);
    const n = (arr, id) => (arr.find((x) => String(x._id) === String(id)) || {}).n || 0;
    res.json({
      items: items.map((v) => {
        const t = live.find((x) => String(x.vehicle) === String(v._id));
        return {
          ...v,
          today: { boarded: n(scans, v._id), trips: n(tripsToday, v._id) },
          trip: t ? { id: String(t._id), driver: t.driver ? t.driver.name || t.driver.phone : '', atName: t.stops[t.at] ? t.stops[t.at].name : '', onBoard: Math.max(0, t.boarded - t.alighted) } : null,
        };
      }),
    });
  })
);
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
const REASONS = ['skill', 'misconduct', 'other'];
const staffOut = (u) => ({
  id: String(u._id), phone: u.phone, name: u.name, role: u.role, status: u.status, lastSeenAt: u.lastSeenAt,
  hasPin: !!u.pinHash,
  reason: u.status === 'active' ? null : u.statusReason || null, note: u.status === 'active' ? '' : u.statusNote || '', statusAt: u.statusAt || null,
  history: (u.statusLog || []).slice(-10).reverse().map((h) => ({ status: h.status, reason: h.reason || null, note: h.note || '', at: h.at })),
});
router.get(
  '/staff',
  asyncRoute(async (req, res) => {
    const today = startOfDay();
    const [users, scans, tripsToday, live, ratings, reports, docs] = await Promise.all([
      User.find({ role: { $in: ['driver', 'admin'] } }).sort({ role: 1, name: 1 }),
      Validation.aggregate([{ $match: { scannedAt: { $gte: today } } }, { $group: { _id: { d: '$driver', ok: { $eq: ['$result', 'ok'] } }, n: { $sum: 1 } } }]),
      Trip.aggregate([{ $match: { startedAt: { $gte: today } } }, { $group: { _id: '$driver', n: { $sum: 1 } } }]),
      Trip.find(trips.activeFilter()).populate('vehicle', 'label plate').lean(),
      Rating.aggregate([{ $group: { _id: '$driver', avg: { $avg: '$stars' }, n: { $sum: 1 } } }]),
      Report.aggregate([{ $match: { status: 'open', aboutUser: { $ne: null } } }, { $group: { _id: '$aboutUser', n: { $sum: 1 } } }]),
      DriverDoc.aggregate([{ $group: { _id: { u: '$user', s: '$status' }, n: { $sum: 1 } } }]),
    ]);
    const cnt = (id, ok) => (scans.find((x) => String(x._id.d) === String(id) && x._id.ok === ok) || {}).n || 0;
    res.json({
      items: users.map((u) => {
        const t = live.find((x) => String(x.driver) === String(u._id));
        return {
          ...staffOut(u),
          today: { boarded: cnt(u._id, true), rejected: cnt(u._id, false), trips: (tripsToday.find((x) => String(x._id) === String(u._id)) || {}).n || 0 },
          onTrip: t ? (t.vehicle ? t.vehicle.label || t.vehicle.plate : 'Bus') : null,
          rating: (() => { const r = ratings.find((x) => String(x._id) === String(u._id)); return r ? { avg: Math.round(r.avg * 10) / 10, n: r.n } : null; })(),
          openReports: (reports.find((x) => String(x._id) === String(u._id)) || {}).n || 0,
          docs: Object.fromEntries(['approved', 'pending', 'rejected'].map((st) => [st, (docs.find((x) => String(x._id.u) === String(u._id) && x._id.s === st) || {}).n || 0])),
        };
      }),
    });
  })
);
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
    if (String(u._id) === String(req.user._id) && b.status === 'removed') throw httpError(400, 'You cannot remove your own account.');
    if (['active', 'suspended', 'removed'].includes(b.status) && b.status !== u.status) {
      const note = String(b.note || '').trim().slice(0, 300);
      if (b.status !== 'active') {
        // Suspending or removing needs a reason; "other" needs a short note
        if (!REASONS.includes(b.reason)) throw httpError(400, 'Choose a reason: skill, misconduct or other.');
        if (b.reason === 'other' && !note) throw httpError(400, 'Say briefly why.');
        u.tokenVersion += 1; // signs them out everywhere
        // A driver taken off mid-trip: the trip ends so the bus doesn't stay "live"
        const running = await Trip.find(trips.activeFilter({ driver: u._id }));
        for (const t of running) await trips.end(t);
      }
      u.status = b.status;
      u.statusReason = b.status === 'active' ? null : b.reason;
      u.statusNote = b.status === 'active' ? '' : note;
      u.statusAt = new Date();
      u.statusLog.push({ status: b.status, reason: b.status === 'active' ? '' : b.reason, note, at: u.statusAt, by: req.user._id });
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

// A driver's recent ratings and the reports about them
router.get(
  '/staff/:id/feedback',
  asyncRoute(async (req, res) => {
    if (!isId(req.params.id)) throw httpError(404, 'Staff member not found.');
    const [ratings, stars] = await Promise.all([
      Rating.find({ driver: req.params.id }).sort({ updatedAt: -1 }).limit(20).populate('user', 'name').lean(),
      Rating.aggregate([{ $match: { driver: new mongoose.Types.ObjectId(req.params.id) } }, { $group: { _id: '$stars', n: { $sum: 1 } } }]),
    ]);
    res.json({
      stars: [1, 2, 3, 4, 5].map((s) => (stars.find((x) => x._id === s) || {}).n || 0),
      ratings: ratings.map((r) => ({ stars: r.stars, comment: r.comment, by: trips.firstName(r.user), at: r.updatedAt })),
    });
  })
);

// ---------- Reports (complaints with video evidence) ----------
const reportOut = (r) => ({
  id: String(r._id),
  status: r.status,
  byRole: r.byRole,
  about: r.about,
  by: r.by && { id: String(r.by._id), name: r.by.name || '', phone: r.by.phone || '', email: r.by.email || '', role: r.by.role, status: r.by.status },
  aboutUser: r.aboutUser && { id: String(r.aboutUser._id), name: r.aboutUser.name || '', phone: r.aboutUser.phone || '', email: r.aboutUser.email || '', role: r.aboutUser.role, status: r.aboutUser.status },
  ticket: r.ticket && { id: String(r.ticket._id), code: r.ticket.code },
  trip: r.trip ? String(r.trip._id || r.trip) : null,
  bus: r.vehicle ? r.vehicle.label || r.vehicle.plate : '',
  route: r.route ? r.route.code : '',
  note: r.note,
  video: r.video && r.video.size ? { complete: !!r.video.complete, size: r.video.size, seconds: r.video.seconds || 0, type: r.video.type } : null,
  outcome: r.outcome,
  reviewedBy: r.reviewedBy ? r.reviewedBy.name || 'Operator' : null,
  reviewedAt: r.reviewedAt || null,
  createdAt: r.createdAt,
});
const reportPop = [
  { path: 'by', select: 'name phone email role status' },
  { path: 'aboutUser', select: 'name phone email role status' },
  { path: 'ticket', select: 'code' },
  { path: 'vehicle', select: 'label plate' },
  { path: 'route', select: 'code' },
  { path: 'reviewedBy', select: 'name' },
];
router.get(
  '/complaints',
  asyncRoute(async (req, res) => {
    const q = {};
    if (['open', 'reviewed', 'actioned', 'dismissed'].includes(req.query.status)) q.status = req.query.status;
    if (isId(req.query.about)) q.aboutUser = req.query.about;
    const [items, open] = await Promise.all([Report.find(q).sort({ createdAt: -1 }).limit(200).populate(reportPop).lean(), Report.countDocuments({ status: 'open' })]);
    res.json({ items: items.map(reportOut), open });
  })
);
router.get(
  '/complaints/:id',
  asyncRoute(async (req, res) => {
    if (!isId(req.params.id)) throw httpError(404, 'Report not found.');
    const r = await Report.findById(req.params.id).populate(reportPop).lean();
    if (!r) throw httpError(404, 'Report not found.');
    res.json({ report: reportOut(r) });
  })
);
// The video itself, sent to the dashboard in one go (it fetches it with the operator's sign-in)
router.get(
  '/complaints/:id/video',
  asyncRoute(async (req, res) => {
    if (!isId(req.params.id)) throw httpError(404, 'Report not found.');
    const r = await Report.findById(req.params.id).select('video').lean();
    if (!r || !r.video || !r.video.complete) throw httpError(404, 'No video for this report.');
    const chunks = await ReportChunk.find({ report: r._id }).sort({ n: 1 }).lean();
    const buf = Buffer.concat(chunks.map((c) => Buffer.from(c.data.buffer || c.data)));
    res.set('Content-Type', String(r.video.type || 'video/webm').split(';')[0]);
    res.set('Content-Disposition', `inline; filename="swiftgo-report-${r._id}.${/mp4|quicktime/.test(r.video.type) ? 'mp4' : 'webm'}"`);
    res.send(buf);
  })
);
router.patch(
  '/complaints/:id',
  asyncRoute(async (req, res) => {
    if (!isId(req.params.id)) throw httpError(404, 'Report not found.');
    const b = req.body || {};
    if (!['open', 'reviewed', 'actioned', 'dismissed'].includes(b.status)) throw httpError(400, 'Choose what happened with this report.');
    const outcome = String(b.outcome || '').trim().slice(0, 500);
    if (['actioned', 'dismissed'].includes(b.status) && !outcome) throw httpError(400, 'Say briefly what was decided.');
    const r = await Report.findByIdAndUpdate(req.params.id, { status: b.status, outcome, reviewedBy: req.user._id, reviewedAt: new Date() }, { returnDocument: 'after' }).populate(reportPop).lean();
    if (!r) throw httpError(404, 'Report not found.');
    res.json({ report: reportOut(r) });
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
      const digits = q.replace(/\D/g, '');
      filter.$or = [{ name: { $regex: q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' } }, ...(phone ? [{ phone }] : []), ...(digits.length >= 4 ? [{ phone: { $regex: digits } }] : []), ...(q.length >= 3 ? [{ email: { $regex: escRe(q), $options: 'i' } }] : [])];
    }
    const items = await User.find(filter).sort({ createdAt: -1 }).limit(100).select('phone email name balance status createdAt lastSeenAt').lean();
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


// One passenger: wallet, tickets and every money movement
router.get(
  '/passengers/:id',
  asyncRoute(async (req, res) => {
    if (!isId(req.params.id)) throw httpError(404, 'Passenger not found.');
    const u = await User.findOne({ _id: req.params.id, role: 'passenger' }).select('phone email name balance status createdAt lastSeenAt').lean();
    if (!u) throw httpError(404, 'Passenger not found.');
    const [txns, tks, spent] = await Promise.all([
      Transaction.find({ user: u._id }).sort({ createdAt: -1 }).limit(80).lean(),
      Ticket.find({ user: u._id }).sort({ createdAt: -1 }).limit(60).select('-token').populate([{ path: 'route', select: 'code color' }, { path: 'from', select: 'name' }, { path: 'to', select: 'name' }, { path: 'vehicle', select: 'label plate' }]).lean(),
      Transaction.aggregate([{ $match: { user: u._id, status: 'success' } }, { $group: { _id: '$type', v: { $sum: '$amount' }, n: { $sum: 1 } } }]),
    ]);
    const s = (t) => spent.find((x) => x._id === t) || { v: 0, n: 0 };
    res.json({ user: u, transactions: txns, tickets: tks, totals: { toppedUp: s('topup').v, spent: -s('fare').v, trips: s('fare').n, refunds: s('refund').v } });
  })
);

// ---------- Money ----------
const range = (q) => {
  const f = {};
  const from = q.from ? new Date(q.from) : null;
  const to = q.to ? new Date(q.to) : null;
  if (from && !Number.isNaN(from.getTime())) f.$gte = from;
  if (to && !Number.isNaN(to.getTime())) {
    to.setHours(23, 59, 59, 999);
    f.$lte = to;
  }
  return Object.keys(f).length ? f : null;
};
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
async function userIds(q) {
  const phone = normalizePhone(q);
  const digits = q.replace(/\D/g, '');
  const users = await User.find({ $or: [{ name: { $regex: escRe(q), $options: 'i' } }, ...(phone ? [{ phone }] : []), ...(digits.length >= 4 ? [{ phone: { $regex: digits } }] : []), ...(q.length >= 3 ? [{ email: { $regex: escRe(q), $options: 'i' } }] : [])] })
    .select('_id')
    .limit(200)
    .lean();
  return users.map((u) => u._id);
}

router.get(
  '/transactions',
  asyncRoute(async (req, res) => {
    const f = {};
    if (['topup', 'fare', 'refund', 'adjustment'].includes(req.query.type)) f.type = req.query.type;
    if (['pending', 'success', 'failed'].includes(req.query.status)) f.status = req.query.status;
    const when = range(req.query);
    if (when) f.createdAt = when;
    const q = String(req.query.q || '').trim();
    if (q) f.$or = [{ user: { $in: await userIds(q) } }, { reference: q }];
    const [items, sums, pending] = await Promise.all([
      Transaction.find(f).sort({ createdAt: -1 }).limit(300).populate('user', 'phone email name').lean(),
      Transaction.aggregate([{ $match: { ...f, status: 'success' } }, { $group: { _id: '$type', v: { $sum: '$amount' }, n: { $sum: 1 } } }]),
      Transaction.countDocuments({ ...f, status: 'pending' }),
    ]);
    const s = (t) => sums.find((x) => x._id === t) || { v: 0, n: 0 };
    res.json({ items, summary: { topups: s('topup'), fares: { v: -s('fare').v, n: s('fare').n }, refunds: s('refund'), adjustments: s('adjustment'), pending } });
  })
);

// ---------- Tickets ----------
router.get(
  '/tickets',
  asyncRoute(async (req, res) => {
    const f = {};
    if (['issued', 'used', 'expired', 'refunded'].includes(req.query.status)) f.status = req.query.status;
    const q = String(req.query.q || '').trim();
    if (q) {
      const code = q.toUpperCase().replace(/[^A-Z0-9]/g, '');
      // Something shaped like a ticket code (e.g. K7Q-4M2) is searched as a code only
      if (/^[A-Za-z0-9]{3}-?[A-Za-z0-9]{3}$/.test(q) && /[A-Za-z]/.test(q)) f.code = `${code.slice(0, 3)}-${code.slice(3)}`;
      else f.$or = [...(code.length === 6 ? [{ code: `${code.slice(0, 3)}-${code.slice(3)}` }] : []), { user: { $in: await userIds(q) } }];
    }
    if (isId(req.query.route)) f.route = req.query.route;
    const when = range(req.query);
    if (when) f.createdAt = when;
    const items = await Ticket.find(f)
      .sort({ createdAt: -1 })
      .limit(300)
      .select('-token')
      .populate([{ path: 'user', select: 'phone email name' }, { path: 'route', select: 'code color' }, { path: 'from', select: 'name' }, { path: 'to', select: 'name' }, { path: 'vehicle', select: 'plate label' }])
      .lean();
    res.json({ items });
  })
);
router.get(
  '/tickets/:id',
  asyncRoute(async (req, res) => {
    if (!isId(req.params.id)) throw httpError(404, 'Ticket not found.');
    const t = await Ticket.findById(req.params.id)
      .select('-token')
      .populate([
        { path: 'user', select: 'phone email name balance' },
        { path: 'route', select: 'code name color' },
        { path: 'from', select: 'name' },
        { path: 'to', select: 'name' },
        { path: 'vehicle', select: 'plate label' },
        { path: 'driver', select: 'name phone' },
      ])
      .lean();
    if (!t) throw httpError(404, 'Ticket not found.');
    const [scans, money] = await Promise.all([
      Validation.find({ ticket: t._id }).sort({ scannedAt: 1 }).populate([{ path: 'vehicle', select: 'plate label' }, { path: 'driver', select: 'name phone' }]).lean(),
      Transaction.find({ ticket: t._id }).sort({ createdAt: 1 }).lean(),
    ]);
    res.json({ ticket: t, scans, money });
  })
);
// Refund an unused ticket to the passenger's wallet
router.post(
  '/tickets/:id/refund',
  asyncRoute(async (req, res) => {
    if (!isId(req.params.id)) throw httpError(404, 'Ticket not found.');
    const t = await Ticket.findOneAndUpdate({ _id: req.params.id, status: { $in: ['issued', 'expired'] } }, { status: 'refunded' }, { returnDocument: 'after' });
    if (!t) throw httpError(409, 'Only unused tickets can be refunded.');
    if (t.departure && t.serviceDate && t.validFrom > new Date()) await passes.releaseSeat(t.departure, t.serviceDate);
    await wallet.refund({ user: t.user, amount: t.fare, reference: `rf_${t._id}`, ticket: t._id, note: String((req.body && req.body.note) || 'Refunded by operator').slice(0, 200), by: req.user._id });
    res.json({ ok: true });
  })
);

// ---------- Scans ----------
const RESULTS = ['ok', 'already_used', 'expired', 'wrong_route', 'wrong_direction', 'stop_passed', 'invalid', 'refunded'];
router.get(
  '/validations',
  asyncRoute(async (req, res) => {
    const f = {};
    if (req.query.result === 'rejected') f.result = { $ne: 'ok' };
    else if (RESULTS.includes(req.query.result)) f.result = req.query.result;
    if (isId(req.query.vehicle)) f.vehicle = req.query.vehicle;
    if (isId(req.query.driver)) f.driver = req.query.driver;
    if (req.query.mode === 'offline') f.offline = true;
    const when = range(req.query);
    if (when) f.scannedAt = when;
    const items = await Validation.find(f)
      .sort({ scannedAt: -1 })
      .limit(300)
      .populate([{ path: 'vehicle', select: 'plate label' }, { path: 'driver', select: 'name phone' }, { path: 'ticket', select: 'code fare' }])
      .lean();
    res.json({ items });
  })
);

// ---------- Live trips ----------
router.get(
  '/trips',
  asyncRoute(async (req, res) => {
    const st = req.query.status || 'active';
    const f = st === 'ended' ? { status: 'ended' } : st === 'all' ? {} : trips.activeFilter();
    if (isId(req.query.route)) f.route = req.query.route;
    const list = await Trip.find(f).sort({ startedAt: -1 }).limit(150);
    const out = [];
    for (const t of list) out.push(await trips.tripOut(t, { withManifest: st === 'active' }));
    res.json({ items: out });
  })
);
router.get(
  '/trips/:id',
  asyncRoute(async (req, res) => {
    if (!isId(req.params.id)) throw httpError(404, 'Trip not found.');
    const t = await Trip.findById(req.params.id);
    if (!t) throw httpError(404, 'Trip not found.');
    res.json({ trip: await trips.tripOut(t) });
  })
);
router.post(
  '/trips/:id/end',
  asyncRoute(async (req, res) => {
    if (!isId(req.params.id)) throw httpError(404, 'Trip not found.');
    const t = await Trip.findById(req.params.id);
    if (!t) throw httpError(404, 'Trip not found.');
    await trips.end(t);
    res.json({ ok: true });
  })
);

// ---------- Reports ----------
router.get(
  '/reports',
  asyncRoute(async (req, res) => {
    const days = Math.min(90, Math.max(1, Number(req.query.days) || 7));
    const since = new Date();
    since.setHours(0, 0, 0, 0);
    since.setDate(since.getDate() - (days - 1));
    const sold = { createdAt: { $gte: since }, status: { $ne: 'refunded' } };
    const [byRoute, byDay, boardByRoute, dropStops, fromStops, rejects, tripCount, topups] = await Promise.all([
      Ticket.aggregate([{ $match: sold }, { $group: { _id: '$route', tickets: { $sum: 1 }, revenue: { $sum: '$fare' } } }]),
      Ticket.aggregate([{ $match: sold }, { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } }, tickets: { $sum: 1 }, revenue: { $sum: '$fare' } } }]),
      Ticket.aggregate([{ $match: { usedAt: { $gte: since } } }, { $group: { _id: '$route', boarded: { $sum: 1 } } }]),
      Ticket.aggregate([{ $match: sold }, { $group: { _id: '$to', n: { $sum: 1 } } }, { $sort: { n: -1 } }, { $limit: 8 }]),
      Ticket.aggregate([{ $match: sold }, { $group: { _id: '$from', n: { $sum: 1 } } }, { $sort: { n: -1 } }, { $limit: 8 }]),
      Validation.aggregate([{ $match: { scannedAt: { $gte: since }, result: { $ne: 'ok' } } }, { $group: { _id: '$result', n: { $sum: 1 } } }]),
      Trip.countDocuments({ startedAt: { $gte: since } }),
      Transaction.aggregate([{ $match: { createdAt: { $gte: since }, type: 'topup', status: 'success' } }, { $group: { _id: null, v: { $sum: '$amount' }, n: { $sum: 1 } } }]),
    ]);
    const [routes, stops] = await Promise.all([Route.find().select('code name color').lean(), Stop.find().select('name').lean()]);
    const rinfo = (id) => {
      const r = routes.find((x) => String(x._id) === String(id));
      return r ? { code: r.code, name: r.name, color: r.color } : { code: '?', name: 'Deleted route', color: '#5E6880' };
    };
    const sname = (id) => (stops.find((s) => String(s._id) === String(id)) || {}).name || 'Deleted stop';
    const series = [];
    for (let i = 0; i < days; i++) {
      const d = new Date(since);
      d.setDate(since.getDate() + i);
      const k = d.toISOString().slice(0, 10);
      const x = byDay.find((y) => y._id === k) || {};
      series.push({ day: k, tickets: x.tickets || 0, revenue: x.revenue || 0 });
    }
    res.json({
      days,
      since,
      totals: {
        tickets: byRoute.reduce((s, r) => s + r.tickets, 0),
        revenue: byRoute.reduce((s, r) => s + r.revenue, 0),
        boarded: boardByRoute.reduce((s, r) => s + r.boarded, 0),
        trips: tripCount,
        topups: (topups[0] && topups[0].v) || 0,
        rejected: rejects.reduce((s, r) => s + r.n, 0),
      },
      routes: byRoute
        .map((r) => ({ ...rinfo(r._id), id: String(r._id), tickets: r.tickets, revenue: r.revenue, boarded: (boardByRoute.find((b) => String(b._id) === String(r._id)) || {}).boarded || 0 }))
        .sort((a, b) => b.revenue - a.revenue),
      series,
      topFrom: fromStops.map((s) => ({ name: sname(s._id), n: s.n })),
      topTo: dropStops.map((s) => ({ name: sname(s._id), n: s.n })),
      rejects: rejects.map((r) => ({ result: r._id, n: r.n })),
    });
  })
);

// ---------- System ----------
router.get(
  '/system',
  asyncRoute(async (req, res) => {
    const [passengers, drivers, operators, routes, stops, vehicles, tickets, tripsN, pendingTopups] = await Promise.all([
      User.countDocuments({ role: 'passenger' }),
      User.countDocuments({ role: 'driver' }),
      User.countDocuments({ role: 'admin' }),
      Route.countDocuments(),
      Stop.countDocuments(),
      Vehicle.countDocuments(),
      Ticket.countDocuments(),
      Trip.countDocuments(),
      Transaction.countDocuments({ type: 'topup', status: 'pending', createdAt: { $lt: new Date(Date.now() - 15 * 60 * 1000) } }),
    ]);
    res.json({
      payments: { mode: config.paymentsMode, live: config.paymentsMode === 'paystack' && /^sk_live_/.test(config.paystackSecret), keySet: !!config.paystackSecret },
      sms: {
        provider: config.otpProvider,
        name: otp.providerName(),
        ready: (config.otpProvider === 'mnotify' && !!config.mnotifyKey) || (config.otpProvider === 'hubtel' && !!config.hubtelClientId && !!config.hubtelClientSecret),
        keySet: config.otpProvider === 'hubtel' ? !!(config.hubtelClientId && config.hubtelClientSecret) : !!config.mnotifyKey,
        sender: config.smsSender,
        balance: await otp.balance(),
      },
      tickets: { validMinutes: config.ticketValidMinutes, signing: require('../lib/ticketsign').keysWork() },
      limits: { minTopup: config.minTopup, maxTopup: config.maxTopup, maxWallet: config.maxWallet },
      problems: config.problems(),
      counts: { passengers, drivers, operators, routes, stops, vehicles, tickets, trips: tripsN },
      pendingTopups,
      host: process.env.VERCEL ? 'Vercel' : process.env.RENDER ? 'Render' : 'This computer',
    });
  })
);


// ---------- Timetable ----------
const depOut = async (d, dates) => {
  const cap = await passes.capacityOf(d);
  const booked = {};
  for (const date of dates) booked[date] = await passes.seatsTaken(d._id, date);
  return { id: String(d._id), route: String(d.route._id || d.route), direction: d.direction, time: d.time, days: d.days, active: d.active, capacity: d.capacity, cap, vehicle: d.vehicle && d.vehicle._id ? { id: String(d.vehicle._id), label: d.vehicle.label, plate: d.vehicle.plate } : null, booked };
};
router.get(
  '/routes/:id/departures',
  asyncRoute(async (req, res) => {
    if (!isId(req.params.id)) throw httpError(404, 'Route not found.');
    const today = passes.todayStr();
    const dates = [today, passes.addDays(today, 1)];
    const list = await Departure.find({ route: req.params.id }).populate('vehicle', 'label plate capacity').sort({ direction: 1, time: 1 });
    const items = [];
    for (const d of list) items.push(await depOut(d, dates));
    res.json({ items, dates });
  })
);
const depData = (b) => {
  const d = pick(b, ['direction', 'time', 'days', 'capacity', 'active', 'vehicle']);
  if (d.time != null) d.time = String(d.time).trim().replace(/^(\d):/, '0$1:');
  if (d.days != null) d.days = [...new Set((Array.isArray(d.days) ? d.days : []).map(Number).filter((x) => Number.isInteger(x) && x >= 0 && x <= 6))].sort();
  if (d.days && !d.days.length) throw httpError(400, 'Choose at least one day the bus runs.');
  if (d.vehicle === '') d.vehicle = null;
  return d;
};
router.post(
  '/departures',
  asyncRoute(async (req, res) => {
    const b = req.body || {};
    if (!isId(b.route) || !(await Route.exists({ _id: b.route }))) throw httpError(404, 'Route not found.');
    const data = depData(b);
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(data.time || '')) throw httpError(400, 'Enter the time as HH:MM, e.g. 06:30.');
    if (await Departure.exists({ route: b.route, direction: data.direction || 'up', time: data.time })) throw httpError(409, 'There is already a bus at that time in that direction.');
    if (!data.vehicle) delete data.vehicle;
    res.status(201).json(await save(() => Departure.create({ ...data, route: b.route })));
  })
);
router.patch(
  '/departures/:id',
  asyncRoute(async (req, res) => {
    if (!isId(req.params.id)) throw httpError(404, 'Departure not found.');
    const d = await Departure.findById(req.params.id);
    if (!d) throw httpError(404, 'Departure not found.');
    const data = depData(req.body || {});
    if (data.time && !/^([01]\d|2[0-3]):[0-5]\d$/.test(data.time)) throw httpError(400, 'Enter the time as HH:MM, e.g. 06:30.');
    const booked = await Ticket.exists({ departure: d._id, status: 'issued', validFrom: { $gt: new Date() } });
    if (booked && ((data.time && data.time !== d.time) || (data.direction && data.direction !== d.direction))) throw httpError(409, 'Passengers have booked this bus. Keep the time and direction, or add a new departure instead.');
    d.set(data);
    res.json(await save(() => d.save()));
  })
);
router.delete(
  '/departures/:id',
  asyncRoute(async (req, res) => {
    if (!isId(req.params.id)) throw httpError(404, 'Departure not found.');
    if (await Ticket.exists({ departure: req.params.id })) throw httpError(409, 'Passengers have booked this bus before, so it is kept for the records. Switch it off instead.');
    await Promise.all([Departure.deleteOne({ _id: req.params.id }), SeatCount.deleteMany({ departure: req.params.id })]);
    res.json({ ok: true });
  })
);

// ---------- Bookings (seats on timetabled buses, by day) ----------
router.get(
  '/bookings',
  asyncRoute(async (req, res) => {
    await passes.settleMissed();
    const date = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date || '') ? req.query.date : passes.todayStr();
    const deps = await Departure.find({ active: true, days: passes.dow(date) }).populate('route', 'code name color stops minutesPerStop').populate('vehicle', 'label plate capacity').sort({ time: 1 }).lean();
    const items = [];
    for (const d of deps) {
      if (!d.route) continue;
      const tks = await Ticket.find({ departure: d._id, serviceDate: date }).select('status').lean();
      items.push({
        id: String(d._id),
        time: d.time,
        direction: d.direction,
        route: { id: String(d.route._id), code: d.route.code, name: d.route.name, color: d.route.color },
        towards: null,
        bus: d.vehicle ? d.vehicle.label || d.vehicle.plate : null,
        cap: d.vehicle ? d.vehicle.capacity : d.capacity,
        booked: tks.filter((t) => t.status !== 'refunded').length,
        boarded: tks.filter((t) => t.status === 'used').length,
        refunded: tks.filter((t) => t.status === 'refunded').length,
      });
    }
    // name the end stop each bus is heading to
    const stopIds = [...new Set(deps.flatMap((d) => (d.route ? [String(d.route.stops[0]), String(d.route.stops[d.route.stops.length - 1])] : [])))];
    const names = Object.fromEntries((await Stop.find({ _id: { $in: stopIds } }).select('name').lean()).map((s) => [String(s._id), s.name]));
    items.forEach((it, k) => {
      const r = deps.filter((d) => d.route)[k].route;
      const ends = [String(r.stops[0]), String(r.stops[r.stops.length - 1])];
      it.towards = names[it.direction === 'down' ? ends[0] : ends[1]] || '';
      it.fromName = names[it.direction === 'down' ? ends[1] : ends[0]] || '';
    });
    res.json({ date, label: passes.label(date), items });
  })
);
router.get(
  '/bookings/:depId',
  asyncRoute(async (req, res) => {
    if (!isId(req.params.depId)) throw httpError(404, 'Departure not found.');
    const date = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date || '') ? req.query.date : passes.todayStr();
    const items = await Ticket.find({ departure: req.params.depId, serviceDate: date })
      .select('-token')
      .populate([{ path: 'user', select: 'name phone email' }, { path: 'from', select: 'name' }, { path: 'to', select: 'name' }])
      .sort({ validFrom: 1 })
      .lean();
    res.json({ items });
  })
);

// ---------- Passes ----------
router.get(
  '/passes',
  asyncRoute(async (req, res) => {
    await passes.settleMissed();
    const f = ['active', 'cancelled', 'done'].includes(req.query.status) ? { status: req.query.status } : {};
    const list = await Pass.find(f)
      .sort({ createdAt: -1 })
      .limit(200)
      .populate([{ path: 'user', select: 'name phone email' }, { path: 'route', select: 'code color' }, { path: 'from', select: 'name' }, { path: 'to', select: 'name' }, { path: 'out', select: 'time' }, { path: 'back', select: 'time' }])
      .lean();
    const counts = await Ticket.aggregate([{ $match: { pass: { $in: list.map((p) => p._id) } } }, { $group: { _id: { p: '$pass', s: '$status' }, n: { $sum: 1 } } }]);
    const c = (p, s) => (counts.find((x) => String(x._id.p) === String(p._id) && x._id.s === s) || {}).n || 0;
    res.json({ items: list.map((p) => ({ ...p, counts: { upcoming: c(p, 'issued'), ridden: c(p, 'used'), refunded: c(p, 'refunded') } })) });
  })
);
router.post(
  '/passes/:id/cancel',
  asyncRoute(async (req, res) => {
    if (!isId(req.params.id)) throw httpError(404, 'Pass not found.');
    res.json(await passes.cancel(req.params.id, { by: req.user._id, note: String((req.body && req.body.note) || 'Cancelled by operator').slice(0, 120) }));
  })
);

// ---------- Text messages ----------
// Send a test text to the operator's own phone, to check the SMS provider works
router.post(
  '/sms/test',
  asyncRoute(async (req, res) => {
    if (!['mnotify', 'hubtel'].includes(config.otpProvider)) throw httpError(400, 'Text messages are not switched on. Set OTP_PROVIDER to mnotify or hubtel, with its keys, on Vercel and Render.');
    const r = await otp.sendText(req.user.phone, 'SwiftGo test: text messages are working. Passengers will get their sign-in codes like this.');
    if (!r.ok) throw httpError(502, `${otp.providerName()} did not send it: ${r.message}`);
    res.json({ ok: true, to: req.user.phone, message: r.message });
  })
);

// Bus hire settings: extra % on top of the full-route fare for every seat, and how many seats a hired bus has
router.get('/settings/charter', asyncRoute(async (req, res) => res.json(await charters.charterSettings())));
router.put(
  '/settings/charter',
  asyncRoute(async (req, res) => {
    const pct = Number(req.body && req.body.charterExtraPercent), seats = Number(req.body && req.body.charterSeats);
    if (!Number.isFinite(pct) || pct < 0 || pct > 200) throw httpError(400, 'The bus hire extra must be between 0% and 200%.');
    if (!Number.isInteger(seats) || seats < 4 || seats > 80) throw httpError(400, 'Seats must be a whole number from 4 to 80.');
    await Setting.updateOne({ key: 'charterExtraPercent' }, { value: Math.round(pct) }, { upsert: true });
    await Setting.updateOne({ key: 'charterSeats' }, { value: seats }, { upsert: true });
    res.json(await charters.charterSettings());
  })
);

// ---------- Bus hire (charters) ----------
router.get(
  '/charters',
  asyncRoute(async (req, res) => {
    const q = {};
    if (['requested', 'confirmed', 'declined', 'cancelled', 'done'].includes(req.query.status)) q.status = req.query.status;
    const list = await Charter.find(q).sort({ date: 1, time: 1 }).limit(200).populate('route', 'code name color').populate('vehicle', 'label plate').populate('driver', 'name phone').populate('user', 'name phone email').lean();
    res.json({ items: list.map((c) => ({ ...charters.out(c), user: c.user && { id: String(c.user._id), name: c.user.name, phone: c.user.phone, email: c.user.email } })), waiting: await Charter.countDocuments({ status: 'requested' }) });
  })
);
router.patch(
  '/charters/:id',
  asyncRoute(async (req, res) => {
    if (!isId(req.params.id)) throw httpError(404, 'Booking not found.');
    const b = req.body || {};
    const c = await Charter.findById(req.params.id);
    if (!c) throw httpError(404, 'Booking not found.');
    const opNote = String(b.opNote || '').trim().slice(0, 300);
    if (b.status === 'confirmed') {
      if (!['requested', 'confirmed'].includes(c.status)) throw httpError(409, 'This booking can’t be confirmed now.');
      if (b.vehicle && !isId(b.vehicle)) throw httpError(400, 'Choose a bus.');
      if (b.driver && !isId(b.driver)) throw httpError(400, 'Choose a driver.');
      c.vehicle = b.vehicle || c.vehicle;
      c.driver = b.driver || c.driver;
    } else if (b.status === 'declined') {
      if (c.status !== 'requested' && c.status !== 'confirmed') throw httpError(409, 'This booking can’t be declined now.');
      if (!opNote) throw httpError(400, 'Say why, so the passenger knows.');
      const claimed = await Charter.findOneAndUpdate({ _id: c._id, status: c.status }, { status: 'declined' });
      if (!claimed) throw httpError(409, 'This booking just changed. Please refresh.');
      await wallet.refund({ user: c.user, amount: c.price, reference: `rf_charter_${c._id}`, note: 'Bus hire declined', by: req.user._id });
    } else if (b.status === 'done') {
      if (c.status !== 'confirmed') throw httpError(409, 'Only a confirmed booking can be marked done.');
    } else throw httpError(400, 'Choose what to do with this booking.');
    c.status = b.status;
    if (opNote) c.opNote = opNote;
    c.decidedBy = req.user._id;
    c.decidedAt = new Date();
    await c.save();
    await c.populate([{ path: 'route', select: 'code name color' }, { path: 'vehicle', select: 'label plate' }, { path: 'driver', select: 'name phone' }]);
    res.json({ charter: charters.out(c) });
  })
);

// ---------- Driver documents (Ghana Card, licence) ----------
router.get(
  '/staff/:id/docs',
  asyncRoute(async (req, res) => {
    if (!isId(req.params.id)) throw httpError(404, 'Staff member not found.');
    const [u, docs] = await Promise.all([User.findById(req.params.id).select('papers').lean(), DriverDoc.find({ user: req.params.id }).select('-data').lean()]);
    if (!u) throw httpError(404, 'Staff member not found.');
    res.json({
      papers: u.papers || {},
      docs: DriverDoc.schema.path('kind').enumValues.map((k) => { const d = docs.find((x) => x.kind === k); return d ? { kind: k, status: d.status, note: d.note || '', at: d.updatedAt, size: d.size } : { kind: k, status: 'missing' }; }),
    });
  })
);
router.get(
  '/staff/:id/docs/:kind',
  asyncRoute(async (req, res) => {
    if (!isId(req.params.id)) throw httpError(404, 'Not found.');
    const d = await DriverDoc.findOne({ user: req.params.id, kind: req.params.kind }).lean();
    if (!d) throw httpError(404, 'Not uploaded yet.');
    res.set('Content-Type', d.type).set('Cache-Control', 'private, no-store').send(Buffer.from(d.data.buffer || d.data));
  })
);
router.patch(
  '/staff/:id/docs/:kind',
  asyncRoute(async (req, res) => {
    if (!isId(req.params.id)) throw httpError(404, 'Not found.');
    const b = req.body || {};
    if (!['approved', 'rejected'].includes(b.status)) throw httpError(400, 'Approve or reject the document.');
    const note = String(b.note || '').trim().slice(0, 300);
    if (b.status === 'rejected' && !note) throw httpError(400, 'Say what is wrong, so the driver can send a better photo.');
    const d = await DriverDoc.findOneAndUpdate({ user: req.params.id, kind: req.params.kind }, { status: b.status, note: b.status === 'rejected' ? note : '', reviewedBy: req.user._id, reviewedAt: new Date() }, { returnDocument: 'after', projection: { data: 0 } });
    if (!d) throw httpError(404, 'Not uploaded yet.');
    res.json({ doc: { kind: d.kind, status: d.status, note: d.note } });
  })
);

// ---------- Settings ----------
router.get('/settings', asyncRoute(async (req, res) => res.json({ passDiscountPercent: await passes.getDiscount() })));
router.put(
  '/settings',
  asyncRoute(async (req, res) => {
    const v = Number(req.body && req.body.passDiscountPercent);
    if (!Number.isFinite(v) || v < 0 || v > 50) throw httpError(400, 'The pass discount must be between 0% and 50%.');
    await Setting.updateOne({ key: 'passDiscountPercent' }, { value: Math.round(v) }, { upsert: true });
    res.json({ passDiscountPercent: Math.round(v) });
  })
);

module.exports = router;
