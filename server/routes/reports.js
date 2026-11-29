// Reports with video evidence: a passenger about their driver (or something else on the bus),
// or a driver about a passenger. The video is sent in pieces under 2 MB so it fits the hosting limits.
const express = require('express');
const { Report, ReportChunk, Ticket, Trip } = require('../models');
const trips = require('../lib/trips');
const { asyncRoute, httpError, isId } = require('../lib/util');
const { requireUser } = require('../middleware/auth');

const router = express.Router();
router.use(requireUser('passenger', 'driver'));

const CHUNK = 2 * 1024 * 1024; // bytes per piece
const MAX_VIDEO = 25 * 1024 * 1024; // one video
const MAX_SECONDS = 120;
const STORE_LIMIT = 350 * 1024 * 1024; // all videos together (keeps the database inside its free size)
const RECENT_HOURS = 48; // how long after a ride it can still be reported
const TYPES = /^video\/(webm|mp4|quicktime|3gpp)(;.*)?$/;

const recent = () => new Date(Date.now() - RECENT_HOURS * 3600e3);
const out = (r) => ({ id: String(r._id), status: r.status, about: r.about, createdAt: r.createdAt, video: r.video && r.video.size ? { complete: !!r.video.complete, size: r.video.size } : null, chunkSize: CHUNK });

// Start a report. With a video, say its size and type here, then send the pieces.
router.post(
  '/',
  asyncRoute(async (req, res) => {
    const b = req.body || {};
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(String(b.key || ''))) throw httpError(400, 'Something went wrong. Please refresh and try again.');
    const dup = await Report.findOne({ by: req.user._id, key: b.key });
    if (dup) return res.json({ report: out(dup), replay: true });

    const note = String(b.note || '').trim().slice(0, 1000);
    const data = { by: req.user._id, byRole: req.user.role, key: b.key, note };

    if (req.user.role === 'passenger') {
      // about the driver of a ride they took, or something else that happened on that bus
      if (!isId(b.ticket)) throw httpError(400, 'Choose the trip this is about.');
      const t = await Ticket.findOne({ _id: b.ticket, user: req.user._id }).lean();
      if (!t || !t.trip || t.status !== 'used') throw httpError(400, 'You can report a trip once you have boarded the bus.');
      const trip = await Trip.findById(t.trip).lean();
      if (!trip) throw httpError(400, 'Trip not found.');
      if (t.usedAt < recent()) throw httpError(400, `Reports can be made up to ${RECENT_HOURS} hours after the ride.`);
      data.about = b.about === 'other' ? 'other' : 'driver';
      Object.assign(data, { ticket: t._id, trip: trip._id, vehicle: trip.vehicle, route: trip.route, aboutUser: data.about === 'driver' ? trip.driver : undefined });
    } else {
      // a driver: about a passenger on one of their trips (or something else on the bus)
      if (!isId(b.trip)) throw httpError(400, 'Choose the trip this is about.');
      const trip = await Trip.findOne({ _id: b.trip, driver: req.user._id, startedAt: { $gte: recent() } }).lean();
      if (!trip) throw httpError(400, 'Trip not found.');
      Object.assign(data, { trip: trip._id, vehicle: trip.vehicle, route: trip.route, about: 'other' });
      if (b.ticket) {
        if (!isId(b.ticket)) throw httpError(400, 'Passenger not found on this trip.');
        const t = await Ticket.findOne({ _id: b.ticket, trip: trip._id }).lean();
        if (!t) throw httpError(400, 'Passenger not found on this trip.');
        Object.assign(data, { about: 'passenger', ticket: t._id, aboutUser: t.user });
      }
    }

    const v = b.video;
    if (v) {
      const size = Math.floor(Number(v.size));
      if (!TYPES.test(String(v.type || ''))) throw httpError(400, 'This kind of video file is not supported.');
      if (!(size > 0)) throw httpError(400, 'The video is empty.');
      if (size > MAX_VIDEO) throw httpError(413, 'The video is too long. Keep it under 2 minutes.');
      const [used] = await Report.aggregate([{ $group: { _id: null, s: { $sum: { $ifNull: ['$video.size', 0] } } } }]);
      if ((used ? used.s : 0) + size > STORE_LIMIT) throw httpError(507, 'Video storage is full right now. Send your report without video and we will contact you.', 'storage_full');
      data.video = { type: String(v.type).slice(0, 60), size, chunks: Math.ceil(size / CHUNK), seconds: Math.min(MAX_SECONDS, Math.max(0, Math.round(Number(v.seconds) || 0))), complete: false };
    } else if (!note) {
      throw httpError(400, 'Say what happened, or record a video.');
    }

    let r;
    try {
      r = await Report.create(data);
    } catch (err) {
      if (err.code === 11000) r = await Report.findOne({ by: req.user._id, key: b.key });
      else throw err;
    }
    res.status(201).json({ report: out(r) });
  })
);

// One piece of the video (raw bytes)
router.put(
  '/:id/video/:n',
  express.raw({ type: 'application/octet-stream', limit: CHUNK + 1024 }),
  asyncRoute(async (req, res) => {
    if (!isId(req.params.id)) throw httpError(404, 'Report not found.');
    const r = await Report.findOne({ _id: req.params.id, by: req.user._id }).lean();
    if (!r || !r.video || !r.video.size) throw httpError(404, 'Report not found.');
    if (r.video.complete) return res.json({ ok: true, complete: true });
    const n = Number(req.params.n);
    if (!Number.isInteger(n) || n < 0 || n >= r.video.chunks) throw httpError(400, 'Unexpected piece of video.');
    const data = req.body;
    const want = n === r.video.chunks - 1 ? r.video.size - CHUNK * n : CHUNK;
    if (!Buffer.isBuffer(data) || data.length !== want) throw httpError(400, 'Part of the video was lost on the way. Please try again.');
    await ReportChunk.updateOne({ report: r._id, n }, { $set: { data } }, { upsert: true });
    res.json({ ok: true });
  })
);

// All pieces sent: check they are all there
router.post(
  '/:id/video/done',
  asyncRoute(async (req, res) => {
    if (!isId(req.params.id)) throw httpError(404, 'Report not found.');
    const r = await Report.findOne({ _id: req.params.id, by: req.user._id });
    if (!r || !r.video || !r.video.size) throw httpError(404, 'Report not found.');
    if (!r.video.complete) {
      const have = await ReportChunk.find({ report: r._id }).select('n').lean();
      const missing = [];
      for (let n = 0; n < r.video.chunks; n++) if (!have.some((c) => c.n === n)) missing.push(n);
      if (missing.length) return res.status(409).json({ error: 'Some of the video has not arrived yet.', missing });
      r.video.complete = true;
      await r.save();
    }
    res.json({ report: out(r) });
  })
);

module.exports = router;
module.exports.limits = { CHUNK, MAX_VIDEO, MAX_SECONDS, STORE_LIMIT };
