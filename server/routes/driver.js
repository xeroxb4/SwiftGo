// Driver app API: start a trip, check tickets on board, mark arrivals (who gets off where), end the trip.
// Scans and arrivals made with no signal are queued on the phone and sent later through /sync.
const express = require('express');
const { Ticket, Validation, Vehicle, Route, Trip, Departure, Rating, DriverDoc, Stop } = require('../models');
const { hashPin, checkPin, validPin } = require('../lib/pins');
const { verifyTicket, publicJwk } = require('../lib/ticketsign');
const trips = require('../lib/trips');
const { asyncRoute, httpError, isId } = require('../lib/util');
const { requireUser } = require('../middleware/auth');
const { publicUser } = require('./auth');

const router = express.Router();
router.use(requireUser('driver', 'admin'));

// Everything the driver phone needs to keep working with no network
router.get(
  '/bootstrap',
  asyncRoute(async (req, res) => {
    const [vehicles, routes, current] = await Promise.all([
      Vehicle.find({ active: true }).select('plate label capacity route').sort({ label: 1, plate: 1 }).lean(),
      Route.find({ active: true }).populate({ path: 'stops', select: 'name area' }).select('code name color stops schedule').lean(),
      Trip.findOne(trips.activeFilter({ driver: req.user._id })).sort({ startedAt: -1 }),
    ]);
    res.json({
      user: publicUser(req.user),
      publicKey: publicJwk(),
      serverTime: Date.now(),
      vehicles: vehicles.map((v) => ({ id: String(v._id), plate: v.plate, label: v.label, capacity: v.capacity, route: v.route ? String(v.route) : null })),
      routes: routes.map((r) => ({ id: String(r._id), code: r.code, name: r.name, color: r.color, schedule: r.schedule, stops: (r.stops || []).map((s) => ({ id: String(s._id), name: s.name, area: s.area || '' })) })),
      trip: current ? await trips.tripOut(current) : null,
    });
  })
);

// ---------- Trips ----------
const ownTrip = async (req) => {
  if (!isId(req.params.id)) throw httpError(404, 'Trip not found.');
  const t = await Trip.findById(req.params.id);
  if (!t) throw httpError(404, 'Trip not found.');
  if (req.user.role !== 'admin' && String(t.driver) !== String(req.user._id)) throw httpError(403, 'This is not your trip.');
  return t;
};

router.get(
  '/trips/current',
  asyncRoute(async (req, res) => {
    const t = await Trip.findOne(trips.activeFilter({ driver: req.user._id })).sort({ startedAt: -1 });
    res.json({ trip: t ? await trips.tripOut(t) : null });
  })
);

router.post(
  '/trips',
  asyncRoute(async (req, res) => {
    const b = req.body || {};
    if (typeof b.clientId === 'string' && b.clientId) {
      const seen = await Trip.findOne({ clientId: b.clientId });
      if (seen) return res.json({ trip: await trips.tripOut(seen) });
    }
    if (!isId(b.vehicle)) throw httpError(400, 'Choose your bus first.');
    const vehicle = await Vehicle.findOne({ _id: b.vehicle, active: true }).lean();
    if (!vehicle) throw httpError(404, 'This bus is not in service.');
    const routeId = vehicle.route ? String(vehicle.route) : b.route;
    if (!isId(routeId)) throw httpError(400, 'Choose the route you are driving.');
    const route = await Route.findOne({ _id: routeId, active: true }).lean();
    if (!route) throw httpError(404, 'This route is not running.');
    if (!route.stops || route.stops.length < 2) throw httpError(400, 'This route has no stops yet.');
    const direction = b.direction === 'down' ? 'down' : 'up';
    // One active trip per driver and per bus: finish any that was left open
    const open = await Trip.find({ status: 'active', $or: [{ driver: req.user._id }, { vehicle: vehicle._id }] });
    for (const o of open) await trips.end(o);
    // Link the run to the timetable: the departure on this route and direction closest to now (within 45 min)
    const now = new Date();
    const deps = await Departure.find({ route: route._id, direction, active: true, days: now.getUTCDay() }).lean();
    const mins = (t) => +t.slice(0, 2) * 60 + +t.slice(3);
    const nowMin = now.getUTCHours() * 60 + now.getUTCMinutes();
    const best = deps.map((d) => ({ d, gap: Math.abs(mins(d.time) - nowMin) })).filter((x) => x.gap <= 45).sort((x, y) => x.gap - y.gap)[0];
    const trip = await Trip.create({
      vehicle: vehicle._id,
      route: route._id,
      driver: req.user._id,
      direction,
      departure: best ? best.d._id : undefined,
      stops: trips.travelOrder(route, direction),
      at: 0,
      visits: [],
      clientId: typeof b.clientId === 'string' && b.clientId ? b.clientId.slice(0, 64) : undefined,
    });
    await trips.arrive(trip, 0);
    res.status(201).json({ trip: await trips.tripOut(trip) });
  })
);

