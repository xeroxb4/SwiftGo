// Driver validator: check tickets on board. Works online, and offline with sync later.
const express = require('express');
const { Ticket, Validation, Vehicle, Route } = require('../models');
const { verifyTicket, publicJwk } = require('../lib/ticketsign');
const { asyncRoute, httpError, isId } = require('../lib/util');
const { requireUser } = require('../middleware/auth');
const { publicUser } = require('./auth');

const router = express.Router();
router.use(requireUser('driver', 'admin'));

// Everything the driver device needs to keep working with no network
router.get(
  '/bootstrap',
  asyncRoute(async (req, res) => {
    const [vehicles, routes] = await Promise.all([
      Vehicle.find({ active: true }).select('plate label capacity route').sort({ label: 1, plate: 1 }).lean(),
      Route.find({ active: true }).populate({ path: 'stops', select: 'name' }).select('code name color stops').lean(),
    ]);
    res.json({
      user: publicUser(req.user),
      publicKey: publicJwk(),
      serverTime: Date.now(),
      vehicles: vehicles.map((v) => ({ id: String(v._id), plate: v.plate, label: v.label, capacity: v.capacity, route: v.route ? String(v.route) : null })),
      routes: routes.map((r) => ({ id: String(r._id), code: r.code, name: r.name, color: r.color, stops: (r.stops || []).map((s) => ({ id: String(s._id), name: s.name })) })),
    });
  })
);

// One scan. Same rules as the device uses offline, plus the server's record of used tickets.
async function check({ token, vehicle, scannedAt, offline, clientId }, driver) {
  const when = scannedAt ? new Date(scannedAt) : new Date();
  const at = Number.isNaN(when.getTime()) || when > new Date(Date.now() + 5 * 60 * 1000) ? new Date() : when;
  if (clientId) {
    const seen = await Validation.findOne({ clientId }).lean();
    if (seen) return { result: seen.result, duplicate: true };
  }
  const veh = isId(vehicle) ? await Vehicle.findById(vehicle).lean() : null;
  const payload = verifyTicket(token);
  const log = (result, ticket) =>
    Validation.create({ ticket, vehicle: veh && veh._id, driver: driver._id, scannedAt: at, offline: !!offline, result, clientId: clientId || undefined }).catch((e) => {
      if (e.code !== 11000) throw e;
    });

  if (!payload) {
    await log('invalid');
    return { result: 'invalid' };
  }
  const ticket = await Ticket.findById(payload.i).populate([{ path: 'from', select: 'name' }, { path: 'to', select: 'name' }, { path: 'route', select: 'code name' }]);
  if (!ticket) {
    await log('invalid');
    return { result: 'invalid' };
  }
  const info = { code: ticket.code, from: ticket.from && ticket.from.name, to: ticket.to && ticket.to.name, route: ticket.route && ticket.route.code, fare: ticket.fare };
  if (veh && veh.route && String(veh.route) !== String(ticket.route._id)) {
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
    await Ticket.updateOne({ _id: ticket._id, status: 'issued' }, { status: 'expired' });
    await log('expired', ticket._id);
    return { result: 'expired', ...info };
  }
  // Atomic: only one scan can ever turn an issued ticket into a used one
  const used = await Ticket.findOneAndUpdate(
    { _id: ticket._id, status: { $in: ['issued', 'expired'] } },
    { status: 'used', usedAt: at, vehicle: veh && veh._id, driver: driver._id },
    { returnDocument: 'after' }
  );
  if (!used) {
    await log('already_used', ticket._id);
    return { result: 'already_used', ...info };
  }
  await log('ok', ticket._id);
  return { result: 'ok', ...info };
}

router.post(
  '/validate',
  asyncRoute(async (req, res) => {
    const b = req.body || {};
    if (typeof b.token !== 'string' || b.token.length > 2000) throw httpError(400, 'No ticket to check.');
    res.json(await check({ token: b.token, vehicle: b.vehicle, scannedAt: b.scannedAt, offline: false, clientId: b.clientId }, req.user));
  })
);

// Scans made while offline, sent when the device is back online
router.post(
  '/sync',
  asyncRoute(async (req, res) => {
    const items = Array.isArray(req.body && req.body.items) ? req.body.items.slice(0, 300) : [];
    const results = [];
    for (const it of items) {
      if (!it || typeof it.token !== 'string' || typeof it.clientId !== 'string') continue;
      results.push({ clientId: it.clientId, ...(await check({ ...it, offline: true }, req.user)) });
    }
    res.json({ results });
  })
);

router.get(
  '/today',
  asyncRoute(async (req, res) => {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    const ok = await Validation.countDocuments({ driver: req.user._id, result: 'ok', scannedAt: { $gte: start } });
    res.json({ boarded: ok });
  })
);

module.exports = router;
