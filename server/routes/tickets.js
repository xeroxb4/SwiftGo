// Passenger tickets: buy (pays from wallet), list, view with QR code.
const crypto = require('crypto');
const express = require('express');
const QRCode = require('qrcode');
const { Route, Ticket, User, Transaction, Trip, Departure, Rating, Report } = require('../models');
const passes = require('../lib/passes');
const wallet = require('../lib/wallet');
const { fareFor } = require('../lib/network');
const { signTicket } = require('../lib/ticketsign');
const config = require('../config');
const { asyncRoute, httpError, isId } = require('../lib/util');
const trips = require('../lib/trips');
const { requireUser } = require('../middleware/auth');

const router = express.Router();

// A passenger can stay on past their stop while the bus is still there (or any time before it gets there)
const STAY_WINDOW_MIN = 10;
const RATE_HOURS = 48; // a ride can be rated or reported up to two days later

// Short human code, e.g. "K7Q-4M2" (no 0/O/1/I to avoid mix-ups)
const ALPH = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const shortCode = () => {
  const b = crypto.randomBytes(6);
  const s = Array.from(b, (x) => ALPH[x % ALPH.length]).join('');
  return `${s.slice(0, 3)}-${s.slice(3)}`;
};

const qrSvg = (token) => QRCode.toString(token, { type: 'svg', errorCorrectionLevel: 'M', margin: 1, color: { dark: '#0A0F1C', light: '#FFFFFF' } });

async function present(t, withQr) {
  await t.populate([
    { path: 'route', select: 'code name color' },
    { path: 'from', select: 'name' },
    { path: 'to', select: 'name' },
  ]);
  const out = {
    id: String(t._id),
    code: t.code,
    status: t.status,
    fare: t.fare,
    route: t.route && { id: String(t.route._id), code: t.route.code, name: t.route.name, color: t.route.color },
    from: t.from && t.from.name,
    to: t.to && t.to.name,
    createdAt: t.createdAt,
    expiresAt: t.expiresAt,
    usedAt: t.usedAt,
  };
  out.alightedAt = t.alightedAt || null;
  out.holder = t.holder || '';
  out.share = t.shareId ? `/t/${t.shareId}` : null;
  // Booked seat from a pass: which day and bus, and when the ticket opens
  if (t.pass) {
    out.pass = String(t.pass);
    out.serviceDate = t.serviceDate;
    out.validFrom = t.validFrom;
    const dep = t.departure ? await Departure.findById(t.departure).select('time').lean() : null;
    out.departureTime = dep ? dep.time : null;
    out.boardTime = t.validFrom ? new Date(t.validFrom.getTime() + passes.BEFORE_MIN * 60000).toISOString().slice(11, 16) : null;
  }
  if (withQr && t.status === 'issued') {
    out.token = t.token;
    out.qr = await qrSvg(t.token);
  }
  // On board: where the bus is now and how many stops are left
  if (t.status === 'used' && t.trip) {
    const trip = await Trip.findById(t.trip).populate('vehicle', 'label plate').populate('stops', 'name lat lng').populate('driver', 'name').lean();
    if (trip) {
      const to = trip.stops.findIndex((s) => String(s._id) === String(t.to._id || t.to));
      const live = trip.status === 'active' && trip.startedAt >= new Date(Date.now() - trips.STALE_HOURS * 3600e3);
      // Just dropped at their stop and the bus hasn't moved on: they can still choose to stay on
      const atStop = !!t.alightedAt && trip.at === to && Date.now() - t.alightedAt.getTime() < STAY_WINDOW_MIN * 60e3;
      const canStay = live && (!t.alightedAt || atStop) && to < trip.stops.length - 1;
      out.ride = {
        status: trip.status,
        bus: trip.vehicle ? trip.vehicle.label || trip.vehicle.plate : 'Bus',
        plate: trip.vehicle ? trip.vehicle.plate : '',
        atName: trip.stops[trip.at] ? trip.stops[trip.at].name : '',
        nextName: trip.stops[trip.at + 1] ? trip.stops[trip.at + 1].name : '',
        stopsToGo: Math.max(0, to - trip.at),
        stops: trip.stops.map((s) => s.name),
        coords: trip.stops.map((s) => trips.stopPos(s)),
        pos: trips.posOut(trip.pos),
        perStop: trips.perStopMinutes(trip),
        direction: trip.direction,
        card: withQr && trip.driver ? (await trips.driverCards([trip.driver._id || trip.driver]))[String(trip.driver._id || trip.driver)] : undefined,
        at: trip.at,
        to,
        atStop,
        done: !canStay,
      };
      // Stops further on they can stay on to, with the extra fare from their current stop
      if (canStay && withQr) {
        out.ride.later = [];
        for (let k = Math.max(to, trip.at) + 1; k < trip.stops.length; k++) {
          const extra = await fareFor(t.route._id || t.route, t.to._id || t.to, trip.stops[k]._id);
          if (extra != null) out.ride.later.push({ id: String(trip.stops[k]._id), name: trip.stops[k].name, fare: extra });
        }
      }
      if (t.changes && t.changes.length) out.ride.changed = t.changes.length;
      // Rate the driver and report a problem (with video) for a couple of days after the ride
      out.ride.driver = trip.driver ? trips.firstName(trip.driver) || 'Your driver' : null;
      out.ride.canRate = !!trip.driver && !!t.usedAt && Date.now() - t.usedAt.getTime() < RATE_HOURS * 3600e3;
      if (withQr) {
        const [rating, reports] = await Promise.all([Rating.findOne({ ticket: t._id }).select('stars comment').lean(), Report.countDocuments({ ticket: t._id, by: t.user._id || t.user })]);
        out.ride.rating = rating ? { stars: rating.stars, comment: rating.comment } : null;
        out.ride.reports = reports;
      }
    }
  }
  return out;
}

