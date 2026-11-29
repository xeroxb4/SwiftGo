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
  };
  if (people) {
    out.manifest = people;
    // how many get off at each stop (still on board)
    out.drops = stops.map((s) => people.filter((p) => p.to === s.id && !p.alightedAt).length);
  }
  return out;
}

// Bus arrives at stop `index`: move the trip on and drop everyone whose stop it is (or who missed theirs)
async function arrive(trip, index, when = new Date()) {
  const i = Math.max(0, Math.min(trip.stops.length - 1, Math.floor(Number(index))));
  if (!Number.isFinite(i)) return { dropped: [] };
  if (i > trip.at || (i === trip.at && !trip.visits.some((v) => String(v.stop) === String(trip.stops[i])))) {
    await Trip.updateOne({ _id: trip._id, at: { $lte: i } }, { $set: { at: i }, $push: { visits: { stop: trip.stops[i], at: when } } });
    trip.at = Math.max(trip.at, i);
  }
  const ids = trip.stops.slice(0, i + 1).map(String);
  const due = await Ticket.find({ trip: trip._id, alightedAt: null, to: { $in: ids } }).populate('user', 'name').select('code to user').lean();
  if (due.length) {
    await Ticket.updateMany({ _id: { $in: due.map((t) => t._id) }, alightedAt: null }, { alightedAt: when });
    await Trip.updateOne({ _id: trip._id }, { $inc: { alighted: due.length } });
  }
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
async function liveForRoute(routeId) {
  const trips = await Trip.find(activeFilter({ route: routeId })).populate('vehicle', 'label plate capacity').populate('stops', 'name lat lng').lean();
  return trips.map((t) => ({
    id: String(t._id),
    direction: t.direction,
    bus: t.vehicle ? t.vehicle.label || t.vehicle.plate : 'Bus',
    stops: t.stops.map((s) => String(s._id)),
    at: t.at,
    atName: t.stops[t.at] ? t.stops[t.at].name : '',
    next: t.stops[t.at + 1] ? t.stops[t.at + 1].name : '',
    seatsFree: t.vehicle ? Math.max(0, t.vehicle.capacity - (t.boarded - t.alighted)) : null,
    pos: posOut(t.pos),
    updatedAt: t.updatedAt,
  }));
}

module.exports = { posOut, stopPos, activeFilter, travelOrder, tripProblem, idx, manifest, tripOut, arrive, end, liveForRoute, firstName, STALE_HOURS };
