// Public: routes, stops and fares (what passengers browse before buying).
const express = require('express');
const { Fare } = require('../models');
const { activeRoutes, fareFor } = require('../lib/network');
const { liveForRoute } = require('../lib/trips');
const { asyncRoute, httpError, isId } = require('../lib/util');

const router = express.Router();

router.get(
  '/routes',
  asyncRoute(async (req, res) => {
    const routes = await activeRoutes();
    const fares = await Fare.find({ route: { $in: routes.map((r) => r._id) } }).select('route a b price').lean();
    res.set('Cache-Control', 'public, max-age=60');
    res.json({
      routes: routes.map((r) => ({
        id: String(r._id),
        code: r.code,
        name: r.name,
        color: r.color,
        schedule: r.schedule,
        stops: (r.stops || []).filter((s) => s && s.active !== false).map((s) => ({ id: String(s._id), name: s.name, area: s.area })),
        fares: fares.filter((f) => String(f.route) === String(r._id)).map((f) => [String(f.a), String(f.b), f.price]),
      })),
    });
  })
);

// Buses running on a route right now, and the stop each one is at
router.get(
  '/routes/:id/live',
  asyncRoute(async (req, res) => {
    if (!isId(req.params.id)) throw httpError(404, 'Route not found.');
    res.json({ buses: await liveForRoute(req.params.id), at: Date.now() });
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

module.exports = router;
