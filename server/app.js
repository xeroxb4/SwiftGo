// SwiftGo server: the /api routes plus the client apps in ../client.
// Locally and on Render it runs as a normal server (server/index.js); on Vercel, api/index.js uses this same app.
const path = require('path');
const express = require('express');
const helmet = require('helmet');
const config = require('./config');
const { connect } = require('./db');
const { HttpError } = require('./lib/util');

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
// strict-origin-when-cross-origin (same as Vercel): map tile servers need to see which site the map is on
app.use(helmet({ contentSecurityPolicy: false, crossOriginEmbedderPolicy: false, referrerPolicy: { policy: 'strict-origin-when-cross-origin' } }));

// Webhooks need the raw body, so they come before the JSON parser
app.use('/api/webhooks', async (req, res, next) => {
  try {
    await connect();
    next();
  } catch {
    res.status(503).end();
  }
}, require('./routes/webhooks'));

app.use(express.json({ limit: '100kb' }));
app.use('/api', (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

app.get('/api/health', async (req, res) => {
  let db = 'connected';
  try {
    await connect();
  } catch {
    db = 'unavailable';
  }
  const problems = config.problems();
  const tickets = require('./lib/ticketsign').keysWork() ? 'ok' : 'keys_not_working';
  res.json({ ok: true, db, tickets, ready: db === 'connected' && problems.length === 0 && tickets === 'ok', payments: config.paymentsMode, ...(config.isProduction ? {} : { problems }) });
});

app.use('/api', async (req, res, next) => {
  try {
    await connect();
    next();
  } catch (err) {
    console.error('[db]', err.message);
    res.status(503).json({ error: 'SwiftGo is having trouble connecting right now. Please try again shortly.' });
  }
});
app.use('/api/auth', require('./routes/auth'));
app.use('/api', require('./routes/account'));
app.use('/api', require('./routes/network'));
app.use('/api/tickets', require('./routes/tickets'));
app.use('/api/passes', require('./routes/passes'));
app.use('/api/reports', require('./routes/reports'));
app.use('/api/charters', require('./routes/charters'));
app.use('/api/push', require('./routes/push'));
app.use('/api/driver', require('./routes/driver'));
app.use('/api/admin', require('./routes/admin'));
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

// Client apps
const clientDir = path.join(__dirname, '..', 'client');
app.use(
  express.static(clientDir, {
    extensions: ['html'],
    maxAge: '1h',
    setHeaders: (res, filePath) => {
      if (/\.(html|webmanifest)$/.test(filePath) || filePath.endsWith('sw.js')) res.setHeader('Cache-Control', 'no-cache');
      if (/[\\/](ops|driver)\.html$/.test(filePath)) res.setHeader('X-Robots-Tag', 'noindex, nofollow'); // staff pages: keep out of search results
    },
  })
);

// A ticket someone was sent: /t/<private id> shows the ticket page
// Easy-to-mistype addresses for the station TV board
app.get(['/app/display', '/tv'], (req, res) => res.redirect(302, '/display'));
app.get('/t/:id', (req, res) => {
  res.set('X-Robots-Tag', 'noindex').set('Cache-Control', 'no-cache');
  res.sendFile(path.join(clientDir, 't.html'));
});

// Errors: friendly message for known problems, generic for the rest
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err instanceof HttpError) return res.status(err.status).json({ error: err.message, code: err.code });
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'The request was not valid.' });
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'That request is too large.' });
  if (err.name === 'CastError') return res.status(400).json({ error: 'Something in the request was not valid.' });
  console.error(err);
  res.status(500).json({ error: 'Something went wrong on our side. Please try again.' });
});

module.exports = app;
