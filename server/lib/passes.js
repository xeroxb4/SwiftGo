// Passes: pay once for the same trip on several days (and optionally the trip home).
// Each day becomes a normal ticket with a booked seat on a timetabled departure, valid from
// 15 minutes before the bus reaches the passenger's stop. Days not ridden go back to the wallet.
// Ghana time is UTC all year, so dates and times here are UTC.
const crypto = require('crypto');
const { Departure, SeatCount, Pass, Ticket, Route, Vehicle, Setting } = require('../models');
const wallet = require('./wallet');
const { fareFor } = require('./network');
const { signTicket } = require('./ticketsign');
const { travelOrder } = require('./trips');
const { httpError, isId } = require('./util');

const BEFORE_MIN = 15; // ticket opens this long before the bus reaches your stop
const AFTER_MIN = 120; // and stays valid this long after
const MAX_DAYS = 14; // how far ahead passes can be bought
const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const todayStr = () => new Date().toISOString().slice(0, 10);
const addDays = (d, n) => {
  const x = new Date(d + 'T12:00:00Z');
  x.setUTCDate(x.getUTCDate() + n);
  return x.toISOString().slice(0, 10);
};
const dow = (d) => new Date(d + 'T12:00:00Z').getUTCDay();
const at = (date, time, plusMin = 0) => new Date(new Date(`${date}T${time}:00Z`).getTime() + plusMin * 60000);
const hhmm = (d) => d.toISOString().slice(11, 16);
const label = (date) => {
  const d = new Date(date + 'T12:00:00Z');
  return `${DAY_NAMES[d.getUTCDay()]} ${d.getUTCDate()} ${d.toLocaleString('en-GB', { month: 'short', timeZone: 'UTC' })}`;
};

async function getDiscount() {
  const s = await Setting.findOne({ key: 'passDiscountPercent' }).lean();
  const v = Number(s && s.value);
  return Number.isFinite(v) ? Math.max(0, Math.min(50, Math.round(v))) : 0;
}

async function capacityOf(dep) {
  if (dep.vehicle) {
    const v = await Vehicle.findById(dep.vehicle).select('capacity').lean();
    if (v) return v.capacity;
  }
  return dep.capacity || 18;
}

// ---------- Seats ----------
async function seatsTaken(depId, date) {
  const c = await SeatCount.findOne({ departure: depId, date }).lean();
  return c ? c.n : 0;
}
async function takeSeat(depId, date, cap) {
  try {
    await SeatCount.updateOne({ departure: depId, date }, { $setOnInsert: { n: 0 } }, { upsert: true });
  } catch (err) {
    if (err.code !== 11000) throw err; // created at the same moment by someone else: fine
  }
  return !!(await SeatCount.findOneAndUpdate({ departure: depId, date, n: { $lt: cap } }, { $inc: { n: 1 } }));
}
const releaseSeat = (depId, date) => SeatCount.updateOne({ departure: depId, date, n: { $gt: 0 } }, { $inc: { n: -1 } });