// Arrived at a stop: returns who to drop off here, and the updated trip
router.post(
  '/trips/:id/arrive',
  asyncRoute(async (req, res) => {
    const trip = await ownTrip(req);
    if (trip.status !== 'active') return res.json({ dropped: [], trip: await trips.tripOut(trip) });
    const when = req.body && req.body.at ? new Date(req.body.at) : new Date();
    const { dropped } = await trips.arrive(trip, req.body && req.body.index, Number.isNaN(when.getTime()) ? new Date() : when);
    await learnStop(trip, req.body);
    const fresh = await Trip.findById(trip._id);
    res.json({ dropped, trip: await trips.tripOut(fresh) });
  })
);

// The bus's GPS position while a trip is running (sent every few seconds by the driver's phone)
const gps = (b) => {
  const lat = Number(b && b.lat), lng = Number(b && b.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  const num = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? undefined : Number(v));
  return { lat, lng, acc: num(b.acc), heading: num(b.heading), speed: num(b.speed) };
};
router.post(
  '/trips/:id/pos',
  asyncRoute(async (req, res) => {
    const p = gps(req.body);
    if (!p) throw httpError(400, 'Location not valid.');
    const r = await Trip.updateOne({ _id: isId(req.params.id) ? req.params.id : null, driver: req.user._id, status: 'active' }, { $set: { pos: { ...p, at: new Date() } } });
    res.json({ ok: r.matchedCount === 1 });
  })
);
// A stop with no map location gets the bus's position when the driver arrives there (if the GPS is accurate)
async function learnStop(trip, body) {
  const p = gps(body);
  if (!p || !(p.acc <= 100)) return;
  const i = Math.floor(Number(body.index));
  const id = trip.stops[i] && (trip.stops[i]._id || trip.stops[i]);
  if (id) await Stop.updateOne({ _id: id, $or: [{ lat: null }, { lat: { $exists: false } }] }, { $set: { lat: p.lat, lng: p.lng } });
}

router.post(
  '/trips/:id/end',
  asyncRoute(async (req, res) => {
    const trip = await ownTrip(req);
    await trips.end(trip);
    res.json({ trip: await trips.tripOut(await Trip.findById(trip._id)) });
  })
);