// Missed pass days go back to the wallet; other old unused tickets are marked expired
const expireOld = async (user) => {
  await passes.settleMissed({ user });
  await Ticket.updateMany({ user, status: 'issued', expiresAt: { $lt: new Date() } }, { status: 'expired' });
};

router.post(
  '/',
  requireUser('passenger'),
  asyncRoute(async (req, res) => {
    const { route: routeId, from, to, key } = req.body || {};
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(String(key || ''))) throw httpError(400, 'Something went wrong. Please refresh and try again.');
    if (![routeId, from, to].every(isId)) throw httpError(400, 'Choose a route and two stops.');
    if (from === to) throw httpError(400, 'Your start and end stops must be different.');
    const route = await Route.findOne({ _id: routeId, active: true }).lean();
    if (!route) throw httpError(404, 'This route is not running right now.');
    const ids = route.stops.map(String);
    if (!ids.includes(from) || !ids.includes(to)) throw httpError(400, 'Those stops are not on this route.');
    const fare = await fareFor(routeId, from, to);
    if (fare == null) throw httpError(404, 'There is no fare between these stops yet.');

    const reference = `fare_${req.user._id}_${key}`;
    const { txn, replay } = await wallet.debit({ user: req.user._id, amount: fare, reference, note: `${route.code} ticket` });
    if (replay) {
      if (txn.status !== 'success' || !txn.ticket) throw httpError(409, 'This purchase did not go through. Please try again.');
      const existing = await Ticket.findById(txn.ticket);
      return res.json({ ticket: await present(existing, true), balance: (await User.findById(req.user._id)).balance, replay: true });
    }

    let ticket;
    try {
      const _id = new Ticket()._id;
      const expiresAt = new Date(Date.now() + config.ticketValidMinutes * 60 * 1000);
      const base = { _id, user: req.user._id, route: routeId, from, to, fare, expiresAt };
      for (let i = 0; i < 4 && !ticket; i++) {
        try {
          const code = shortCode();
          ticket = await Ticket.create({ ...base, code, token: signTicket({ ...base, code }) });
        } catch (err) {
          if (err.code !== 11000) throw err; // retry only if the short code clashed
        }
      }
      if (!ticket) throw new Error('Could not create ticket code');
      await Transaction.updateOne({ _id: txn._id }, { ticket: ticket._id });
    } catch (err) {
      // Never keep the money without a ticket: give it back straight away
      await wallet.refund({ user: req.user._id, amount: fare, reference: `rf_auto_${txn._id}`, note: 'Ticket could not be created' });
      throw err;
    }
    const balance = (await User.findById(req.user._id)).balance;
    res.status(201).json({ ticket: await present(ticket, true), balance });
  })
);

