// Trips: one run of a bus along its route. Used by the driver app (who to drop where),
// the passenger app (where is my bus, how many stops to go) and the operator dashboard (live buses).
const { Trip, Ticket } = require('../models');

const STALE_HOURS = 8; // a trip nobody ended is treated as finished after this long
const freshSince = () => new Date(Date.now() - STALE_HOURS * 3600 * 1000);
const activeFilter = (extra = {}) => ({ ...extra, status: 'active', startedAt: { $gte: freshSince() } });

// Stops in travel order for a direction ("up" = the route's order, "down" = reversed)
const travelOrder = (route, direction) => {
  const ids = (route.stops || []).map((s) => String(s._id || s));
  return direction === 'down' ? ids.reverse() : ids;
};

// The bus's GPS position, if the driver's phone sent one recently
const POS_FRESH_MS = 3 * 60 * 1000;
const posOut = (p) => (p && Number.isFinite(p.lat) && p.at && Date.now() - new Date(p.at).getTime() < POS_FRESH_MS ? { lat: p.lat, lng: p.lng, heading: Number.isFinite(p.heading) ? p.heading : null, speed: Number.isFinite(p.speed) ? p.speed : null, at: p.at } : null);
const stopPos = (s) => (s && Number.isFinite(s.lat) && Number.isFinite(s.lng) ? { lat: s.lat, lng: s.lng } : null);

// How many minutes this run has been taking per stop so far (from its arrival times). null until 2 stops are reached.
function perStopMinutes(trip) {
  const v = (trip.visits || []).filter((x) => x && x.at).map((x) => new Date(x.at).getTime()).sort((a, b) => a - b);
  if (v.length < 2) return null;
  const m = (v[v.length - 1] - v[0]) / (v.length - 1) / 60000;
  return Math.min(30, Math.max(0.5, Math.round(m * 10) / 10));
}

const idx = (trip, stopId) => trip.stops.map(String).indexOf(String(stopId && (stopId._id || stopId)));

// Is this ticket right for this trip? Returns a result code, or null when it's fine.
//   wrong_route      ticket is for another route
//   wrong_direction  bus is going the other way
//   stop_passed      the bus has already passed the passenger's stop
function tripProblem(trip, ticket, { ignorePosition = false } = {}) {
  if (String(trip.route._id || trip.route) !== String(ticket.route._id || ticket.route)) return 'wrong_route';
  const from = idx(trip, ticket.from);
  const to = idx(trip, ticket.to);
  if (from < 0 || to < 0) return 'wrong_route';
  if (to < from) return 'wrong_direction';
  if (!ignorePosition && to <= trip.at) return 'stop_passed';
  return null;
}

const firstName = (u) => ((u && u.name) || '').trim().split(/\s+/)[0] || '';

// Everyone who boarded this trip
async function manifest(trip) {
  const list = await Ticket.find({ trip: trip._id }).populate('user', 'name').select('code from to user usedAt alightedAt fare').sort({ usedAt: 1 }).lean();
  return list.map((t) => ({
    id: String(t._id),
    code: t.code,
    name: firstName(t.user),
    from: String(t.from),
    to: String(t.to),
    fare: t.fare,
    boardedAt: t.usedAt,
    alightedAt: t.alightedAt || null,
  }));
}

// Full picture of a trip for the driver and the operator
// Seats booked ahead on this run (passes for its timetable slot that day, not boarded yet): kept free for them.
async function heldSeats(trip) {
  if (!trip.departure) return [];
  const day = new Date(trip.startedAt || Date.now()).toISOString().slice(0, 10);
  const list = await Ticket.find({ departure: trip.departure, serviceDate: day, status: 'issued' }).select('_id from').lean();
  return list.map((t) => ({ id: String(t._id), from: String(t.from) }));
}

// The no-standing rule. Nobody boards once every seat is taken, and a walk-on rider can't take a seat
// that is held for someone with a booking further along the route. Returns how many seats are held ahead.
function seatProblem({ onBoard, capacity, held, ticketId, stopIndexOf, at }) {
  const cap = capacity || 18;
  const mine = held.some((h) => h.id === String(ticketId));
  const ahead = held.filter((h) => h.id !== String(ticketId) && stopIndexOf(h.from) >= at).length;
  if (onBoard >= cap || (!mine && onBoard + ahead >= cap)) return { full: true, held: ahead };
  return null;
}