// ---------- Planning ----------
// Work out every trip in a pass: which bus, which day, when it reaches the stop, seats left, price.
async function plan({ route: routeId, from, to, out, back, dates }) {
  if (![routeId, from, to, out].every(isId) || (back && !isId(back))) throw httpError(400, 'Choose a route, your stops and a departure time.');
  if (from === to) throw httpError(400, 'Your start and end stops must be different.');
  const route = await Route.findOne({ _id: routeId, active: true }).lean();
  if (!route) throw httpError(404, 'This route is not running right now.');
  const fare = await fareFor(routeId, from, to);
  if (fare == null) throw httpError(404, 'There is no fare between these stops yet.');
  const list = [...new Set(Array.isArray(dates) ? dates.map(String) : [])].sort();
  if (!list.length) throw httpError(400, 'Choose at least one day.');
  if (list.length > MAX_DAYS) throw httpError(400, `A pass can cover up to ${MAX_DAYS} days.`);
  const first = todayStr();
  const last = addDays(first, MAX_DAYS - 1);
  if (list.some((d) => !/^\d{4}-\d{2}-\d{2}$/.test(d) || d < first || d > last)) throw httpError(400, `Choose days from today up to ${MAX_DAYS} days ahead.`);

  const legs = [];
  const leg = async (depId, a, b, which) => {
    const dep = await Departure.findOne({ _id: depId, route: route._id, active: true }).lean();
    if (!dep) throw httpError(404, 'That departure is not in the timetable.');
    const order = travelOrder(route, dep.direction);
    const ia = order.indexOf(String(a));
    const ib = order.indexOf(String(b));
    if (ia < 0 || ib < 0) throw httpError(400, 'Those stops are not on this route.');
    if (ib < ia) throw httpError(400, which === 'out' ? 'That bus goes the other way. Choose a departure towards your stop.' : 'The trip home must go the other way.');
    legs.push({ dep, which, from: String(a), to: String(b), offset: ia * (route.minutesPerStop || 5), cap: await capacityOf(dep) });
  };
  await leg(out, from, to, 'out');
  if (back) await leg(back, to, from, 'back');

  const discountPercent = list.length >= 2 ? await getDiscount() : 0;
  const perTrip = Math.round((fare * (100 - discountPercent)) / 100);
  const items = [];
  const now = Date.now();
  for (const date of list) {
    for (const l of legs) {
      if (!l.dep.days.includes(dow(date))) throw httpError(400, `The ${l.dep.time} bus does not run on ${label(date)}.`);
      const boardAt = at(date, l.dep.time, l.offset);
      if (boardAt.getTime() < now + 2 * 60000) throw httpError(400, `The ${l.dep.time} bus on ${label(date)} has already left.`);
      const taken = await seatsTaken(l.dep._id, date);
      items.push({
        which: l.which,
        departure: String(l.dep._id),
        time: l.dep.time,
        date,
        label: label(date),
        from: l.from,
        to: l.to,
        boardAt,
        boardTime: hhmm(boardAt),
        validFrom: at(date, l.dep.time, l.offset - BEFORE_MIN),
        expiresAt: at(date, l.dep.time, l.offset + AFTER_MIN),
        seatsLeft: Math.max(0, l.cap - taken),
        cap: l.cap,
      });
    }
  }
  return { route, fare, perTrip, discountPercent, trips: items.length, total: perTrip * items.length, items };
}

// ---------- Buying ----------
const ALPH = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const shortCode = () => {
  const b = crypto.randomBytes(6);
  const s = Array.from(b, (x) => ALPH[x % ALPH.length]).join('');
  return `${s.slice(0, 3)}-${s.slice(3)}`;
};

async function buy(user, input, key) {
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(String(key || ''))) throw httpError(400, 'Something went wrong. Please refresh and try again.');
  const reference = `pass_${user._id}_${key}`;
  const existing = await Pass.findOne({ reference });
  if (existing) return { pass: existing, replay: true };

  const p = await plan(input);
  const full = p.items.find((i) => i.seatsLeft < 1);
  if (full) throw httpError(409, `The ${full.time} bus on ${full.label} is full. Choose another time or day.`);

  // Hold every seat first; if any is gone, give the others back
  const held = [];
  for (const i of p.items) {
    if (await takeSeat(i.departure, i.date, i.cap)) held.push(i);
    else {
      await Promise.all(held.map((h) => releaseSeat(h.departure, h.date)));
      throw httpError(409, `The ${i.time} bus on ${i.label} just filled up. Choose another time or day.`);
    }
  }
  const release = () => Promise.all(held.map((h) => releaseSeat(h.departure, h.date)));

  // One payment for the whole pass
  const dates = [...new Set(p.items.map((i) => i.date))];
  let txn;
  try {
    ({ txn } = await wallet.debit({ user: user._id, amount: p.total, reference, note: `${p.route.code} pass · ${dates.length} day${dates.length > 1 ? 's' : ''}` }));
  } catch (err) {
    await release();
    throw err;
  }

  let pass;
  try {
    pass = await Pass.create({
      user: user._id,
      route: p.route._id,
      from: input.from,
      to: input.to,
      out: input.out,
      back: input.back || undefined,
      dates,
      trips: p.items.length,
      fare: p.fare,
      perTrip: p.perTrip,
      total: p.total,
      discountPercent: p.discountPercent,
      reference,
    });
    for (const i of p.items) {
      const _id = new Ticket()._id;
      const base = { _id, user: user._id, route: p.route._id, from: i.from, to: i.to, fare: p.perTrip, expiresAt: i.expiresAt, validFrom: i.validFrom, pass: pass._id, departure: i.departure, serviceDate: i.date };
      for (let k = 0; k < 4; k++) {
        try {
          const code = shortCode();
          await Ticket.create({ ...base, code, token: signTicket({ ...base, code }) });
          break;
        } catch (err) {
          if (err.code !== 11000 || k === 3) throw err;
        }
      }
    }
  } catch (err) {
    // Never keep the money without the tickets
    await Ticket.deleteMany({ pass: pass && pass._id, status: 'issued' }).catch(() => {});
    if (pass) await Pass.deleteOne({ _id: pass._id }).catch(() => {});
    await release();
    await wallet.refund({ user: user._id, amount: p.total, reference: `rf_auto_${txn._id}`, note: 'Pass could not be created' });
    throw err;
  }
  return { pass, replay: false };
}