// ---------- Checking tickets ----------
// One scan. Same rules as the phone uses offline, plus the server's record of used tickets.
async function check({ token, vehicle, trip: tripId, scannedAt, offline, clientId }, driver) {
  const when = scannedAt ? new Date(scannedAt) : new Date();
  const at = Number.isNaN(when.getTime()) || when > new Date(Date.now() + 5 * 60 * 1000) ? new Date() : when;
  if (clientId) {
    const seen = await Validation.findOne({ clientId }).lean();
    if (seen) return { result: seen.result, duplicate: true };
  }
  const trip = isId(tripId) ? await Trip.findById(tripId) : null;
  const vehId = trip ? trip.vehicle : isId(vehicle) ? vehicle : null;
  const veh = vehId ? await Vehicle.findById(vehId).lean() : null;
  const payload = verifyTicket(token);
  const log = (result, ticket) =>
    Validation.create({ ticket, vehicle: veh && veh._id, driver: driver._id, trip: trip && trip._id, scannedAt: at, offline: !!offline, result, clientId: clientId || undefined }).catch((e) => {
      if (e.code !== 11000) throw e;
    });

  if (!payload) {
    await log('invalid');
    return { result: 'invalid' };
  }
  const ticket = await Ticket.findById(payload.i).populate([{ path: 'from', select: 'name' }, { path: 'to', select: 'name' }, { path: 'route', select: 'code name' }, { path: 'user', select: 'name' }]);
  if (!ticket) {
    await log('invalid');
    return { result: 'invalid' };
  }
  const info = {
    id: String(ticket._id),
    code: ticket.code,
    name: trips.firstName(ticket.user),
    from: ticket.from && ticket.from.name,
    to: ticket.to && ticket.to.name,
    toId: ticket.to && String(ticket.to._id),
    fromId: ticket.from && String(ticket.from._id),
    route: ticket.route && ticket.route.code,
    fare: ticket.fare,
    booked: ticket.validFrom ? new Date(ticket.validFrom.getTime() + 15 * 60000).toISOString().slice(11, 16) : undefined, // pass: time the bus is due at their stop
  };
  if (trip) {
    // offline scans were checked against the bus position on the phone at the time
    const problem = trips.tripProblem(trip, ticket, { ignorePosition: !!offline });
    if (problem) {
      await log(problem, ticket._id);
      return { result: problem, ...info };
    }
    info.stopsToGo = trips.idx(trip, ticket.to) - trip.at;
  } else if (veh && veh.route && String(veh.route) !== String(ticket.route._id)) {
    await log('wrong_route', ticket._id);
    return { result: 'wrong_route', ...info };
  }
  if (ticket.status === 'refunded') {
    await log('refunded', ticket._id);
    return { result: 'refunded', ...info };
  }
  if (ticket.status === 'used') {
    await log('already_used', ticket._id);
    return { result: 'already_used', usedAt: ticket.usedAt, ...info };
  }
  if (ticket.expiresAt < at) {
    if (!ticket.pass) await Ticket.updateOne({ _id: ticket._id, status: 'issued' }, { status: 'expired' });
    await log('expired', ticket._id);
    return { result: 'expired', ...info };
  }
  // A booked pass day opens 15 minutes before the bus reaches the passenger's stop
  if (ticket.validFrom && ticket.validFrom.getTime() > at.getTime() + 60 * 1000) {
    await log('too_early', ticket._id);
    return { result: 'too_early', validFrom: ticket.validFrom, ...info };
  }
  // No standing: refuse when the bus is full (offline scans already happened; the passenger is on board)
  if (trip && !offline && trip.status === 'active') {
    const full = trips.seatProblem({ onBoard: trip.boarded - trip.alighted, capacity: veh && veh.capacity, held: await trips.heldSeats(trip), ticketId: ticket._id, stopIndexOf: (id) => trips.idx(trip, id), at: trip.at });
    if (full) {
      await log('full', ticket._id);
      return { result: 'full', held: full.held, ...info };
    }
  }
  // Atomic: only one scan can ever turn an issued ticket into a used one
  const used = await Ticket.findOneAndUpdate(
    { _id: ticket._id, status: { $in: ['issued', 'expired'] } },
    { status: 'used', usedAt: at, vehicle: veh && veh._id, driver: driver._id, ...(trip ? { trip: trip._id } : {}) },
    { returnDocument: 'after' }
  );
  if (!used) {
    await log('already_used', ticket._id);
    return { result: 'already_used', ...info };
  }
  if (trip) {
    await Trip.updateOne({ _id: trip._id }, { $inc: { boarded: 1 } });
    // a late offline sync after the bus already passed their stop: they're off
    if (trips.idx(trip, ticket.to) <= trip.at && offline) {
      await Ticket.updateOne({ _id: ticket._id }, { alightedAt: at });
      await Trip.updateOne({ _id: trip._id }, { $inc: { alighted: 1 } });
    }
  }
  await log('ok', ticket._id);
  return { result: 'ok', ...info };
}

router.post(
  '/validate',
  asyncRoute(async (req, res) => {
    const b = req.body || {};
    if (typeof b.token !== 'string' || b.token.length > 2000) throw httpError(400, 'No ticket to check.');
    res.json(await check({ token: b.token, vehicle: b.vehicle, trip: b.trip, scannedAt: b.scannedAt, offline: false, clientId: b.clientId }, req.user));
  })
);

