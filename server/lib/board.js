// The departure board: every timetabled bus for a day, with its scheduled and estimated times and a live
// status worked out from the driver's trip for that slot (trips record which timetable slot they serve).
// Ghana time = UTC, so times here are UTC.
const { Departure, Route, Trip, SeatCount } = require('../models');
const trips = require('./trips');

const toMin = (hhmm) => +hhmm.slice(0, 2) * 60 + +hhmm.slice(3, 5);
const toHHMM = (min) => { const m = ((Math.round(min) % 1440) + 1440) % 1440; return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`; };
const minOfDay = (d) => d.getUTCHours() * 60 + d.getUTCMinutes() + d.getUTCSeconds() / 60;

const LATE_AFTER = 5; // minutes after the scheduled time with no bus out: "Delayed"
const DUE_WITHIN = 30; // minutes before departure: "On time" (before that: "Scheduled")

async function board(date, now = new Date()) {
  const day = new Date(`${date}T00:00:00Z`);
  const dow = day.getUTCDay();
  const isToday = date === now.toISOString().slice(0, 10);
  const nowMin = isToday ? minOfDay(now) : date < now.toISOString().slice(0, 10) ? 1e9 : -1e9;

  const deps = await Departure.find({ active: true, days: dow }).populate('vehicle', 'label plate capacity').lean();
  if (!deps.length) return [];
  const routes = await Route.find({ _id: { $in: [...new Set(deps.map((d) => String(d.route)))] }, active: true }).populate('stops', 'name').lean();
  const runs = await Trip.find({ departure: { $in: deps.map((d) => d._id) }, startedAt: { $gte: day, $lt: new Date(day.getTime() + 864e5) } })
    .sort({ startedAt: -1 }).populate('vehicle', 'label plate capacity').populate('stops', 'name').lean();
  const seats = await SeatCount.find({ departure: { $in: deps.map((d) => d._id) }, date }).lean();

  const out = [];
  for (const d of deps) {
    const r = routes.find((x) => String(x._id) === String(d.route));
    if (!r || !r.stops || r.stops.length < 2) continue;
    const order = d.direction === 'down' ? [...r.stops].reverse() : r.stops;
    const perStop = r.minutesPerStop || 5;
    const legs = order.length - 1;
    const dep = toMin(d.time), arr = dep + legs * perStop;
    const cap = (d.vehicle && d.vehicle.capacity) || d.capacity || 18;
    const booked = (seats.find((x) => String(x.departure) === String(d._id)) || {}).n || 0;
    const trip = runs.find((t) => String(t.departure) === String(d._id));
    const row = {
      id: String(d._id),
      route: { id: String(r._id), code: r.code, name: r.name, color: r.color },
      direction: d.direction,
      from: order[0].name,
      to: order[order.length - 1].name,
      stops: order.length,
      departs: d.time,
      arrives: toHHMM(arr),
      bus: d.vehicle ? d.vehicle.label || d.vehicle.plate : null,
      seatsLeft: Math.max(0, cap - booked),
      status: 'scheduled',
    };
    if (trip) {
      const last = trip.stops.length - 1;
      const per = trips.perStopMinutes(trip) || perStop;
      const startMin = minOfDay(new Date(trip.startedAt));
      const late = Math.round(startMin - dep);
      row.trip = { id: String(trip._id), bus: trip.vehicle ? trip.vehicle.label || trip.vehicle.plate : 'Bus', plate: trip.vehicle ? trip.vehicle.plate : '', at: trip.stops[trip.at] ? trip.stops[trip.at].name : '', stopsToGo: Math.max(0, last - trip.at), pos: trips.posOut(trip.pos) };
      row.seatsLeft = Math.max(0, ((trip.vehicle && trip.vehicle.capacity) || cap) - (trip.boarded - trip.alighted));
      row.departed = toHMfrom(trip.startedAt);
      if (trip.status === 'ended' || trip.at >= last) {
        const lastVisit = (trip.visits || []).filter((v) => v.at).map((v) => new Date(v.at)).sort((a, b) => b - a)[0];
        row.status = 'arrived';
        row.arrivedAt = toHMfrom(trip.at >= last && lastVisit ? lastVisit : trip.endedAt || lastVisit || now); // reached the last stop, or the time the trip was ended
      } else if (trip.at === 0) {
        row.status = 'boarding';
        row.late = late > LATE_AFTER ? late : 0;
        row.estArrives = toHHMM(Math.max(nowMin, dep) + legs * per);
      } else {
        row.status = 'on_the_way';
        row.late = late > LATE_AFTER ? late : 0;
        row.estArrives = toHHMM(nowMin + (last - trip.at) * per);
      }
    } else if (isToday) {
      if (nowMin > arr + 30) row.status = 'no_update'; // the bus never reported in; don't guess what happened
      else if (nowMin > dep + LATE_AFTER) { row.status = 'delayed'; row.late = Math.round(nowMin - dep); row.estArrives = toHHMM(nowMin + legs * perStop); }
      else if (nowMin >= dep - DUE_WITHIN) row.status = 'on_time';
    } else if (nowMin === 1e9) row.status = 'no_update';
    out.push(row);
  }
  return out.sort((a, b) => a.departs.localeCompare(b.departs) || a.route.code.localeCompare(b.route.code));
}
const toHMfrom = (dt) => new Date(dt).toISOString().slice(11, 16);

module.exports = { board };