// ---------- Refunds ----------
// Days that were never ridden go back to the wallet once their ticket has run out.
async function settleMissed(filter = {}) {
  const missed = await Ticket.find({ ...filter, pass: { $exists: true, $ne: null }, status: { $in: ['issued', 'expired'] }, expiresAt: { $lt: new Date() } }).limit(500).lean();
  let n = 0;
  for (const t of missed) {
    const done = await Ticket.findOneAndUpdate({ _id: t._id, status: { $in: ['issued', 'expired'] } }, { status: 'refunded' });
    if (!done) continue;
    await wallet.refund({ user: t.user, amount: t.fare, reference: `rf_miss_${t._id}`, ticket: t._id, note: `Missed ${t.code}: refunded` });
    n++;
  }
  if (n) await closeFinishedPasses(filter.user);
  return n;
}
async function closeFinishedPasses(user) {
  const open = await Pass.find({ status: 'active', ...(user ? { user } : {}) }).select('_id').lean();
  for (const p of open) {
    if (!(await Ticket.exists({ pass: p._id, status: 'issued' }))) await Pass.updateOne({ _id: p._id, status: 'active' }, { status: 'done' });
  }
}

// Cancel the days that haven't started yet: money back and seats freed
async function cancel(passId, { user, by, note = 'Pass cancelled' } = {}) {
  const pass = await Pass.findOne({ _id: passId, ...(user ? { user } : {}) });
  if (!pass) throw httpError(404, 'Pass not found.');
  const future = await Ticket.find({ pass: pass._id, status: 'issued', validFrom: { $gt: new Date() } }).lean();
  if (!future.length) throw httpError(409, 'There are no upcoming days left to cancel.');
  let refunded = 0;
  for (const t of future) {
    const done = await Ticket.findOneAndUpdate({ _id: t._id, status: 'issued' }, { status: 'refunded' });
    if (!done) continue;
    await releaseSeat(t.departure, t.serviceDate);
    await wallet.refund({ user: t.user, amount: t.fare, reference: `rf_cancel_${t._id}`, ticket: t._id, note: `${note}: ${t.code}`, by });
    refunded += t.fare;
  }
  await closeFinishedPasses(pass.user);
  if (!(await Ticket.exists({ pass: pass._id, status: { $in: ['issued', 'used'] } }))) await Pass.updateOne({ _id: pass._id }, { status: 'cancelled' });
  return { refunded, days: future.length };
}

module.exports = { plan, buy, settleMissed, cancel, takeSeat, releaseSeat, seatsTaken, capacityOf, getDiscount, todayStr, addDays, dow, at, label, BEFORE_MIN, AFTER_MIN, MAX_DAYS };
