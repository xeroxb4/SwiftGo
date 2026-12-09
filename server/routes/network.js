// Public: routes, stops and fares (what passengers browse before buying).
const express = require('express');
const { Fare, Departure } = require('../models');
const { activeRoutes, fareFor } = require('../lib/network');
const { liveForRoute, liveAll } = require('../lib/trips');
const { pathFor } = require('../lib/roads');
const { asyncRoute, httpError, isId } = require('../lib/util');

const router = express.Router();

router.get(
  '/routes',
  asyncRoute(async (req, res) => {
    const routes = await activeRoutes();
    const fares = await Fare.find({ route: { $in: routes.map((r) => r._id) } }).select('route a b price').lean();
    const deps = await Departure.find({ route: { $in: routes.map((r) => r._id) }, active: true }).select('route direction time days').sort({ time: 1 }).lean();
    res.set('Cache-Control', 'public, max-age=60');
    res.json({
      routes: routes.map((r) => ({
        id: String(r._id),
        code: r.code,
        name: r.name,
        color: r.color,
        schedule: r.schedule,
        minutesPerStop: r.minutesPerStop || 5,
        allStops: (r.stops || []).filter(Boolean).map((s) => String(s._id)), // travel order incl. stops not in use, for timing
        departures: deps.filter((d) => String(d.route) === String(r._id)).map((d) => ({ id: String(d._id), direction: d.direction, time: d.time, days: d.days })),
        stops: (r.stops || []).filter((s) => s && s.active !== false).map((s) => ({ id: String(s._id), name: s.name, area: s.area, ...(Number.isFinite(s.lat) && Number.isFinite(s.lng) ? { lat: s.lat, lng: s.lng } : {}) })),
        fares: fares.filter((f) => String(f.route) === String(r._id)).map((f) => [String(f.a), String(f.b), f.price]),
      })),
    });
  })
);

// Public app settings (before sign-in)
router.get('/config', (req, res) => res.json({ googleClientId: require('../config').googleClientId || null }));

// Buses running on a route right now, and the stop each one is at
router.get(
  '/routes/:id/live',
  asyncRoute(async (req, res) => {
    if (!isId(req.params.id)) throw httpError(404, 'Route not found.');
    res.json({ buses: await liveForRoute(req.params.id), at: Date.now() });
  })
);

// The road a route follows (lat/lng points in the route's stop order), once all its stops are on the map
router.get(
  '/routes/:id/path',
  asyncRoute(async (req, res) => {
    if (!isId(req.params.id)) throw httpError(404, 'Route not found.');
    const path = await pathFor(req.params.id);
    res.set('Cache-Control', path ? 'public, max-age=3600' : 'no-store');
    res.json({ path });
  })
);
// The departure board for a day (default today): timetabled buses with live status
router.get(
  '/board',
  asyncRoute(async (req, res) => {
    const today = new Date().toISOString().slice(0, 10);
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date || '')) ? req.query.date : today;
    const gap = (new Date(date + 'T00:00:00Z') - new Date(today + 'T00:00:00Z')) / 864e5;
    if (!(gap >= -1 && gap <= 14)) throw httpError(400, 'Choose a day from yesterday to two weeks ahead.');
    res.set('Cache-Control', 'no-store');
    res.json({ date, now: new Date().toISOString(), departures: await require('../lib/board').board(date) });
  })
);
// Every bus moving right now (for the map on the passenger home screen)
router.get(
  '/live',
  asyncRoute(async (req, res) => {
    res.json({ buses: await liveAll(), at: Date.now() });
  })
);

router.get(
  '/fare',
  asyncRoute(async (req, res) => {
    const { route, from, to } = req.query;
    if (![route, from, to].every(isId) || from === to) throw httpError(400, 'Choose two different stops.');
    const price = await fareFor(route, from, to);
    if (price == null) throw httpError(404, 'There is no fare between these stops yet.');
    res.json({ price });
  })
);

// A ticket someone sent you: anyone with the private link sees it (and its QR code while it is valid)
router.get(
  '/share/:id',
  asyncRoute(async (req, res) => {
    const id = String(req.params.id || '');
    if (!/^[A-Za-z0-9_-]{16}$/.test(id)) throw httpError(404, 'This ticket link is not valid.');
    const { Ticket } = require('../models');
    const t = await Ticket.findOne({ shareId: id });
    if (!t) throw httpError(404, 'This ticket link is not valid.');
    if (t.status === 'issued' && t.expiresAt < new Date() && !t.pass) { t.status = 'expired'; await t.save(); }
    const out = await require('./tickets').present(t, true);
    res.set('Cache-Control', 'no-store').set('X-Robots-Tag', 'noindex');
    res.json({ ticket: { ...out, ride: out.ride ? { atName: out.ride.atName, stopsToGo: out.ride.stopsToGo, bus: out.ride.bus, done: out.ride.done } : null } });
  })
);

module.exports = router;
