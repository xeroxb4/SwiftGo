// Hire a whole bus for one trip on a route. Price = the full-route fare for every seat, plus the operator's
// extra % for hiring the bus. Paid from the wallet when booked; the operator confirms it (and assigns a bus)
// or declines it, and a declined or cancelled booking is refunded in full.
const express = require('express');
const { Charter, Route, Setting, User } = require('../models');
const wallet = require('../lib/wallet');
const { fareFor } = require('../lib/network');
const { asyncRoute, httpError, isId } = require('../lib/util');
const { requireUser } = require('../middleware/auth');

const router = express.Router();

const DEFAULTS = { charterExtraPercent: 20, charterSeats: 18 }; // starting values; the operator changes them in Settings
async function charterSettings() {
  const rows = await Setting.find({ key: { $in: Object.keys(DEFAULTS) } }).lean();
  const out = { ...DEFAULTS };
  for (const r of rows) if (Number.isFinite(Number(r.value))) out[r.key] = Number(r.value);
  return out;
}
const MIN_HOURS_AHEAD = 24;
const MAX_DAYS_AHEAD = 90;

async function quote(routeId, direction) {
  const route = await Route.findOne({ _id: routeId, active: true }).populate('stops', 'name').lean();
  if (!route || route.stops.length < 2) throw httpError(404, 'This route is not available for hire.');
  const first = route.stops[0], last = route.stops[route.stops.length - 1];
  const perSeat = await fareFor(route._id, first._id, last._id);
  if (perSeat == null) throw httpError(404, 'This route has no end-to-end fare yet, so it can’t be hired. Ask the operator.');
  const s = await charterSettings();
  const base = perSeat * s.charterSeats;
  const extra = Math.round((base * s.charterExtraPercent) / 100);
  const [from, to] = direction === 'down' ? [last, first] : [first, last];
  return { route, perSeat, seats: s.charterSeats, extraPercent: s.charterExtraPercent, base, extra, price: base + extra, from: from.name, to: to.name };
}

const out = (c) => ({
  id: String(c._id),
  route: c.route && c.route.code ? { id: String(c.route._id), code: c.route.code, name: c.route.name, color: c.route.color } : String(c.route),
  direction: c.direction, date: c.date, time: c.time, seats: c.seats, price: c.price,
  pickup: c.pickup, contact: c.contact, note: c.note, status: c.status, opNote: c.opNote,
  bus: c.vehicle && c.vehicle.plate ? { label: c.vehicle.label, plate: c.vehicle.plate } : null,
  driver: c.driver && c.driver.name ? { name: c.driver.name, phone: c.driver.phone } : null,
  createdAt: c.createdAt,
});

router.get(
  '/quote',
  requireUser('passenger'),
  asyncRoute(async (req, res) => {
    if (!isId(req.query.route)) throw httpError(400, 'Choose a route.');
    const q = await quote(req.query.route, req.query.direction === 'down' ? 'down' : 'up');
    res.json({ perSeat: q.perSeat, seats: q.seats, extraPercent: q.extraPercent, base: q.base, extra: q.extra, price: q.price, from: q.from, to: q.to });
  })
);

router.get(
  '/',
  requireUser('passenger'),
  asyncRoute(async (req, res) => {
    const list = await Charter.find({ user: req.user._id }).sort({ date: -1, time: -1 }).limit(40).populate('route', 'code name color').populate('vehicle', 'label plate').populate('driver', 'name phone').lean();
    res.json({ charters: list.map(out) });
  })
);

router.post(
  '/',
  requireUser('passenger'),
  asyncRoute(async (req, res) => {
    const b = req.body || {};
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(String(b.key || ''))) throw httpError(400, 'Something went wrong. Please refresh and try again.');
    const dup = await Charter.findOne({ user: req.user._id, key: b.key }).populate('route', 'code name color').lean();
    if (dup) return res.json({ charter: out(dup), balance: (await User.findById(req.user._id)).balance, replay: true });
    if (!isId(b.route)) throw httpError(400, 'Choose a route.');
    const direction = b.direction === 'down' ? 'down' : 'up';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(b.date || '')) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(String(b.time || ''))) throw httpError(400, 'Choose the date and time.');
    const when = new Date(`${b.date}T${b.time}:00Z`); // Ghana time = UTC
    if (!(when.getTime() >= Date.now() + MIN_HOURS_AHEAD * 3600e3)) throw httpError(400, `Book at least ${MIN_HOURS_AHEAD} hours ahead.`);
    if (when.getTime() > Date.now() + MAX_DAYS_AHEAD * 864e5) throw httpError(400, `You can book up to ${MAX_DAYS_AHEAD} days ahead.`);
    const contact = String(b.contact || '').trim().slice(0, 40);
    if (!contact && !req.user.phone) throw httpError(400, 'Add a phone number the operator can call.');
    const q = await quote(b.route, direction);
    if (b.price != null && Number(b.price) !== q.price) throw httpError(409, 'The price has changed. Please check it and book again.', 'price_changed');

    const reference = `charter_${req.user._id}_${b.key}`;
    const { txn } = await wallet.debit({ user: req.user._id, amount: q.price, reference, note: `Bus hire ${q.route.code} ${b.date} ${b.time}` });
    let c;
    try {
      c = await Charter.create({
        user: req.user._id, route: q.route._id, direction, date: b.date, time: b.time, seats: q.seats, price: q.price,
        pickup: String(b.pickup || '').trim().slice(0, 120), contact: contact || req.user.phone, note: String(b.note || '').trim().slice(0, 300), key: b.key,
      });
    } catch (err) {
      await wallet.refund({ user: req.user._id, amount: q.price, reference: `rf_auto_${txn._id}`, note: 'Bus hire could not be booked' });
      throw err;
    }
    await c.populate('route', 'code name color');
    res.status(201).json({ charter: out(c), balance: (await User.findById(req.user._id)).balance });
  })
);

// Cancel before the operator has confirmed it: full refund
router.post(
  '/:id/cancel',
  requireUser('passenger'),
  asyncRoute(async (req, res) => {
    if (!isId(req.params.id)) throw httpError(404, 'Booking not found.');
    const c = await Charter.findOneAndUpdate({ _id: req.params.id, user: req.user._id, status: 'requested' }, { status: 'cancelled' }, { returnDocument: 'after' });
    if (!c) throw httpError(409, 'This booking can no longer be cancelled here. Call the operator.');
    await wallet.refund({ user: req.user._id, amount: c.price, reference: `rf_charter_${c._id}`, note: 'Bus hire cancelled' });
    await c.populate('route', 'code name color');
    res.json({ charter: out(c), balance: (await User.findById(req.user._id)).balance });
  })
);

module.exports = router;
module.exports.out = out;
module.exports.charterSettings = charterSettings;
module.exports.CHARTER_DEFAULTS = DEFAULTS;