async function tripOut(trip, { withManifest = true } = {}) {
  await trip.populate([
    { path: 'route', select: 'code name color' },
    { path: 'vehicle', select: 'label plate capacity' },
    { path: 'driver', select: 'name phone' },
    { path: 'stops', select: 'name area lat lng' },
  ]);
  const people = withManifest ? await manifest(trip) : null;
  const stops = trip.stops.map((s) => ({ id: String(s._id), name: s.name, area: s.area || '', ...(stopPos(s) || {}) }));
  const onBoard = people ? people.filter((p) => !p.alightedAt).length : trip.boarded - trip.alighted;
  const out = {
    id: String(trip._id),
    status: trip.status,
    direction: trip.direction,
    route: trip.route && { id: String(trip.route._id), code: trip.route.code, name: trip.route.name, color: trip.route.color },
    vehicle: trip.vehicle && { id: String(trip.vehicle._id), label: trip.vehicle.label, plate: trip.vehicle.plate, capacity: trip.vehicle.capacity },
    driver: trip.driver && { id: String(trip.driver._id), name: trip.driver.name, phone: trip.driver.phone },
    stops,
    at: trip.at,
    visits: (trip.visits || []).map((v) => ({ stop: String(v.stop), at: v.at })),
    startedAt: trip.startedAt,
    endedAt: trip.endedAt || null,
    boarded: trip.boarded,
    alighted: trip.alighted,
    onBoard,
    pos: posOut(trip.pos),
    perStop: perStopMinutes(trip),
    held: trip.status === 'active' ? await heldSeats(trip) : [],
  };
  if (people) {
    out.manifest = people;
    // how many get off at each stop (still on board)
    out.drops = stops.map((s) => people.filter((p) => p.to === s.id && !p.alightedAt).length);
  }
  return out;
}

// Bus arrives at stop `index`: move the trip on and drop everyone whose stop it is (or who missed theirs)
// ---------- Phone alerts as the bus moves ----------
// Waiting passengers: "your bus is 2 stops away" / "your bus is at your stop".
// On board: "your stop is next" / "you're at your stop". Each alert is sent once per ticket per trip.
async function sendAlerts(trip, i, droppedNow, when) {
  if (Date.now() - new Date(when).getTime() > 5 * 60 * 1000) return; // an old arrival synced late: too late to be useful
  const push = require('./push');
  const { Stop, Route, Vehicle } = require('../models');
  const stops = trip.stops.map((s) => String(s._id || s));
  const [stopDocs, route, vehicle] = await Promise.all([
    Stop.find({ _id: { $in: stops } }).select('name').lean(),
    Route.findById(trip.route._id || trip.route).select('code').lean(),
    Vehicle.findById(trip.vehicle._id || trip.vehicle).select('label plate').lean(),
  ]);
  const name = (id) => (stopDocs.find((s) => String(s._id) === String(id)) || {}).name || 'your stop';
  const code = route ? route.code : '';
  const bus = vehicle ? vehicle.plate : '';
  const now = Date.now();
  const jobs = [];
  // send once: only if this ticket hasn't had this alert for this trip yet (atomic, so two arrivals can't both send)
  const once = async (t, kind, msg) => {
    const key = `${trip._id}:${kind}`;
    const r = await Ticket.updateOne({ _id: t._id, alerts: { $ne: key } }, { $addToSet: { alerts: key } });
    if (r.modifiedCount) jobs.push(push.notify(t.user, { ...msg, url: `/app#ticket=${t._id}`, tag: `sg-${t._id}` }));
  };

  // 1) people waiting at one of the next stops (bus heading their way, ticket open)
  const ahead = stops.slice(i, i + 3);
  const waiting = await Ticket.find({
    route: trip.route._id || trip.route, status: 'issued', expiresAt: { $gt: new Date(now) }, from: { $in: ahead },
    $or: [{ validFrom: null }, { validFrom: { $lte: new Date(now + 45 * 60 * 1000) } }],
  }).select('user from to alerts').lean();
  for (const t of waiting) {
    const k = stops.indexOf(String(t.from)), d = stops.indexOf(String(t.to));
    if (k < i || d <= k) continue; // already passed, or the bus is going the other way
    const away = k - i;
    if (away === 0) await once(t, 'here', { title: `Your ${code} bus is at ${name(t.from)}`, body: `Bus ${bus} is here now. Show your QR ticket to the driver.` });
    else if (!(t.alerts || []).includes(`${trip._id}:here`)) await once(t, 'near', { title: `Your ${code} bus is ${away} stop${away > 1 ? 's' : ''} away`, body: `Head to ${name(t.from)} now. Bus ${bus} is at ${name(stops[i])}.` });
  }
  // 2) on board: their stop is the next one
  if (stops[i + 1]) {
    const riders = await Ticket.find({ trip: trip._id, alightedAt: null, to: stops[i + 1] }).select('user to alerts').lean();
    for (const t of riders) await once(t, `next-${t.to}`, { title: `Your stop is next: ${name(t.to)}`, body: 'Get ready to get off. Going further? Change your stop in the app.' });
  }
  // 3) just dropped at their stop
  for (const t of droppedNow) await once(t, `at-${t.to}`, { title: `You're at ${name(t.to)}`, body: 'Have a good day! Staying on? Open the app to change your stop.' });

  await Promise.allSettled(jobs);
}