// Book for several people at once (yourself, friends, workmates): each has their own stops, one payment.
// Each ticket gets a private link to send to its traveller.
const GROUP_MAX = 10;
const newShareId = () => crypto.randomBytes(12).toString('base64url');
router.post(
  '/group',
  requireUser('passenger'),
  asyncRoute(async (req, res) => {
    const { items, key } = req.body || {};
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(String(key || ''))) throw httpError(400, 'Something went wrong. Please refresh and try again.');
    if (!Array.isArray(items) || !items.length) throw httpError(400, 'Add at least one traveller.');
    if (items.length > GROUP_MAX) throw httpError(400, `You can book for up to ${GROUP_MAX} people at a time.`);
    const reference = `group_${req.user._id}_${key}`;
    const prev = await Transaction.findOne({ reference }).lean();
    if (prev) {
      if (prev.status !== 'success') throw httpError(409, 'This booking did not go through. Please try again.');
      const list = await Ticket.find({ group: prev._id }).sort({ createdAt: 1 });
      const tickets = [];
      for (const t of list) tickets.push(await present(t, true));
      return res.json({ tickets, balance: (await User.findById(req.user._id)).balance, replay: true });
    }
    // check every traveller first, so nothing is charged for a booking that can't be made
    const plan = [];
    for (const [i, it] of items.entries()) {
      const who = `Traveller ${i + 1}`;
      const holder = String((it && it.name) || '').trim().slice(0, 60);
      if (!holder) throw httpError(400, `${who}: add their name.`);
      if (![it.route, it.from, it.to].every(isId)) throw httpError(400, `${holder}: choose where they get on and off.`);
      if (it.from === it.to) throw httpError(400, `${holder}: start and end stops must be different.`);
      const route = await Route.findOne({ _id: it.route, active: true }).lean();
      if (!route || !route.stops.map(String).includes(it.from) || !route.stops.map(String).includes(it.to)) throw httpError(400, `${holder}: those stops are not on this route.`);
      const fare = await fareFor(it.route, it.from, it.to);
      if (fare == null) throw httpError(404, `${holder}: there is no fare between those stops yet.`);
      plan.push({ holder, route: it.route, from: it.from, to: it.to, fare, code: route.code });
    }
    const total = plan.reduce((s, p) => s + p.fare, 0);
    const { txn } = await wallet.debit({ user: req.user._id, amount: total, reference, note: `${plan.length} tickets (group)` });
    const made = [];
    try {
      for (const p of plan) {
        const _id = new Ticket()._id;
        const expiresAt = new Date(Date.now() + config.ticketValidMinutes * 60 * 1000);
        const base = { _id, user: req.user._id, route: p.route, from: p.from, to: p.to, fare: p.fare, expiresAt };
        let ticket;
        for (let i = 0; i < 4 && !ticket; i++) {
          try {
            const code = shortCode();
            ticket = await Ticket.create({ ...base, code, token: signTicket({ ...base, code }), holder: p.holder, group: txn._id, shareId: newShareId() });
          } catch (err) {
            if (err.code !== 11000) throw err;
          }
        }
        if (!ticket) throw new Error('Could not create ticket code');
        made.push(ticket);
      }
    } catch (err) {
      // never keep money for tickets that weren't made
      const unpaid = plan.slice(made.length).reduce((s, p) => s + p.fare, 0);
      if (unpaid) await wallet.refund({ user: req.user._id, amount: unpaid, reference: `rf_auto_${txn._id}`, note: 'Some tickets could not be created' });
      throw err;
    }
    const tickets = [];
    for (const t of made) tickets.push(await present(t, true));
    res.status(201).json({ tickets, total, balance: (await User.findById(req.user._id)).balance });
  })
);

// A private link to one ticket, to send to the person travelling (WhatsApp, SMS…)
router.post(
  '/:id/share',
  requireUser('passenger'),
  asyncRoute(async (req, res) => {
    if (!isId(req.params.id)) throw httpError(404, 'Ticket not found.');
    const t = await Ticket.findOne({ _id: req.params.id, user: req.user._id });
    if (!t) throw httpError(404, 'Ticket not found.');
    if (t.status !== 'issued') throw httpError(400, 'Only a ticket that has not been used can be sent.');
    const name = String((req.body || {}).name || '').trim().slice(0, 60);
    if (name) t.holder = name;
    if (!t.shareId) t.shareId = newShareId();
    await t.save();
    res.json({ path: `/t/${t.shareId}`, ticket: await present(t, true) });
  })
);