// A passenger whose phone has died can read out their ticket code; the driver types it in
const lookupLimit = require('express-rate-limit')({ windowMs: 10 * 60 * 1000, limit: 40, standardHeaders: 'draft-7', legacyHeaders: false, message: { error: 'Too many code look-ups. Please wait a few minutes.' } });
router.post(
  '/lookup',
  lookupLimit,
  asyncRoute(async (req, res) => {
    const raw = String((req.body && req.body.code) || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (raw.length !== 6) throw httpError(400, 'Ticket codes have 6 letters and numbers, e.g. K7Q-4M2.');
    const t = await Ticket.findOne({ code: `${raw.slice(0, 3)}-${raw.slice(3)}` }).select('token').lean();
    if (!t) throw httpError(404, 'No ticket has that code. Check it with the passenger.');
    res.json({ token: t.token });
  })
);

// Work done with no signal, sent in order when the phone is back online.
// Items: { kind: 'scan', token, trip, vehicle, clientId, scannedAt } | { kind: 'arrive', trip, index, at, clientId } | { kind: 'end', trip, at, clientId }
router.post(
  '/sync',
  asyncRoute(async (req, res) => {
    const items = Array.isArray(req.body && req.body.items) ? req.body.items.slice(0, 300) : [];
    const results = [];
    for (const it of items) {
      if (!it || typeof it.clientId !== 'string') continue;
      const kind = it.kind || 'scan';
      try {
        if (kind === 'scan') {
          if (typeof it.token !== 'string') continue;
          results.push({ clientId: it.clientId, ...(await check({ ...it, offline: true }, req.user)) });
        } else if (kind === 'arrive' || kind === 'end') {
          const t = isId(it.trip) ? await Trip.findById(it.trip) : null;
          if (t && (req.user.role === 'admin' || String(t.driver) === String(req.user._id)) && t.status === 'active') {
            const when = it.at && !Number.isNaN(new Date(it.at).getTime()) ? new Date(it.at) : new Date();
            if (kind === 'arrive') await trips.arrive(t, it.index, when);
            else await trips.end(t, when);
          }
          results.push({ clientId: it.clientId, result: 'ok' });
        }
      } catch (err) {
        if (err.status) results.push({ clientId: it.clientId, result: 'error' });
        else throw err;
      }
    }
    res.json({ results });
  })
);

router.get(
  '/today',
  asyncRoute(async (req, res) => {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    const [ok, bad, tripsToday] = await Promise.all([
      Validation.countDocuments({ driver: req.user._id, result: 'ok', scannedAt: { $gte: start } }),
      Validation.countDocuments({ driver: req.user._id, result: { $ne: 'ok' }, scannedAt: { $gte: start } }),
      Trip.countDocuments({ driver: req.user._id, startedAt: { $gte: start } }),
    ]);
    res.json({ boarded: ok, rejected: bad, trips: tripsToday });
  })
);

// ---------- The driver's own profile: ratings, recent trips, ID papers, PIN ----------
const DOC_MAX = 3 * 1024 * 1024; // one photo (the app shrinks them to well under this)
const IMG = /^image\/(jpeg|png|webp)$/;
const docOut = (d) => ({ kind: d.kind, status: d.status, note: d.note || '', size: d.size, at: d.updatedAt });
const papersOut = (u) => ({ ghanaCard: (u.papers && u.papers.ghanaCard) || '', licenceNo: (u.papers && u.papers.licenceNo) || '', licenceClass: (u.papers && u.papers.licenceClass) || '', licenceExpiry: (u.papers && u.papers.licenceExpiry) || '' });

router.get(
  '/profile',
  asyncRoute(async (req, res) => {
    const me = req.user._id;
    const since = new Date(Date.now() - 7 * 864e5);
    const [stars, recent, docs, week] = await Promise.all([
      Rating.aggregate([{ $match: { driver: me } }, { $group: { _id: '$stars', n: { $sum: 1 } } }]),
      Rating.find({ driver: me, comment: { $ne: '' } }).sort({ updatedAt: -1 }).limit(5).select('stars comment updatedAt').lean(),
      DriverDoc.find({ user: me }).select('-data').lean(),
      Trip.aggregate([{ $match: { driver: me, startedAt: { $gte: since } } }, { $group: { _id: null, trips: { $sum: 1 }, boarded: { $sum: '$boarded' } } }]),
    ]);
    const counts = [1, 2, 3, 4, 5].map((s) => (stars.find((x) => x._id === s) || {}).n || 0);
    const n = counts.reduce((a, b) => a + b, 0);
    res.json({
      user: { ...publicUser(req.user), since: req.user.createdAt },
      rating: n ? { avg: Math.round((counts.reduce((a, c, i) => a + c * (i + 1), 0) / n) * 10) / 10, n, counts } : null,
      comments: recent.map((r) => ({ stars: r.stars, comment: r.comment, at: r.updatedAt })), // no passenger names
      week: { trips: (week[0] || {}).trips || 0, boarded: (week[0] || {}).boarded || 0 },
      papers: papersOut(req.user),
      docs: DriverDoc.schema.path('kind').enumValues.map((k) => { const d = docs.find((x) => x.kind === k); return d ? docOut(d) : { kind: k, status: 'missing' }; }),
    });
  })
);

// Ghana Card and licence numbers
router.put(
  '/profile/papers',
  asyncRoute(async (req, res) => {
    const b = req.body || {};
    const ghanaCard = String(b.ghanaCard || '').trim().toUpperCase().replace(/\s+/g, '');
    const licenceNo = String(b.licenceNo || '').trim().toUpperCase().slice(0, 30);
    const licenceClass = String(b.licenceClass || '').trim().toUpperCase().slice(0, 10);
    const licenceExpiry = String(b.licenceExpiry || '').trim();
    if (ghanaCard && !/^GHA-\d{9}-\d$/.test(ghanaCard)) throw httpError(400, 'Ghana Card number looks like GHA-123456789-0.');
    if (licenceExpiry && !/^\d{4}-\d{2}-\d{2}$/.test(licenceExpiry)) throw httpError(400, 'Choose the licence expiry date.');
    req.user.papers = { ghanaCard, licenceNo, licenceClass, licenceExpiry };
    await req.user.save();
    res.json({ papers: papersOut(req.user) });
  })
);

// One photo of a document (raw image bytes). Sending it again replaces it and it is checked again.
router.put(
  '/profile/docs/:kind',
  express.raw({ type: ['image/jpeg', 'image/png', 'image/webp'], limit: DOC_MAX }),
  asyncRoute(async (req, res) => {
    const kind = req.params.kind;
    if (!DriverDoc.schema.path('kind').enumValues.includes(kind)) throw httpError(404, 'Unknown document.');
    const type = String(req.get('content-type') || '').split(';')[0];
    if (!IMG.test(type) || !Buffer.isBuffer(req.body) || !req.body.length) throw httpError(400, 'Send a photo (JPEG or PNG).');
    const d = await DriverDoc.findOneAndUpdate(
      { user: req.user._id, kind },
      { $set: { type, size: req.body.length, data: req.body, status: 'pending', note: '' }, $unset: { reviewedBy: 1, reviewedAt: 1 } },
      { upsert: true, returnDocument: 'after', projection: { data: 0 } }
    );
    res.json({ doc: docOut(d) });
  })
);
// The driver can look at their own photo
router.get(
  '/profile/docs/:kind',
  asyncRoute(async (req, res) => {
    const d = await DriverDoc.findOne({ user: req.user._id, kind: req.params.kind }).lean();
    if (!d) throw httpError(404, 'Not uploaded yet.');
    res.set('Content-Type', d.type).set('Cache-Control', 'private, no-store').send(Buffer.from(d.data.buffer || d.data));
  })
);

// Change my PIN (needs the current one)
router.post(
  '/profile/pin',
  asyncRoute(async (req, res) => {
    const { current, pin } = req.body || {};
    if (!checkPin(current, req.user.pinHash)) throw httpError(400, 'Your current PIN is not correct.');
    if (!validPin(pin)) throw httpError(400, 'The new PIN must be 4 to 8 digits.');
    if (String(current) === String(pin)) throw httpError(400, 'Choose a different PIN.');
    req.user.pinHash = hashPin(pin);
    req.user.tokenVersion += 1; // other phones are signed out
    await req.user.save();
    res.json({ ok: true, token: require('../lib/sessions').issue(req.user) });
  })
);

// My last trips
router.get(
  '/history',
  asyncRoute(async (req, res) => {
    const list = await Trip.find({ driver: req.user._id }).sort({ startedAt: -1 }).limit(30).populate('route', 'code name color').populate('vehicle', 'label plate').populate('stops', 'name').lean();
    res.json({
      trips: list.map((t) => ({
        id: String(t._id), status: t.status, direction: t.direction, startedAt: t.startedAt, endedAt: t.endedAt || null,
        route: t.route && { code: t.route.code, name: t.route.name, color: t.route.color },
        bus: t.vehicle ? t.vehicle.label || t.vehicle.plate : '',
        from: t.stops[0] ? t.stops[0].name : '', to: t.stops.length ? t.stops[t.stops.length - 1].name : '',
        boarded: t.boarded,
      })),
    });
  })
);

module.exports = router;
