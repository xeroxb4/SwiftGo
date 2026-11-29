// The road a route follows, for drawing it on the map (instead of straight lines between stops).
// Worked out once per route from its stop locations with the public OSRM routing service, then kept
// on the route. It is only fetched again when a stop moves. If the service can't be reached, the map
// simply draws straight lines.
const { Route, Stop } = require('../models');

const OSRM = process.env.OSRM_URL || 'https://router.project-osrm.org';
const RETRY_MS = 60 * 60 * 1000; // after a failed attempt, wait an hour before trying again
const MAX_POINTS = 900;

const keyOf = (stops) => stops.map((s) => `${s.lat.toFixed(5)},${s.lng.toFixed(5)}`).join(';');

// Keep the shape but not thousands of points
function thin(coords) {
  if (coords.length <= MAX_POINTS) return coords;
  const step = coords.length / MAX_POINTS, out = [];
  for (let i = 0; i < MAX_POINTS; i++) out.push(coords[Math.floor(i * step)]);
  out.push(coords[coords.length - 1]);
  return out;
}

async function fetchRoad(stops) {
  const url = `${OSRM}/route/v1/driving/${stops.map((s) => `${s.lng},${s.lat}`).join(';')}?overview=full&geometries=geojson`;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 8000);
  try {
    const r = await fetch(url, { signal: ctl.signal, headers: { 'User-Agent': 'SwiftGo/1.0' } });
    if (!r.ok) return null;
    const j = await r.json();
    const g = j && j.routes && j.routes[0] && j.routes[0].geometry;
    if (!g || !Array.isArray(g.coordinates) || g.coordinates.length < 2) return null;
    return thin(g.coordinates.map(([lng, lat]) => [Math.round(lat * 1e6) / 1e6, Math.round(lng * 1e6) / 1e6]));
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// The path for a route (in the route's stop order), or null if its stops don't all have a map location yet
async function pathFor(routeId) {
  const route = await Route.findById(routeId).select('stops path').lean();
  if (!route) return null;
  const stops = await Stop.find({ _id: { $in: route.stops } }).select('lat lng').lean();
  const ordered = route.stops.map((id) => stops.find((s) => String(s._id) === String(id)));
  if (ordered.length < 2 || ordered.some((s) => !s || !Number.isFinite(s.lat) || !Number.isFinite(s.lng))) return null;
  const key = keyOf(ordered);
  const p = route.path || {};
  if (p.key === key && Array.isArray(p.coords) && p.coords.length > 1) return p.coords;
  if (p.key === key && p.failedAt && Date.now() - new Date(p.failedAt).getTime() < RETRY_MS) return null;
  const coords = await fetchRoad(ordered);
  await Route.updateOne({ _id: routeId }, { $set: { path: coords ? { key, coords, at: new Date() } : { key, coords: [], failedAt: new Date() } } });
  return coords;
}

module.exports = { pathFor };