// Stay on the bus past your stop: pay the fare from your current stop to the new one.
// Allowed before the bus reaches your stop, or at your stop while the bus is still there.
router.post(
  '/:id/extend',
  requireUser('passenger'),
  asyncRoute(async (req, res) => {
    const { to: newTo, key } = req.body || {};
    if (!isId(req.params.id) || !isId(newTo)) throw httpError(400, 'Choose the stop you are going to now.');
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(String(key || ''))) throw httpError(400, 'Something went wrong. Please refresh and try again.');
    const t = await Ticket.findOne({ _id: req.params.id, user: req.user._id });
    if (!t) throw httpError(404, 'Ticket not found.');
    const reference = `ext_${t._id}_${key}`;
    const done = await Transaction.findOne({ reference }).lean();
    if (done) {
      if (done.status !== 'success') throw httpError(409, 'This change did not go through. Please try again.');
      return res.json({ ticket: await present(await Ticket.findById(t._id), true), balance: (await User.findById(req.user._id)).balance, replay: true });
    }
    if (t.status !== 'used' || !t.trip) throw httpError(409, 'You can change your stop once you are on the bus.');
    const trip = await Trip.findOne(trips.activeFilter({ _id: t.trip })).lean();
    if (!trip) throw httpError(409, 'This trip has ended.');
    const from = trips.idx(trip, t.to);
    const k = trips.idx(trip, newTo);
    if (k < 0) throw httpError(400, 'That stop is not on this bus’s way.');
    if (k <= from) throw httpError(400, 'Choose a stop after your current one.');
    if (k <= trip.at) throw httpError(400, 'The bus has already passed that stop.');
    const wasDropped = !!t.alightedAt;
    if (wasDropped && !(trip.at === from && Date.now() - t.alightedAt.getTime() < STAY_WINDOW_MIN * 60e3))
      throw httpError(409, 'You have already got off. Buy a new ticket for the rest of your journey.');
    const extra = await fareFor(t.route, t.to, newTo);
    if (extra == null) throw httpError(404, 'There is no fare to that stop yet.');

    const route = await Route.findById(t.route).select('code').lean();
    const { txn } = await wallet.debit({ user: req.user._id, amount: extra, reference, note: `${route ? route.code : ''} stayed on (${t.code})` });
    // Only change the ticket if nobody else changed it meanwhile; otherwise give the money back
    const updated = await Ticket.findOneAndUpdate(
      { _id: t._id, to: t.to, alightedAt: wasDropped ? t.alightedAt : null, status: 'used' },
      { $set: { to: newTo, alightedAt: null }, $inc: { fare: extra }, $push: { changes: { from: t.to, to: newTo, fare: extra, at: new Date() } } },
      { returnDocument: 'after' }
    );
    if (!updated) {
      await wallet.refund({ user: req.user._id, amount: extra, reference: `rf_${reference}`, ticket: t._id, note: 'Stop change did not go through' });
      throw httpError(409, 'Your trip changed while we were saving. Please check it and try again.');
    }
    await Transaction.updateOne({ _id: txn._id }, { ticket: t._id });
    if (wasDropped) await Trip.updateOne({ _id: trip._id, alighted: { $gt: 0 } }, { $inc: { alighted: -1 } });
    res.json({ ticket: await present(updated, true), balance: (await User.findById(req.user._id)).balance, extra });
  })
);

// Rate the driver of this ride, 1 to 5 stars (can be changed while rating is open)
router.post(
  '/:id/rating',
  requireUser('passenger'),
  asyncRoute(async (req, res) => {
    if (!isId(req.params.id)) throw httpError(404, 'Ticket not found.');
    const stars = Number((req.body || {}).stars);
    if (!Number.isInteger(stars) || stars < 1 || stars > 5) throw httpError(400, 'Choose 1 to 5 stars.');
    const comment = String((req.body || {}).comment || '').trim().slice(0, 300);
    const t = await Ticket.findOne({ _id: req.params.id, user: req.user._id });
    if (!t) throw httpError(404, 'Ticket not found.');
    const trip = t.trip && (await Trip.findById(t.trip).select('driver').lean());
    if (t.status !== 'used' || !trip || !trip.driver) throw httpError(400, 'You can rate your driver once you have boarded.');
    if (!t.usedAt || Date.now() - t.usedAt.getTime() > RATE_HOURS * 3600e3) throw httpError(400, 'Rating for this ride has closed.');
    await Rating.updateOne({ ticket: t._id }, { $set: { stars, comment, user: req.user._id, driver: trip.driver, trip: trip._id } }, { upsert: true });
    res.json({ ticket: await present(t, true) });
  })
);

router.get(
  '/',
  requireUser('passenger'),
  asyncRoute(async (req, res) => {
    await expireOld(req.user._id);
    const list = await Ticket.find({ user: req.user._id }).sort({ createdAt: -1 }).limit(80);
    const tickets = [];
    for (const t of list) tickets.push(await present(t, t.status === 'issued'));
    res.json({ tickets });
  })
);

router.get(
  '/:id',
  requireUser('passenger'),
  asyncRoute(async (req, res) => {
    if (!isId(req.params.id)) throw httpError(404, 'Ticket not found.');
    await expireOld(req.user._id);
    const t = await Ticket.findOne({ _id: req.params.id, user: req.user._id });
    if (!t) throw httpError(404, 'Ticket not found.');
    res.json({ ticket: await present(t, true) });
  })
);

module.exports = router;
module.exports.present = present;
