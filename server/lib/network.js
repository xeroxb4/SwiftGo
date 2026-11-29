// Routes, stops and fares helpers.
const { Fare, Route } = require('../models');

// Fares are stored once per pair of stops, with the two ids in a fixed order
const pair = (x, y) => (String(x) < String(y) ? [String(x), String(y)] : [String(y), String(x)]);

async function fareFor(routeId, fromId, toId) {
  const [a, b] = pair(fromId, toId);
  const f = await Fare.findOne({ route: routeId, a, b }).lean();
  return f ? f.price : null;
}

async function activeRoutes() {
  return Route.find({ active: true }).populate({ path: 'stops', select: 'name area active lat lng' }).sort({ code: 1 }).lean();
}

module.exports = { pair, fareFor, activeRoutes };