async function arrive(trip, index, when = new Date()) {
  const i = Math.max(0, Math.min(trip.stops.length - 1, Math.floor(Number(index))));
  if (!Number.isFinite(i)) return { dropped: [] };
  if (i > trip.at || (i === trip.at && !trip.visits.some((v) => String(v.stop) === String(trip.stops[i])))) {
    await Trip.updateOne({ _id: trip._id, at: { $lte: i } }, { $set: { at: i }, $push: { visits: { stop: trip.stops[i], at: when } } });
    trip.at = Math.max(trip.at, i);
  }
  const ids = trip.stops.slice(0, i + 1).map(String);
  const due = await Ticket.find({ trip: trip._id, alightedAt: null, to: { $in: ids } }).populate('user', 'name').select('code to user alerts').lean();
  if (due.length) {
    await Ticket.updateMany({ _id: { $in: due.map((t) => t._id) }, alightedAt: null }, { alightedAt: when });
    await Trip.updateOne({ _id: trip._id }, { $inc: { alighted: due.length } });
  }
  await sendAlerts(trip, i, due.filter((t) => String(t.to) === String(trip.stops[i]._id || trip.stops[i])).map((t) => ({ ...t, user: t.user && t.user._id })), when);
  return { dropped: due.map((t) => ({ id: String(t._id), code: t.code, name: firstName(t.user), to: String(t.to) })) };
}

async function end(trip, when = new Date()) {
  if (trip.status !== 'active') return;
  const left = await Ticket.countDocuments({ trip: trip._id, alightedAt: null });
  await Ticket.updateMany({ trip: trip._id, alightedAt: null }, { alightedAt: when });
  await Trip.updateOne({ _id: trip._id, status: 'active' }, { status: 'ended', endedAt: when, $inc: { alighted: left } });
  trip.status = 'ended';
}

// Buses running on a route now (public: no personal data)
// Driver details for the bus card: first name, average rating, trips driven (no phone numbers)
async function driverCards(ids) {
  const { User, Rating } = require('../models');
  const uniq = [...new Set(ids.filter(Boolean).map(String))];
  if (!uniq.length) return {};
  const oids = uniq.map((x) => new (require('mongoose').Types.ObjectId)(x));
  const [users, stars, runs] = await Promise.all([
    User.find({ _id: { $in: oids } }).select('name').lean(),
    Rating.aggregate([{ $match: { driver: { $in: oids } } }, { $group: { _id: '$driver', avg: { $avg: '$stars' }, n: { $sum: 1 } } }]),
    Trip.aggregate([{ $match: { driver: { $in: oids } } }, { $group: { _id: '$driver', n: { $sum: 1 } } }]),
  ]);
  const out = {};
  for (const id of uniq) {
    const u = users.find((x) => String(x._id) === id), r = stars.find((x) => String(x._id) === id), t = runs.find((x) => String(x._id) === id);
    out[id] = { name: firstName(u) || 'Driver', rating: r ? Math.round(r.avg * 10) / 10 : null, ratings: r ? r.n : 0, trips: t ? t.n : 0 };
  }
  return out;
}

async function liveForRoute(routeId) {
  const trips = await Trip.find(activeFilter({ route: routeId })).populate('vehicle', 'label plate capacity').populate('stops', 'name lat lng').lean();
  const cards = await driverCards(trips.map((t) => t.driver));
  return trips.map((t) => ({
    plate: t.vehicle ? t.vehicle.plate : '',
    driver: cards[String(t.driver)] || null,
    id: String(t._id),
    direction: t.direction,
    bus: t.vehicle ? t.vehicle.label || t.vehicle.plate : 'Bus',
    stops: t.stops.map((s) => String(s._id)),
    at: t.at,
    atName: t.stops[t.at] ? t.stops[t.at].name : '',
    next: t.stops[t.at + 1] ? t.stops[t.at + 1].name : '',
    seatsFree: t.vehicle ? Math.max(0, t.vehicle.capacity - (t.boarded - t.alighted)) : null,
    pos: posOut(t.pos),
    perStop: perStopMinutes(t),
    updatedAt: t.updatedAt,
  }));
}

// Every bus on a trip right now that has a GPS position (for "buses near you" on the passenger home screen)
async function liveAll() {
  const list = await Trip.find(activeFilter({ 'pos.at': { $gte: new Date(Date.now() - POS_FRESH_MS) } })).populate('vehicle', 'label plate').populate('route', 'code name color').populate('stops', 'name').lean();
  return list.map((t) => ({ id: String(t._id), route: t.route && { id: String(t.route._id), code: t.route.code, name: t.route.name, color: t.route.color }, bus: t.vehicle ? t.vehicle.label || t.vehicle.plate : 'Bus', to: t.stops.length ? t.stops[t.stops.length - 1].name : '', atName: t.stops[t.at] ? t.stops[t.at].name : '', pos: posOut(t.pos) })).filter((b) => b.pos);
}

module.exports = { heldSeats, seatProblem, liveAll, driverCards, perStopMinutes, posOut, stopPos, activeFilter, travelOrder, tripProblem, idx, manifest, tripOut, arrive, end, liveForRoute, firstName, STALE_HOURS };
