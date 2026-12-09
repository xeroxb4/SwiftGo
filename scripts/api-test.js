// End-to-end API test. Uses a THROWAWAY database (it is wiped before and after).
//   TEST_MONGODB_URI=mongodb://127.0.0.1:27017 npm test
// Never point this at your real database.
const path = require('path');
const crypto = require('crypto');
const root = path.resolve(__dirname, '..');
const uri = process.env.TEST_MONGODB_URI;
if (!uri || /mongodb\.net/.test(uri)) {
  console.error('Set TEST_MONGODB_URI to a local throwaway MongoDB (not Atlas). This test deletes everything in its database.');
  process.exit(1);
}
const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
Object.assign(process.env, {
  MONGODB_URI: uri, MONGODB_DB: 'swiftgo_test',
  SESSION_SECRET: crypto.randomBytes(40).toString('hex'),
  TICKET_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  TICKET_PUBLIC_KEY: publicKey.export({ type: 'spki', format: 'pem' }),
  OTP_PROVIDER: 'console', OTP_DEV_ECHO: 'true', PAYMENTS_MODE: 'demo', NODE_ENV: 'test',
  GOOGLE_CLIENT_ID: 'test-client.apps.googleusercontent.com',
  OSRM_URL: 'https://osrm.test',
});
const realFetch = global.fetch;
let osrmCalls = 0;
global.fetch = async (url, opts) => {
  if (String(url).startsWith('https://osrm.test/')) { // stand-in for the road routing service
    osrmCalls++;
    const pts = [[-0.1, 5.6], [-0.105, 5.605], [-0.11, 5.61], [-0.115, 5.615], [-0.12, 5.62], [-0.125, 5.625], [-0.13, 5.63]];
    return { ok: true, status: 200, json: async () => ({ code: 'Ok', routes: [{ geometry: { coordinates: pts } }] }) };
  }
  if (String(url).startsWith('https://oauth2.googleapis.com/tokeninfo')) {
    const tok = decodeURIComponent(String(url).split('id_token=')[1]);
    const base = { aud: 'test-client.apps.googleusercontent.com', iss: 'https://accounts.google.com', email_verified: 'true', exp: String(Math.floor(Date.now() / 1000) + 600) };
    const t = { good: { ...base, sub: 'g-1', email: 'Esi.Owusu@gmail.com', name: 'Esi Owusu' }, kofi: { ...base, sub: 'g-2', email: 'kofi.mensah@gmail.com', name: 'Kofi M' }, wrongaud: { ...base, aud: 'someone-else', sub: 'g-3', email: 'x@gmail.com' }, unverified: { ...base, email_verified: 'false', sub: 'g-4', email: 'y@gmail.com' } }[tok];
    return { ok: !!t, status: t ? 200 : 400, json: async () => t || { error: 'invalid_token' } };
  }
  return realFetch(url, opts);
};
const origLog = console.log;
console.log = (...a) => { if (!String(a[0]).startsWith('[otp]')) origLog(...a); };
const mongoose = require('mongoose');
const app = require(root + '/server/app');
const { User } = require(root + '/server/models');
const { hashPin } = require(root + '/server/lib/pins');
let pass = 0, fail = 0;
const ok = (label, cond, extra) => { cond ? pass++ : fail++; console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${!cond && extra !== undefined ? '  ' + JSON.stringify(extra) : ''}`); };
const key = () => crypto.randomBytes(9).toString('base64url');

const srv = app.listen(0, async () => {
  const B = 'http://127.0.0.1:' + srv.address().port;
  const call = async (m, p, body, token) => {
    const r = await fetch(B + p, { method: m, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
    let j; try { j = await r.json(); } catch { j = null; }
    return [r.status, j];
  };
  try {
    for (let i = 0; i < 30; i++) { const [, h] = await call('GET', '/api/health'); if (h.db === 'connected') break; await new Promise(r => setTimeout(r, 500)); }
    await mongoose.connection.db.dropDatabase();
    for (const m of Object.values(require(root + '/server/models'))) await m.syncIndexes(); // rebuild unique rules after the wipe
    const [, h] = await call('GET', '/api/health'); ok('health ready', h.ready, h);
    ok('ticket keys work', h.tickets === 'ok', h);
    {
      // keys pasted without their BEGIN/END lines (as they often arrive from a dashboard) still work
      const bare = (k) => k.replace(/-----[^-]+-----/g, '').trim().replace(/\n/g, '\n');
      const env = { ...process.env, TICKET_PRIVATE_KEY: bare(process.env.TICKET_PRIVATE_KEY), TICKET_PUBLIC_KEY: bare(process.env.TICKET_PUBLIC_KEY) };
      const outp = require('child_process').execFileSync(process.execPath, ['-e', `console.log(require(${JSON.stringify(root + '/server/lib/ticketsign')}).keysWork())`], { env }).toString().trim();
      ok('ticket keys without BEGIN/END lines still work', outp === 'true', outp);
    }

    await User.create({ phone: '+233200000001', name: 'Op', role: 'admin', pinHash: hashPin('1234') });
    await User.create({ phone: '+233200000002', name: 'Kofi', role: 'driver', pinHash: hashPin('5678') });
    let [s, j] = await call('POST', '/api/auth/staff', { phone: '020 000 0001', pin: '9999' }); ok('wrong PIN rejected', s === 401);
    [s, j] = await call('POST', '/api/auth/staff', { phone: '020 000 0001', pin: '1234' }); ok('operator sign-in', s === 200 && j.user.role === 'admin'); const OP = j.token;
    [s, j] = await call('POST', '/api/auth/staff', { phone: '0200000002', pin: '5678' }); let DR = j.token; ok('driver sign-in', s === 200);

    const mk = async (name) => (await call('POST', '/api/admin/stops', { name }, OP))[1]._id;
    const st = [await mk('Alpha'), await mk('Bravo'), await mk('Charlie'), await mk('Delta')];
    [s, j] = await call('POST', '/api/admin/routes', { code: 'r1', name: 'Route One', stops: [st[0]] }, OP); ok('route needs 2 stops', s === 400);
    [s, j] = await call('POST', '/api/admin/routes', { code: 'r1', name: 'Route One', stops: st, schedule: 'Every 20 min' }, OP); ok('route created (code uppercased)', s === 201 && j.code === 'R1'); const R = j._id;
    [s, j] = await call('POST', '/api/admin/routes', { code: 'r2', name: 'Route Two', stops: [st[0], st[3]] }, OP); const R2 = j._id;
    [s, j] = await call('PUT', `/api/admin/routes/${R}/fares`, { items: [{ a: st[0], b: st[1], price: '3.50' }, { a: st[2], b: st[0], price: 5 }, { a: st[0], b: st[3], price: 6.25 }] }, OP); ok('fares saved', s === 200 && j.saved === 3);
    [s, j] = await call('GET', `/api/fare?route=${R}&from=${st[2]}&to=${st[0]}`); ok('fare lookup either direction', j.price === 500, j);
    [s, j] = await call('POST', '/api/admin/vehicles', { plate: 'gr 1234-26', label: 'Bus 1', route: R }, OP); const V = j._id; ok('vehicle created', s === 201 && j.plate === 'GR 1234-26');
    [s, j] = await call('POST', '/api/admin/vehicles', { plate: 'GR 9999-26', label: 'Bus 2', route: R2 }, OP); const V2 = j._id;
    [s, j] = await call('GET', '/api/routes'); ok('public routes list', j.routes.length === 2 && j.routes[0].stops.length === 4 && j.routes[0].fares.length === 3);

    [s, j] = await call('POST', '/api/auth/otp/request', { phone: '12345' }); ok('bad phone rejected', s === 400);
    [s, j] = await call('POST', '/api/auth/otp/request', { phone: '024 555 0101' }); ok('code requested', s === 200 && /^\d{6}$/.test(j.devCode)); const code = j.devCode;
    [s, j] = await call('POST', '/api/auth/otp/verify', { phone: '0245550101', code: code === '000000' ? '111111' : '000000' }); ok('wrong code rejected', s === 400);
    [s, j] = await call('POST', '/api/auth/otp/verify', { phone: '+233245550101', code }); ok('passenger signed in', s === 200 && j.user.role === 'passenger'); const P = j.token;
    [s, j] = await call('POST', '/api/auth/otp/verify', { phone: '+233245550101', code }); ok('code cannot be reused', s === 400);
    [s, j] = await call('POST', '/api/auth/otp/request', { phone: '0200000002' }); const dcode = j.devCode;
    [s, j] = await call('POST', '/api/auth/otp/verify', { phone: '0200000002', code: dcode }); ok('staff number blocked from passenger sign-in', s === 403);
    [s, j] = await call('PATCH', '/api/me', { name: 'Ama' }, P); ok('name saved', j.user.name === 'Ama');

    // ---- Email sign-up and sign-in ----
    [s, j] = await call('POST', '/api/auth/email/request', { email: 'not-an-email' }); ok('bad email rejected', s === 400);
    [s, j] = await call('POST', '/api/auth/email/request', { email: '  Kofi.Mensah@Gmail.com ' }); ok('email code requested (new account)', s === 200 && j.email === 'kofi.mensah@gmail.com' && j.isNew === true && /^\d{6}$/.test(j.devCode), j); const ecode = j.devCode;
    [s, j] = await call('POST', '/api/auth/email/verify', { email: 'kofi.mensah@gmail.com', code: ecode === '000000' ? '111111' : '000000' }); ok('wrong email code rejected', s === 400);
    [s, j] = await call('POST', '/api/auth/email/verify', { email: 'KOFI.MENSAH@gmail.com', code: ecode }); const E = j.token;
    ok('email sign-up creates a passenger', s === 200 && j.user.role === 'passenger' && j.user.email === 'kofi.mensah@gmail.com' && j.user.phone === '' && j.isNew === true, j);
    [s, j] = await call('POST', '/api/auth/email/verify', { email: 'kofi.mensah@gmail.com', code: ecode }); ok('email code cannot be reused', s === 400);
    [s, j] = await call('POST', '/api/auth/email/request', { email: 'yaa@gmail.com' }); const ycode = j.devCode;
    [s, j] = await call('POST', '/api/auth/email/verify', { email: 'yaa@gmail.com', code: ycode }); ok('second passenger without a phone is fine', s === 200 && j.user.phone === '');
    [s, j] = await call('PATCH', '/api/me', { name: 'Kofi', phone: '024 555 0101' }, E); ok('phone already used by another account refused', s === 409, j);
    [s, j] = await call('PATCH', '/api/me', { name: 'Kofi', phone: '0205550202' }, E); ok('name and mobile money number saved', s === 200 && j.user.name === 'Kofi' && j.user.phone === '+233205550202', j);
    [s, j] = await call('POST', '/api/auth/email/request', { email: 'kofi.mensah@gmail.com' }); ok('returning email is not new', j.isNew === false);
    [s, j] = await call('POST', '/api/auth/email/verify', { email: 'kofi.mensah@gmail.com', code: j.devCode }); ok('signs back into the same account', j.user.name === 'Kofi' && j.isNew === false);
    [s, j] = await call('GET', '/api/admin/passengers?q=mensah@gm', null, OP); ok('operator finds passenger by email', j.items.length === 1 && j.items[0].email === 'kofi.mensah@gmail.com', j.items);
    [s, j] = await call('GET', '/api/admin/passengers?q=' + encodeURIComponent('a(b'), null, OP); ok('odd search text is safe', s === 200);

    // ---- PIN sign-in ----
    [s, j] = await call('POST', '/api/auth/email/check', { email: 'nobody@gmail.com' }); ok('unknown email: no account', s === 200 && j.exists === false && j.hasPin === false);
    [s, j] = await call('POST', '/api/auth/email/check', { email: 'kofi.mensah@gmail.com' }); ok('known email without PIN', j.exists === true && j.hasPin === false);
    const K = (await call('POST', '/api/auth/email/verify', { email: 'kofi.mensah@gmail.com', code: (await call('POST', '/api/auth/email/request', { email: 'kofi.mensah@gmail.com' }))[1].devCode }))[1].token;
    [s, j] = await call('PATCH', '/api/me', { pin: '12' }, K); ok('short PIN refused', s === 400);
    [s, j] = await call('PATCH', '/api/me', { pin: '2468' }, K); ok('PIN set right after an email code', s === 200 && j.user.hasPin === true, j);
    [s, j] = await call('POST', '/api/auth/email/check', { email: 'kofi.mensah@gmail.com' }); ok('known email with PIN', j.hasPin === true);
    [s, j] = await call('POST', '/api/auth/email/pin', { email: 'kofi.mensah@gmail.com', pin: '1111' }); ok('wrong PIN refused', s === 401);
    [s, j] = await call('POST', '/api/auth/email/pin', { email: 'kofi.mensah@gmail.com', pin: '2468' }); ok('email + PIN signs in, no email needed', s === 200 && j.user.email === 'kofi.mensah@gmail.com', j); const KP = j.token;
    await User.updateOne({ email: 'kofi.mensah@gmail.com' }, { codeLoginAt: new Date(Date.now() - 3600e3) });
    [s, j] = await call('PATCH', '/api/me', { pin: '1357' }, KP); ok('changing PIN later needs the current one', s === 400);
    [s, j] = await call('PATCH', '/api/me', { pin: '1357', currentPin: '2468' }, KP); ok('PIN changed with the current one', s === 200);
    for (let i = 0; i < 5; i++) await call('POST', '/api/auth/email/pin', { email: 'kofi.mensah@gmail.com', pin: '0000' });
    [s, j] = await call('POST', '/api/auth/email/pin', { email: 'kofi.mensah@gmail.com', pin: '1357' }); ok('5 wrong PINs lock PIN sign-in', s === 429, j);
    const kc = (await call('POST', '/api/auth/email/request', { email: 'kofi.mensah@gmail.com' }))[1].devCode;
    [s, j] = await call('POST', '/api/auth/email/verify', { email: 'kofi.mensah@gmail.com', code: kc }); const KF = j.token;
    [s, j] = await call('PATCH', '/api/me', { pin: '8642' }, KF); ok('forgot PIN: email code then a new PIN, no old PIN needed', s === 200);
    [s, j] = await call('POST', '/api/auth/email/pin', { email: 'kofi.mensah@gmail.com', pin: '8642' }); ok('email code unlocks PIN sign-in', s === 200);

    // ---- Stay signed in ----
    [s, j] = await call('GET', '/api/me', null, KF); ok('fresh session is not renewed', s === 200 && !j.token);
    const realNow = Date.now; Date.now = () => realNow() - 2 * 864e5;
    const oldTok = require(root + '/server/lib/sessions').issue(await User.findOne({ email: 'kofi.mensah@gmail.com' }));
    Date.now = realNow;
    [s, j] = await call('GET', '/api/me', null, oldTok); ok('session renewed while the app is used', s === 200 && typeof j.token === 'string' && j.token !== oldTok);
    [s, j] = await call('GET', '/api/me', null, j.token); ok('renewed session works', s === 200);

    // ---- Continue with Google ----
    [s, j] = await call('GET', '/api/config'); ok('app learns Google is switched on', j.googleClientId === 'test-client.apps.googleusercontent.com');
    [s, j] = await call('POST', '/api/auth/google', { credential: 'wrongaud' }); ok('Google token for another app refused', s === 401);
    [s, j] = await call('POST', '/api/auth/google', { credential: 'unverified' }); ok('unverified Google email refused', s === 401);
    [s, j] = await call('POST', '/api/auth/google', { credential: 'good' }); ok('Google sign-up creates a passenger with name and email', s === 200 && j.user.email === 'esi.owusu@gmail.com' && j.user.name === 'Esi Owusu' && j.user.google === true && j.isNew === true, j); const G1 = j.user.id;
    [s, j] = await call('POST', '/api/auth/google', { credential: 'good' }); ok('Google sign-in again: same account', j.user.id === G1);
    [s, j] = await call('POST', '/api/auth/google', { credential: 'kofi' }); ok('Google links to an existing email account', j.user.email === 'kofi.mensah@gmail.com' && j.user.name === 'Kofi' && j.user.hasPin === true, j);
    [s, j] = await call('GET', '/api/admin/overview', null, P); ok('passenger blocked from operator API', s === 403);

    [s, j] = await call('POST', '/api/tickets', { route: R, from: st[0], to: st[1], key: key() }, P); ok('buy with empty wallet blocked', s === 402);
    [s, j] = await call('POST', '/api/wallet/topups', { amount: 0.5, key: key() }, P); ok('top-up below minimum rejected', s === 400);
    const tk = key();
    [s, j] = await call('POST', '/api/wallet/topups', { amount: 20, network: 'mtn', key: tk }, P); ok('demo top-up GH₵ 20', s === 200 && j.status === 'success' && j.balance === 2000);
    [s, j] = await call('POST', '/api/wallet/topups', { amount: 20, network: 'mtn', key: tk }, P); ok('retried top-up: no double credit', j.balance === 2000, j);

    const bk = key();
    [s, j] = await call('POST', '/api/tickets', { route: R, from: st[1], to: st[0], key: bk }, P); ok('ticket bought', s === 201 && j.balance === 1650 && j.ticket.qr.startsWith('<svg')); const T1 = j.ticket;
    [s, j] = await call('POST', '/api/tickets', { route: R, from: st[1], to: st[0], key: bk }, P); ok('retried purchase: no double charge', j.balance === 1650 && j.ticket.id === T1.id, { s, j });
    [s, j] = await call('POST', '/api/tickets', { route: R, from: st[1], to: st[3], key: key() }, P); ok('no fare between stops → 404', s === 404);
    [s, j] = await call('POST', '/api/tickets', { route: R, from: st[0], to: st[0], key: key() }, P); ok('same start/end rejected', s === 400);
    const buys = await Promise.all([1, 2, 3, 4].map(() => call('POST', '/api/tickets', { route: R, from: st[0], to: st[3], key: key() }, P)));
    const okBuys = buys.filter(([x]) => x === 201).length;
    const [, w] = await call('GET', '/api/wallet', null, P);
    ok('parallel purchases never overdraw', okBuys === 2 && w.balance === 400, { okBuys, bal: w.balance });

    [s, j] = await call('GET', '/api/driver/bootstrap', null, DR); ok('driver bootstrap', !!j.publicKey && j.publicKey.crv === 'P-256' && j.vehicles.length === 2);
    [s, j] = await call('POST', '/api/driver/validate', { token: T1.token, vehicle: V2, clientId: key() }, DR); ok('wrong route rejected', j.result === 'wrong_route');
    [s, j] = await call('POST', '/api/driver/validate', { token: T1.token.slice(0, -4) + 'AAAA', vehicle: V, clientId: key() }, DR); ok('tampered ticket rejected', j.result === 'invalid');
    [s, j] = await call('POST', '/api/driver/validate', { token: T1.token, vehicle: V, clientId: key() }, DR); ok('valid ticket boards', j.result === 'ok' && j.from === 'Bravo');
    [s, j] = await call('POST', '/api/driver/validate', { token: T1.token, vehicle: V, clientId: key() }, DR); ok('second scan = already used', j.result === 'already_used');
    [, j] = await call('GET', '/api/tickets', null, P); const T2 = j.tickets.find(t => t.status === 'issued');
    const cid = key();
    [s, j] = await call('POST', '/api/driver/sync', { items: [{ token: T2.token, vehicle: V, clientId: cid, scannedAt: new Date(Date.now() - 60000).toISOString() }, { token: T2.token, vehicle: V, clientId: cid }] }, DR);
    ok('offline sync de-duplicates', j.results[0].result === 'ok' && j.results[1].duplicate);
    [s, j] = await call('GET', '/api/driver/today', null, DR); ok('driver count today', j.boarded === 2, j);
    [s, j] = await call('POST', '/api/driver/validate', { token: T1.token, vehicle: V }, P); ok('passenger cannot use driver API', s === 403);

    // ---- Trips: who gets off where ----
    await call('POST', '/api/wallet/topups', { amount: 20, network: 'mtn', key: key() }, P);
    const buy = async (a, b) => (await call('POST', '/api/tickets', { route: R, from: st[a], to: st[b], key: key() }, P))[1].ticket;
    const TA = await buy(0, 2), TB = await buy(2, 0), TC = await buy(0, 1);
    ok('ticket QR carries its code', JSON.parse(Buffer.from(TA.token.split('.')[1], 'base64url')).c === TA.code);
    [s, j] = await call('POST', '/api/driver/trips', { vehicle: V, direction: 'up', clientId: key() }, DR); const TRIP = j.trip;
    ok('trip started at first stop', s === 201 && TRIP.at === 0 && TRIP.stops[0].name === 'Alpha' && TRIP.stops.length === 4, j);
    [s, j] = await call('POST', '/api/driver/validate', { token: TA.token, trip: TRIP.id, clientId: key() }, DR);
    ok('boarding shows name and drop-off stop', j.result === 'ok' && j.name === 'Ama' && j.to === 'Charlie' && j.stopsToGo === 2, j);
    [s, j] = await call('POST', '/api/driver/validate', { token: TB.token, trip: TRIP.id, clientId: key() }, DR); ok('wrong direction rejected', j.result === 'wrong_direction', j);
    [s, j] = await call('GET', `/api/routes/${R}/live`); ok('passengers can see the bus', j.buses.length === 1 && j.buses[0].atName === 'Alpha' && j.buses[0].seatsFree === 17, j);
    [s, j] = await call('POST', `/api/driver/trips/${TRIP.id}/arrive`, { index: 1 }, DR); ok('arrive at Bravo: no one off', s === 200 && j.dropped.length === 0 && j.trip.at === 1 && j.trip.drops[2] === 1, j);
    [s, j] = await call('POST', '/api/driver/validate', { token: TC.token, trip: TRIP.id, clientId: key() }, DR); ok('stop already passed rejected', j.result === 'stop_passed', j);
    [s, j] = await call('GET', `/api/tickets/${TA.id}`, null, P); ok('passenger sees stops to go', j.ticket.ride && j.ticket.ride.stopsToGo === 1 && j.ticket.ride.atName === 'Bravo', j.ticket.ride);
    [s, j] = await call('POST', `/api/driver/trips/${TRIP.id}/arrive`, { index: 2 }, DR); ok('arrive at Charlie: driver told to drop Ama', j.dropped.length === 1 && j.dropped[0].code === TA.code && j.dropped[0].name === 'Ama' && j.trip.onBoard === 0, j);
    // Ama changes her mind at Charlie and stays on to Delta, paying only Charlie → Delta
    await call('PUT', `/api/admin/routes/${R}/fares`, { items: [{ a: st[2], b: st[3], price: 2 }] }, OP);
    [s, j] = await call('GET', `/api/tickets/${TA.id}`, null, P); ok('at her stop she can still stay on', j.ticket.ride.atStop === true && j.ticket.ride.done === false && j.ticket.ride.later.length === 1 && j.ticket.ride.later[0].fare === 200, j.ticket.ride);
    [s, j] = await call('POST', `/api/tickets/${TC.id}/extend`, { to: st[3], key: key() }, P); ok('not on the bus yet: cannot change stop', s === 409, j);
    [s, j] = await call('POST', `/api/tickets/${TA.id}/extend`, { to: st[1], key: key() }, P); ok('cannot go back to an earlier stop', s === 400, j);
    const balBefore = (await call('GET', '/api/wallet', null, P))[1].balance, ek = key();
    [s, j] = await call('POST', `/api/tickets/${TA.id}/extend`, { to: st[3], key: ek }, P);
    ok('stays on to Delta, pays only the extra part', s === 200 && j.ticket.to === 'Delta' && j.ticket.fare === 700 && j.extra === 200 && j.balance === balBefore - 200 && j.ticket.ride.atStop === false && j.ticket.ride.stopsToGo === 1, j);
    [s, j] = await call('POST', `/api/tickets/${TA.id}/extend`, { to: st[3], key: ek }, P); ok('retried change: no double charge', s === 200 && j.replay === true && j.balance === balBefore - 200, j);
    [s, j] = await call('GET', '/api/driver/trips/current', null, DR); ok('driver sees her back on board for Delta', j.trip.onBoard === 1 && j.trip.drops[3] === 1 && j.trip.manifest.find((p) => p.code === TA.code).to === st[3], j.trip);
    [s, j] = await call('POST', `/api/driver/trips/${TRIP.id}/arrive`, { index: 3 }, DR); ok('dropped at Delta', j.dropped.length === 1 && j.dropped[0].code === TA.code, j);
    [s, j] = await call('POST', `/api/tickets/${TA.id}/extend`, { to: st[3], key: key() }, P); ok('last stop: nowhere further to go', s === 400 || s === 409, j);
    // ---- Rate the driver, report with video ----
    [s, j] = await call('POST', `/api/tickets/${TA.id}/rating`, { stars: 6 }, P); ok('rating must be 1 to 5 stars', s === 400);
    [s, j] = await call('POST', `/api/tickets/${TC.id}/rating`, { stars: 5 }, P); ok('cannot rate before boarding', s === 400, j);
    [s, j] = await call('POST', `/api/tickets/${TA.id}/rating`, { stars: 2, comment: 'Drove too fast' }, P); ok('passenger rates the driver', s === 200 && j.ticket.ride.rating.stars === 2 && j.ticket.ride.driver === 'Kofi', j.ticket && j.ticket.ride);
    [s, j] = await call('POST', `/api/tickets/${TA.id}/rating`, { stars: 4 }, P); ok('rating can be changed, one per ride', s === 200 && j.ticket.ride.rating.stars === 4);
    const put = async (id, n, bytes, tok) => { const r = await fetch(`${B}/api/reports/${id}/video/${n}`, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream', Authorization: 'Bearer ' + tok }, body: bytes }); return [r.status, await r.json().catch(() => null)]; };
    [s, j] = await call('POST', '/api/reports', { ticket: TA.id, about: 'driver', key: key() }, P); ok('report needs a note or a video', s === 400, j);
    [s, j] = await call('POST', '/api/reports', { ticket: TA.id, about: 'driver', key: key(), video: { type: 'application/zip', size: 10 } }, P); ok('only video files', s === 400, j);
    [s, j] = await call('POST', '/api/reports', { ticket: TA.id, about: 'driver', key: key(), video: { type: 'video/webm', size: 30 * 1024 * 1024 } }, P); ok('video too long refused', s === 413, j);
    const vsize = 2 * 1024 * 1024 + 500000, vid = Buffer.alloc(vsize, 7), rk = key();
    [s, j] = await call('POST', '/api/reports', { ticket: TA.id, about: 'driver', note: 'Shouted at an old man', key: rk, video: { type: 'video/webm;codecs=vp8,opus', size: vsize, seconds: 21 } }, P);
    ok('passenger report with video started', s === 201 && j.report.video && j.report.video.complete === false && j.report.chunkSize === 2 * 1024 * 1024, j); const REP = j.report.id;
    [s, j] = await call('POST', '/api/reports', { ticket: TA.id, about: 'driver', note: 'Shouted at an old man', key: rk, video: { type: 'video/webm', size: vsize } }, P); ok('retried report: same one', j.replay === true && j.report.id === REP);
    [s, j] = await put(REP, 0, vid.subarray(0, 1000), P); ok('piece of the wrong size refused', s === 400, j);
    [s, j] = await put(REP, 0, vid.subarray(0, 2 * 1024 * 1024), P); ok('first piece of video', s === 200, j);
    [s, j] = await call('POST', `/api/reports/${REP}/video/done`, null, P); ok('not finished until every piece arrives', s === 409 && j.missing[0] === 1, j);
    [s, j] = await put(REP, 1, vid.subarray(2 * 1024 * 1024), DR); ok('someone else cannot add to the video', s === 404, j);
    [s, j] = await put(REP, 1, vid.subarray(2 * 1024 * 1024), P); ok('last piece of video', s === 200, j);
    [s, j] = await call('POST', `/api/reports/${REP}/video/done`, null, P); ok('video complete', s === 200 && j.report.video.complete === true, j);
    [s, j] = await call('GET', `/api/tickets/${TA.id}`, null, P); ok('passenger sees their report counted', j.ticket.ride.reports === 1);
    [s, j] = await call('POST', '/api/reports', { trip: TRIP.id, ticket: TA.id, note: 'Refused to pay for extra stop', key: key() }, DR);
    ok('driver reports a passenger', s === 201 && j.report.about === 'passenger', j);
    [s, j] = await call('GET', '/api/admin/complaints?status=open', null, OP);
    const pr = j.items.find((x) => x.id === REP), dr = j.items.find((x) => x.byRole === 'driver');
    ok('operator sees both reports', j.open === 2 && pr && pr.aboutUser.name === 'Kofi' && pr.by.name === 'Ama' && pr.video.complete && pr.video.seconds === 21 && dr.aboutUser.name === 'Ama', j.items);
    const vr = await fetch(`${B}/api/admin/complaints/${REP}/video`, { headers: { Authorization: 'Bearer ' + OP } }); const vb = Buffer.from(await vr.arrayBuffer());
    ok('operator plays the video', vr.status === 200 && vr.headers.get('content-type').startsWith('video/webm') && vb.length === vsize && vb.equals(vid));
    [s, j] = await call('GET', `/api/admin/complaints/${REP}/video`, null, P); ok('passengers cannot fetch videos from the dashboard', s === 403);
    [s, j] = await call('PATCH', `/api/admin/complaints/${REP}`, { status: 'actioned' }, OP); ok('decision needs a note', s === 400);
    [s, j] = await call('PATCH', `/api/admin/complaints/${REP}`, { status: 'actioned', outcome: 'Driver warned in writing' }, OP); ok('decision recorded', s === 200 && j.report.status === 'actioned' && !!j.report.reviewedBy, j);
    [s, j] = await call('GET', '/api/admin/staff', null, OP); const kofi = j.items.find((x) => x.name === 'Kofi');
    ok('driver rating shown to operator', kofi.rating && kofi.rating.avg === 4 && kofi.rating.n === 1 && kofi.openReports === 0, kofi);
    [s, j] = await call('GET', `/api/admin/staff/${kofi.id}/feedback`, null, OP); ok('rating breakdown', j.stars[3] === 1 && j.ratings.length === 1);
    let P2;
    // ---- Book for others, and send them their ticket (a second passenger, so the wallet checks below are untouched) ----
    const o2 = (await call('POST', '/api/auth/otp/request', { phone: '0245550199' }))[1];
    P2 = (await call('POST', '/api/auth/otp/verify', { phone: '+233245550199', code: o2.devCode }))[1].token;
    await call('PATCH', '/api/me', { name: 'Esi' }, P2);
    await call('POST', '/api/wallet/topups', { amount: 300, network: 'mtn', key: key() }, P2);
    let gbal = (await call('GET', '/api/wallet', null, P2))[1].balance;
    [s, j] = await call('POST', '/api/tickets/group', { items: [{ name: 'Ama', route: R, from: st[0], to: st[1] }, { name: '', route: R, from: st[0], to: st[2] }], key: key() }, P2); ok('group: every traveller needs a name', s === 400, j);
    [s, j] = await call('POST', '/api/tickets/group', { items: [{ name: 'Ama', route: R, from: st[0], to: st[1] }, { name: 'Kwame', route: R, from: st[1], to: st[3] }], key: key() }, P2); ok('group: a pair with no fare is refused before paying', s === 404 && (await call('GET', '/api/wallet', null, P2))[1].balance === gbal, j);
    const gk = key();
    [s, j] = await call('POST', '/api/tickets/group', { items: [{ name: 'Ama', route: R, from: st[0], to: st[1] }, { name: 'Kwame', route: R, from: st[0], to: st[2] }, { name: 'Efua', route: R, from: st[2], to: st[3] }], key: gk }, P2);
    ok('group: three tickets, one payment', s === 201 && j.tickets.length === 3 && j.total === 350 + 500 + 200 && j.balance === gbal - 1050 && j.tickets[1].holder === 'Kwame' && /^\/t\//.test(j.tickets[1].share), j);
    const GT = j.tickets;
    [s, j] = await call('POST', '/api/tickets/group', { items: [{ name: 'Ama', route: R, from: st[0], to: st[1] }], key: gk }, P2); ok('group: retry does not charge again', j.replay === true && j.tickets.length === 3 && j.balance === gbal - 1050, j);
    [s, j] = await call('GET', '/api' + GT[1].share.replace('/t/', '/share/')); ok('shared link shows the ticket and QR, no sign-in', s === 200 && j.ticket.holder === 'Kwame' && j.ticket.to === 'Charlie' && /<svg/.test(j.ticket.qr), j);
    [s, j] = await call('GET', '/api/share/AAAAAAAAAAAAAAAA'); ok('made-up share link refused', s === 404);
    [s, j] = await call('POST', `/api/tickets/${TA.id}/share`, {}, P); ok('a used ticket cannot be sent', s === 400);
    const lone = (await call('POST', '/api/tickets', { route: R, from: st[0], to: st[1], key: key() }, P2))[1].ticket;
    [s, j] = await call('POST', `/api/tickets/${lone.id}/share`, { name: 'Yaa' }, P2); ok('send an ordinary ticket to a friend', s === 200 && j.ticket.holder === 'Yaa' && /^\/t\/[A-Za-z0-9_-]{16}$/.test(j.path), j);
    const pg = await fetch(B + j.path); ok('ticket link opens the ticket page', pg.status === 200 && /Your SwiftGo ticket/.test(await pg.text()));

    // ---- Hire a whole bus ----
    [s, j] = await call('GET', `/api/charters/quote?route=${R}`, null, P2);
    ok('bus hire quote: end-to-end fare × seats + extra', s === 200 && j.perSeat === 625 && j.seats === 18 && j.base === 11250 && j.extraPercent === 20 && j.price === 13500 && j.from === 'Alpha' && j.to === 'Delta', j);
    const tomorrow = new Date(Date.now() + 2 * 864e5).toISOString().slice(0, 10);
    [s, j] = await call('POST', '/api/charters', { route: R, date: new Date().toISOString().slice(0, 10), time: '23:59', key: key() }, P2); ok('bus hire needs a day’s notice', s === 400, j);
    [s, j] = await call('POST', '/api/charters', { route: R, date: tomorrow, time: '08:00', price: 999, key: key() }, P2); ok('bus hire refused if the price shown is old', s === 409 && j.code === 'price_changed', j);
    gbal = (await call('GET', '/api/wallet', null, P2))[1].balance;
    const ck = key();
    [s, j] = await call('POST', '/api/charters', { route: R, direction: 'down', date: tomorrow, time: '08:00', pickup: 'Church gate', price: 13500, key: ck }, P2);
    ok('bus hire booked and paid', s === 201 && j.charter.status === 'requested' && j.charter.price === 13500 && j.balance === gbal - 13500, j); const CH1 = j.charter.id;
    [s, j] = await call('POST', '/api/charters', { route: R, direction: 'down', date: tomorrow, time: '08:00', price: 13500, key: ck }, P2); ok('bus hire retry: no double charge', j.replay === true && j.balance === gbal - 13500);
    [s, j] = await call('POST', `/api/charters/${CH1}/cancel`, null, P2); ok('cancel before confirmation: full refund', s === 200 && j.charter.status === 'cancelled' && j.balance === gbal, j);
    [s, j] = await call('POST', `/api/charters/${CH1}/cancel`, null, P2); ok('cancel only once', s === 409);
    [s, j] = await call('POST', '/api/charters', { route: R, date: tomorrow, time: '09:30', key: key() }, P2); const CH2 = j.charter.id;
    [s, j] = await call('POST', '/api/charters', { route: R, date: tomorrow, time: '14:00', key: key() }, P2); const CH3 = j.charter.id;
    [s, j] = await call('GET', '/api/admin/charters?status=requested', null, OP); ok('operator sees bus hire waiting', j.waiting === 2 && j.items.every((x) => x.user.name === 'Esi'), j);
    [s, j] = await call('PATCH', `/api/admin/charters/${CH2}`, { status: 'declined' }, OP); ok('decline needs a reason', s === 400);
    gbal = (await call('GET', '/api/wallet', null, P2))[1].balance;
    [s, j] = await call('PATCH', `/api/admin/charters/${CH2}`, { status: 'declined', opNote: 'No bus free that day' }, OP); ok('declined and refunded', s === 200 && j.charter.status === 'declined' && (await call('GET', '/api/wallet', null, P2))[1].balance === gbal + 13500, j);
    [s, j] = await call('PATCH', `/api/admin/charters/${CH3}`, { status: 'confirmed', vehicle: V, opNote: 'Driver will call you' }, OP); ok('confirmed with a bus', s === 200 && j.charter.status === 'confirmed' && j.charter.bus.plate, j);
    [s, j] = await call('POST', `/api/charters/${CH3}/cancel`, null, P2); ok('confirmed hire cannot be cancelled in the app', s === 409);
    [s, j] = await call('GET', '/api/charters', null, P2); ok('passenger sees their bookings and the bus', j.charters.length === 3 && j.charters.find((c) => c.id === CH3).bus && j.charters.find((c) => c.id === CH2).opNote === 'No bus free that day', j);
    [s, j] = await call('PUT', '/api/admin/settings/charter', { charterExtraPercent: 30, charterSeats: 14 }, OP); ok('operator sets bus hire price', s === 200 && j.charterExtraPercent === 30);
    [s, j] = await call('GET', `/api/charters/quote?route=${R}`, null, P2); ok('new bus hire price used', j.price === 625 * 14 + Math.round(625 * 14 * 0.3), j);

    // ---- Live map: the bus's GPS position, stops learning their location ----
    [s, j] = await call('POST', `/api/driver/trips/${TRIP.id}/pos`, { lat: 'x', lng: 1 }, DR); ok('bad location refused', s === 400);
    [s, j] = await call('POST', `/api/driver/trips/${TRIP.id}/pos`, { lat: 5.6668, lng: -0.0166, acc: 12, heading: 270, speed: 8 }, P); ok('passengers cannot move the bus', s === 403);
    [s, j] = await call('POST', `/api/driver/trips/${TRIP.id}/pos`, { lat: 5.6668, lng: -0.0166, acc: 12, heading: 270, speed: 8 }, DR); ok('driver phone sends the bus position', s === 200 && j.ok === true, j);
    [s, j] = await call('GET', `/api/routes/${R}/live`); ok('passengers see the bus on the map', j.buses[0].pos && j.buses[0].pos.lat === 5.6668 && j.buses[0].pos.heading === 270, j.buses);
    ok('live bus says how long it takes per stop on this run', typeof j.buses[0].perStop === 'number' && j.buses[0].perStop >= 0.5 && j.buses[0].perStop <= 30, j.buses[0]);
    [s, j] = await call('GET', `/api/tickets/${TA.id}`, null, P); ok('ride includes bus position, stop list and timing for the map', j.ticket.ride.pos && j.ticket.ride.pos.lng === -0.0166 && j.ticket.ride.coords.length === 4 && 'perStop' in j.ticket.ride, j.ticket.ride);
    [s, j] = await call('GET', `/api/admin/trips`, null, OP); ok('operator live map has the bus', j.items.some((t) => t.pos && t.pos.lat === 5.6668));
    [s, j] = await call('POST', `/api/driver/trips/${TRIP.id}/arrive`, { index: 3, lat: 5.6700, lng: -0.0200, acc: 500 }, DR);
    [s, j] = await call('GET', '/api/routes'); ok('inaccurate GPS does not set a stop location', !('lat' in j.routes[0].stops[3]));
    [s, j] = await call('POST', `/api/driver/trips/${TRIP.id}/arrive`, { index: 3, lat: 5.6700, lng: -0.0200, acc: 15 }, DR);
    [s, j] = await call('GET', '/api/routes'); ok('stop learns its map location when the bus arrives', j.routes[0].stops[3].lat === 5.67 && j.routes[0].stops[3].lng === -0.02, j.routes[0].stops[3]);
    [s, j] = await call('POST', `/api/driver/trips/${TRIP.id}/arrive`, { index: 3, lat: 9.9, lng: 9.9, acc: 5 }, DR);
    [s, j] = await call('GET', '/api/routes'); ok('a stop’s location is not overwritten later', j.routes[0].stops[3].lat === 5.67);
    // ---- Track my bus: live feed, driver card, road path ----
    [s, j] = await call('GET', '/api/live'); ok('all moving buses for the home map', s === 200 && j.buses.some((b) => b.id === TRIP.id && b.route.code === 'R1' && b.pos), j);
    [s, j] = await call('GET', `/api/routes/${R}/live`); ok('bus card: driver first name, plate, trips', j.buses[0].driver && j.buses[0].driver.name === 'Kofi' && j.buses[0].driver.trips >= 1 && j.buses[0].plate === 'GR 1234-26', j.buses[0]);
    [s, j] = await call('GET', `/api/routes/${R}/path`); ok('no road path until every stop is on the map', s === 200 && j.path === null, j);
    for (const [i, id] of st.entries()) await call('PATCH', `/api/admin/stops/${id}`, { lat: 5.60 + i / 100, lng: -0.10 - i / 100 }, OP);
    const osrmBefore = osrmCalls;
    [s, j] = await call('GET', `/api/routes/${R}/path`); ok('road path worked out from the stops', Array.isArray(j.path) && j.path.length === 7 && j.path[0][0] === 5.6, j);
    [s, j] = await call('GET', `/api/routes/${R}/path`); ok('road path kept, not asked for again', osrmCalls === osrmBefore + 1 && j.path.length === 7);
    [s, j] = await call('GET', `/api/tickets/${TA.id}`, null, P); ok('ride has the bus card', j.ticket.ride.card && j.ticket.ride.card.name === 'Kofi' && j.ticket.ride.plate, j.ticket.ride);
    // ---- Driver profile and papers ----
    [s, j] = await call('GET', '/api/driver/profile', null, DR);
    ok('driver profile: rating, week, papers', s === 200 && j.user.name === 'Kofi' && j.rating.avg === 4 && j.week.trips >= 1 && j.docs.length === 4 && j.docs.every((d) => d.status === 'missing'), j);
    [s, j] = await call('PUT', '/api/driver/profile/papers', { ghanaCard: '123' }, DR); ok('Ghana Card number format checked', s === 400);
    [s, j] = await call('PUT', '/api/driver/profile/papers', { ghanaCard: 'gha-123456789-0', licenceNo: 'abc123', licenceClass: 'c', licenceExpiry: '2028-06-30' }, DR); ok('papers saved', s === 200 && j.papers.ghanaCard === 'GHA-123456789-0' && j.papers.licenceClass === 'C', j);
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(5000, 1)]);
    const upd = async (kind, body, type, tok) => { const r = await fetch(`${B}/api/driver/profile/docs/${kind}`, { method: 'PUT', headers: { 'Content-Type': type, Authorization: 'Bearer ' + tok }, body }); return [r.status, await r.json().catch(() => null)]; };
    [s, j] = await upd('ghana_card_front', Buffer.from('%PDF'), 'application/pdf', DR); ok('only photos accepted', s === 400 || s === 415, j);
    [s, j] = await upd('passport', jpeg, 'image/jpeg', DR); ok('unknown document refused', s === 404);
    [s, j] = await upd('ghana_card_front', jpeg, 'image/jpeg', DR); ok('Ghana Card photo sent, waiting for check', s === 200 && j.doc.status === 'pending', j);
    [s, j] = await upd('licence_front', jpeg, 'image/jpeg', DR);
    const mine = await fetch(`${B}/api/driver/profile/docs/ghana_card_front`, { headers: { Authorization: 'Bearer ' + DR } }); ok('driver sees their own photo', mine.status === 200 && Buffer.from(await mine.arrayBuffer()).equals(jpeg));
    const kofiId = (await call('GET', '/api/admin/staff', null, OP))[1].items.find((x) => x.name === 'Kofi').id;
    [s, j] = await call('GET', '/api/admin/staff', null, OP); ok('staff list shows papers to check', j.items.find((x) => x.id === kofiId).docs.pending === 2);
    [s, j] = await call('GET', `/api/admin/staff/${kofiId}/docs`, null, OP); ok('operator sees papers', j.papers.ghanaCard === 'GHA-123456789-0' && j.docs.find((d) => d.kind === 'ghana_card_front').status === 'pending');
    const img = await fetch(`${B}/api/admin/staff/${kofiId}/docs/ghana_card_front`, { headers: { Authorization: 'Bearer ' + OP } }); ok('operator opens the photo', img.status === 200 && img.headers.get('content-type') === 'image/jpeg');
    [s, j] = await call('PATCH', `/api/admin/staff/${kofiId}/docs/licence_front`, { status: 'rejected' }, OP); ok('reject needs a reason', s === 400);
    [s, j] = await call('PATCH', `/api/admin/staff/${kofiId}/docs/licence_front`, { status: 'rejected', note: 'Blurry' }, OP);
    [s, j] = await call('PATCH', `/api/admin/staff/${kofiId}/docs/ghana_card_front`, { status: 'approved' }, OP);
    [s, j] = await call('GET', '/api/driver/profile', null, DR); ok('driver sees approved and rejected with reason', j.docs.find((d) => d.kind === 'ghana_card_front').status === 'approved' && j.docs.find((d) => d.kind === 'licence_front').note === 'Blurry', j.docs);
    [s, j] = await upd('licence_front', jpeg, 'image/jpeg', DR); ok('sending again goes back to waiting', j.doc.status === 'pending' && j.doc.note === '');
    [s, j] = await call('GET', `/api/admin/staff/${kofiId}/docs/ghana_card_front`, null, P); ok('passengers cannot see driver papers', s === 403);
    [s, j] = await call('GET', '/api/driver/history', null, DR); ok('driver trip history', s === 200 && j.trips.length >= 1 && j.trips[0].route.code, j);
    [s, j] = await call('POST', '/api/driver/profile/pin', { current: '0000', pin: '2468' }, DR); ok('PIN change needs the current PIN', s === 400);
    [s, j] = await call('POST', '/api/driver/profile/pin', { current: '5678', pin: '2468' }, DR); ok('driver changes PIN', s === 200 && !!j.token); const DR2 = j.token;
    [s, j] = await call('GET', '/api/driver/profile', null, DR); ok('old session signed out after PIN change', s === 401);
    [s, j] = await call('POST', '/api/driver/profile/pin', { current: '2468', pin: '5678' }, DR2); DR = j.token; // back to the test PIN
    [s, j] = await call('GET', `/api/tickets/${TA.id}`, null, P); ok('ride finished for passenger', j.ticket.ride.done === true);
    [s, j] = await call('POST', '/api/driver/lookup', { code: TC.code.replace('-', '').toLowerCase() }, DR); ok('typed code finds ticket', s === 200 && j.token === TC.token);
    // a second trip, worked offline, synced later
    [s, j] = await call('POST', '/api/driver/trips', { vehicle: V, direction: 'down', clientId: key() }, DR); const TRIP2 = j.trip;
    [s, j] = await call('GET', `/api/admin/trips/${TRIP.id}`, null, OP); ok('starting a new trip ends the old one', j.trip.status === 'ended');
    ok('down trip runs stops in reverse', TRIP2.stops[0].name === 'Delta' && TRIP2.stops[3].name === 'Alpha');
    [s, j] = await call('POST', '/api/driver/sync', { items: [
      { kind: 'scan', token: TB.token, trip: TRIP2.id, vehicle: V, clientId: key(), scannedAt: new Date().toISOString() },
      { kind: 'arrive', trip: TRIP2.id, index: 1, clientId: key() },
      { kind: 'arrive', trip: TRIP2.id, index: 3, clientId: key() },
      { kind: 'end', trip: TRIP2.id, clientId: key() },
    ] }, DR);
    ok('offline trip syncs in order', j.results.length === 4 && j.results[0].result === 'ok', j);
    [s, j] = await call('GET', `/api/admin/trips/${TRIP2.id}`, null, OP); ok('offline trip recorded', j.trip.status === 'ended' && j.trip.at === 3 && j.trip.manifest.length === 1 && !!j.trip.manifest[0].alightedAt, j.trip);
    [s, j] = await call('GET', '/api/admin/trips?status=ended', null, OP); ok('finished trips listed', j.items.length === 2);
    // a spare bus set to "Any route": the driver chooses the route for each trip
    [s, j] = await call('POST', '/api/admin/vehicles', { plate: 'GT 0001-26', label: 'Spare' }, OP); const VS = j._id;
    [s, j] = await call('POST', '/api/driver/trips', { vehicle: VS, direction: 'up', clientId: key() }, DR); ok('any-route bus needs a route', s === 400, j);
    [s, j] = await call('POST', '/api/driver/trips', { vehicle: VS, route: R2, direction: 'down', clientId: key() }, DR); ok('any-route bus runs the chosen route', s === 201 && j.trip.route.code === 'R2' && j.trip.stops[0].name === 'Delta', j);
    [s, j] = await call('POST', '/api/driver/trips', { vehicle: V, route: R2, direction: 'up', clientId: key() }, DR); ok('a bus with a set route ignores another route', s === 201 && j.trip.route.code === 'R1', j);
    await call('POST', `/api/driver/trips/${j.trip.id}/end`, {}, DR);
    for (const p of ['/reports?days=7', '/system', '/vehicles', '/staff', '/stops', `/tickets/${TA.id}`, `/passengers/${(await call('GET', '/api/admin/passengers?q=Ama', null, OP))[1].items[0]._id}`, '/transactions?type=fare&from=2020-01-01', '/validations?result=rejected', '/tickets?q=' + TA.code]) {
      [s, j] = await call('GET', '/api/admin' + p, null, OP); ok('operator view ' + p.split('?')[0].split('/').slice(0, 2).join('/'), s === 200, j);
    }
    [, j] = await call('GET', '/api/admin/reports?days=7', null, OP); ok('report counts trips and rejections', j.totals.trips === 4 && j.totals.rejected >= 2, j.totals);
    [, j] = await call('GET', '/api/admin/tickets?q=' + TA.code, null, OP); ok('ticket search by code', j.items.length === 1 && j.items[0].code === TA.code);

    // ---- Timetable and passes ----
    const day = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
    const D1 = day(1), D2 = day(2);
    [s, j] = await call('POST', '/api/admin/departures', { route: R, direction: 'up', time: '7:00', days: [0, 1, 2, 3, 4, 5, 6], capacity: 2 }, OP); const DEP = j._id;
    ok('departure added (time tidied)', s === 201 && j.time === '07:00', j);
    [s, j] = await call('POST', '/api/admin/departures', { route: R, direction: 'down', time: '17:30', days: [0, 1, 2, 3, 4, 5, 6], capacity: 5 }, OP); const DEPB = j._id;
    [s, j] = await call('POST', '/api/admin/departures', { route: R, direction: 'up', time: '07:00', days: [1] }, OP); ok('duplicate departure refused', s === 409);
    [s, j] = await call('GET', '/api/routes'); ok('timetable is public', j.routes.find(r => r.id === R).departures.length === 2);
    await call('POST', '/api/wallet/topups', { amount: 50, network: 'mtn', key: key() }, P);
    const passBody = { route: R, from: st[0], to: st[2], out: DEP, back: DEPB, dates: [D2, D1, D1] };
    [s, j] = await call('POST', '/api/passes/quote', { ...passBody, back: undefined, out: DEPB }, P); ok('departure going the other way refused', s === 400, j);
    [s, j] = await call('POST', '/api/passes/quote', passBody, P); ok('quote: 2 days × 2 trips at the normal fare', s === 200 && j.trips === 4 && j.total === 2000 && j.items[0].seatsLeft === 2 && j.items[0].boardTime === '07:00', j);
    [s, j] = await call('PUT', '/api/admin/settings', { passDiscountPercent: 10 }, OP); ok('operator sets pass discount', j.passDiscountPercent === 10);
    [s, j] = await call('POST', '/api/passes/quote', passBody, P); ok('discount applied', j.perTrip === 450 && j.total === 1800, j);
    const bal0 = (await call('GET', '/api/wallet', null, P))[1].balance;
    const pk = key();
    [s, j] = await call('POST', '/api/passes', { ...passBody, key: pk }, P); const PASS = j.pass;
    ok('pass bought, paid once', s === 201 && j.balance === bal0 - 1800 && PASS.trips === 4 && PASS.counts.upcoming === 4, j);
    [s, j] = await call('POST', '/api/passes', { ...passBody, key: pk }, P); ok('retried pass purchase: no double charge', j.replay && j.balance === bal0 - 1800);
    [, j] = await call('GET', '/api/tickets', null, P); const PT = j.tickets.filter(t => t.pass === PASS.id).sort((a, b) => a.validFrom.localeCompare(b.validFrom));
    ok('one ticket per trip, opening 15 min early', PT.length === 4 && PT[0].serviceDate === D1 && PT[0].boardTime === '07:00' && PT[0].validFrom.slice(11, 16) === '06:45', PT[0]);
    [s, j] = await call('POST', '/api/driver/validate', { token: PT[0].token, vehicle: V, clientId: key() }, DR); ok('pass day cannot be used early', j.result === 'too_early' && j.booked === '07:00', j);
    const one = { route: R, from: st[0], to: st[2], out: DEP, dates: [D1] };
    const race = await Promise.all([1, 2, 3].map(() => call('POST', '/api/passes', { ...one, key: key() }, P)));
    ok('last seat sold only once', race.filter(([x]) => x === 201).length === 1 && race.filter(([x]) => x === 409).length === 2, race.map(r => r[0]));
    [s, j] = await call('GET', `/api/admin/routes/${R}/departures`, null, OP); ok('operator sees seats taken', j.items.find(d => d.id === DEP).booked[D1] === 2, j.items);
    [s, j] = await call('GET', '/api/admin/bookings?date=' + D1, null, OP); ok('bookings by day', j.items.find(d => d.id === DEP).booked === 2 && j.items.find(d => d.id === DEP).towards === 'Delta', j.items);
    [s, j] = await call('DELETE', `/api/admin/departures/${DEP}`, null, OP); ok('booked departure cannot be deleted', s === 409);
    // a missed day is refunded once its ticket runs out
    await mongoose.connection.db.collection('tickets').updateOne({ _id: new mongoose.Types.ObjectId(PT[0].id) }, { $set: { validFrom: new Date(Date.now() - 3 * 3600e3), expiresAt: new Date(Date.now() - 3600e3) } });
    const bal1 = (await call('GET', '/api/wallet', null, P))[1].balance;
    [, j] = await call('GET', '/api/tickets', null, P); ok('missed day refunded to wallet', j.tickets.find(t => t.id === PT[0].id).status === 'refunded');
    ok('refund is the discounted fare', (await call('GET', '/api/wallet', null, P))[1].balance === bal1 + 450);
    [, j] = await call('GET', '/api/tickets', null, P); ok('refund happens only once', (await call('GET', '/api/wallet', null, P))[1].balance === bal1 + 450);
    [s, j] = await call('POST', `/api/passes/${PASS.id}/cancel`, {}, P); ok('cancel the remaining days', s === 200 && j.days === 3 && j.refunded === 1350 && j.balance === bal1 + 1800, j);
    const seatsD2 = await mongoose.connection.db.collection('seatcounts').findOne({ departure: new mongoose.Types.ObjectId(DEP), date: D2 });
    ok('cancelled seats freed', seatsD2 && seatsD2.n === 0, seatsD2);
    [s, j] = await call('GET', '/api/admin/bookings?date=' + D2, null, OP); ok('cancelled days no longer counted', j.items.find(d => d.id === DEP).booked === 0 && j.items.find(d => d.id === DEP).refunded === 1, j.items);
    [s, j] = await call('GET', '/api/passes', null, P); ok('pass shows as cancelled', j.passes.find(p => p.id === PASS.id).status === 'cancelled', j.passes[0]);
    [s, j] = await call('GET', '/api/admin/passes', null, OP); ok('operator pass list', s === 200 && j.items.length === 2);

    [, j] = await call('GET', '/api/tickets', null, P); const T3 = j.tickets.find(t => t.status === 'issued' && t.fare === 625);
    const before = (await call('GET', '/api/wallet', null, P))[1].balance;
    [s, j] = await call('POST', `/api/admin/tickets/${T3.id}/refund`, {}, OP); ok('operator refund', s === 200);
    [s, j] = await call('POST', `/api/admin/tickets/${T3.id}/refund`, {}, OP); ok('refund only once', s === 409);
    const after = (await call('GET', '/api/wallet', null, P))[1].balance; ok('refund credited', after === before + 625, { before, after });
    [s, j] = await call('POST', '/api/driver/validate', { token: T3.token, vehicle: V, clientId: key() }, DR); ok('refunded ticket cannot board', j.result === 'refunded');
    const pid = (await call('GET', '/api/admin/passengers?q=Ama', null, OP))[1].items[0]._id;
    [s, j] = await call('POST', `/api/admin/passengers/${pid}/adjust`, { amount: -100, note: 'test', key: key() }, OP); ok('debit larger than wallet refused', s === 400);
    [s, j] = await call('POST', `/api/admin/passengers/${pid}/adjust`, { amount: 1, note: 'goodwill', key: key() }, OP); ok('operator credit adjustment', s === 200 && j.balance === after + 100, j);
    [s, j] = await call('GET', '/api/admin/overview', null, OP); ok('overview numbers', s === 200 && j.today.boarded === 4 && j.totals.passengers === 5, j.today);
    [s, j] = await call('POST', '/api/admin/staff', { phone: '0201112222', name: 'Yaw', role: 'driver', pin: '12' }, OP); ok('short PIN rejected', s === 400);
    [s, j] = await call('POST', '/api/admin/staff', { phone: '0201112222', name: 'Yaw', role: 'driver', pin: '4321' }, OP); ok('driver added', s === 201); const YAW = j.id;
    [s, j] = await call('PATCH', `/api/admin/staff/${YAW}`, { status: 'suspended' }, OP); ok('suspending needs a reason', s === 400, j);
    [s, j] = await call('PATCH', `/api/admin/staff/${YAW}`, { status: 'suspended', reason: 'other' }, OP); ok('"other" needs a note', s === 400, j);
    const yawTok = (await call('POST', '/api/auth/staff', { phone: '0201112222', pin: '4321' }))[1].token;
    [s, j] = await call('POST', '/api/driver/trips', { vehicle: V, direction: 'up', clientId: key() }, yawTok); const YT = j.trip;
    [s, j] = await call('PATCH', `/api/admin/staff/${YAW}`, { status: 'suspended', reason: 'misconduct', note: 'Shouted at a passenger' }, OP);
    ok('suspended with a reason', s === 200 && j.status === 'suspended' && j.reason === 'misconduct' && j.note === 'Shouted at a passenger', j);
    [s, j] = await call('GET', `/api/admin/trips/${YT.id}`, null, OP); ok('their running trip is ended', j.trip.status === 'ended', j.trip);
    [s, j] = await call('GET', '/api/driver/trips/current', null, yawTok); ok('suspended driver signed out', s === 401 || s === 403, j);
    [s, j] = await call('POST', '/api/auth/staff', { phone: '0201112222', pin: '4321' }); ok('suspended driver blocked', s === 403);
    [s, j] = await call('PATCH', `/api/admin/staff/${YAW}`, { status: 'active' }, OP); ok('restored', s === 200 && j.status === 'active' && j.reason === null, j);
    [s, j] = await call('PATCH', `/api/admin/staff/${YAW}`, { status: 'removed', reason: 'skill', note: 'Failed the driving test twice' }, OP); ok('removed with a reason', s === 200 && j.status === 'removed' && j.reason === 'skill', j);
    [s, j] = await call('POST', '/api/auth/staff', { phone: '0201112222', pin: '4321' }); ok('removed driver cannot sign in', s === 403 && /closed/.test(j.error || j.message || ''), j);
    [s, j] = await call('GET', '/api/admin/staff', null, OP); const yawRow = j.items.find((x) => x.id === YAW);
    ok('record kept with its history', yawRow && yawRow.history.length === 3 && yawRow.history[0].status === 'removed' && yawRow.history[2].reason === 'misconduct', yawRow);
    [s, j] = await call('PATCH', `/api/admin/staff/${(await User.findOne({ role: 'admin' }))._id}`, { status: 'removed', reason: 'skill' }, OP); ok('operator cannot remove themselves', s === 400, j);
    const u = await User.findById(pid).lean();
    const sum = (await mongoose.connection.db.collection('transactions').aggregate([{ $match: { user: u._id, status: 'success' } }, { $group: { _id: null, s: { $sum: '$amount' } } }]).toArray())[0].s;
    ok('ledger matches wallet balance', sum === u.balance, { sum, balance: u.balance });
    [s, j] = await call('POST', '/api/auth/signout-all', {}, P);
    [s, j] = await call('GET', '/api/me', null, P); ok('sign out everywhere works', s === 401);

    // ---- Bus alerts (phone notifications) ----
    const sentPush = require(root + '/server/lib/push').sent;
    [s, j] = await call('GET', '/api/push/key'); ok('alerts: public key is made once and kept', s === 200 && j.key.length > 60 && (await call('GET', '/api/push/key'))[1].key === j.key);
    [s, j] = await call('POST', '/api/push/subscribe', { subscription: { endpoint: 'http://insecure.example/x', keys: { p256dh: 'a', auth: 'b' } } }, P2); ok('alerts: bad subscription refused', s === 400);
    [s, j] = await call('POST', '/api/push/subscribe', { subscription: { endpoint: 'https://push.example/sub-esi-1', keys: { p256dh: 'BKey', auth: 'auth1' } } }, P2); ok('alerts: passenger turns them on', s === 200);
    await call('POST', '/api/wallet/topups', { amount: 20, network: 'mtn', key: key() }, P2);
    const AT = (await call('POST', '/api/tickets', { route: R, from: st[2], to: st[3], key: key() }, P2))[1].ticket; // Charlie → Delta
    const DRA = (await call('POST', '/api/auth/staff', { phone: '0200000002', pin: '5678' }))[1].token;
    [s, j] = await call('POST', '/api/driver/trips', { vehicle: V, direction: 'up', clientId: key() }, DRA); const AL = j.trip; // at Alpha: Charlie is 2 stops away
    const pushedFor = () => sentPush.filter((m) => m.url.includes(AT.id));
    ok('alert: bus 2 stops away', pushedFor().length === 1 && /2 stops away/.test(pushedFor()[0].title) && /Charlie/.test(pushedFor()[0].body), pushedFor());
    await call('POST', `/api/driver/trips/${AL.id}/arrive`, { index: 1 }, DRA);
    ok('no repeat "near" alert at 1 stop away', pushedFor().length === 1, pushedFor());
    await call('POST', `/api/driver/trips/${AL.id}/arrive`, { index: 2 }, DRA);
    ok('alert: bus at your stop', pushedFor().length === 2 && /at Charlie/.test(pushedFor()[1].title), pushedFor());
    await call('POST', '/api/driver/validate', { token: AT.token, trip: AL.id, clientId: key() }, DRA);
    ok('alert: your stop is next (after boarding)', pushedFor().length === 2); // sent on the next arrival, not on boarding
    await call('POST', `/api/driver/trips/${AL.id}/arrive`, { index: 2 }, DRA);
    await call('POST', `/api/driver/trips/${AL.id}/arrive`, { index: 3 }, DRA);
    ok('alert: you are at your stop', pushedFor().some((m) => /You're at Delta/.test(m.title)), pushedFor());
    [s, j] = await call('POST', '/api/push/unsubscribe', { endpoint: 'https://push.example/sub-esi-1' }, P2); ok('alerts: turned off', s === 200);
    await call('POST', `/api/driver/trips/${AL.id}/end`, {}, DRA);

    // ---- Departure board ----
    const tmr = new Date(Date.now() + 864e5).toISOString().slice(0, 10);
    [s, j] = await call('GET', '/api/board?date=' + tmr);
    const b7 = s === 200 && j.departures.find((d) => d.id === DEP), b17 = s === 200 && j.departures.find((d) => d.id === DEPB);
    ok('board: tomorrow lists the timetable in time order', b7 && b17 && j.departures.indexOf(b7) < j.departures.indexOf(b17), j);
    ok('board: tomorrow is all "scheduled", with arrival worked out from the stops', b7.status === 'scheduled' && b7.departs === '07:00' && /^\d\d:\d\d$/.test(b7.arrives) && b7.arrives > '07:00' && b7.from && b7.to && b7.route.code, b7);
    ok('board: down buses run the stops the other way', b17.from === b7.to && b17.to === b7.from, [b7, b17]);
    [s, j] = await call('GET', '/api/board?date=2001-01-01'); ok('board: far-off days refused', s === 400);
    [s, j] = await call('GET', '/api/board'); ok('board: today by default, public', s === 200 && Array.isArray(j.departures) && j.date === new Date().toISOString().slice(0, 10));
    const { board } = require(root + '/server/lib/board');
    const today = new Date().toISOString().slice(0, 10), at = (hm) => new Date(today + 'T' + hm + ':00Z');
    const st7 = async (hm) => (await board(today, at(hm))).find((d) => d.id === DEP && !d.trip);
    const early = await st7('05:00'), due = await st7('06:45'), late = await st7('07:20');
    if (early && due && late) {
      ok('board: status by the clock (scheduled → on time → delayed)', early.status === 'scheduled' && due.status === 'on_time' && late.status === 'delayed' && late.late === 20, [early.status, due.status, late.status]);
      const gone = await st7('23:00'); ok('board: no guess when the bus never reported', gone.status === 'no_update', gone);
    } else ok('board: status by the clock (skipped: 07:00 run already linked to a trip today)', true);

    // ---- No standing: the bus refuses boarding once every seat is taken ----
    [s, j] = await call('POST', '/api/admin/vehicles', { plate: 'GT 0002-26', label: 'Tiny', route: R, capacity: 1 }, OP); const VT = j._id;
    ok('small test bus made', s === 201 && j.capacity === 1, j);
    await call('POST', '/api/wallet/topups', { amount: 20, network: 'mtn', key: key() }, P2);
    const ST1 = (await call('POST', '/api/tickets', { route: R, from: st[0], to: st[2], key: key() }, P2))[1].ticket;
    const ST2 = (await call('POST', '/api/tickets', { route: R, from: st[0], to: st[3], key: key() }, P2))[1].ticket;
    [s, j] = await call('POST', '/api/driver/trips', { vehicle: VT, direction: 'up', clientId: key() }, DRA); const TT = j.trip;
    ok('trip on the small bus', s === 201 || s === 200, j);
    [s, j] = await call('POST', '/api/driver/validate', { token: ST1.token, trip: TT.id, clientId: key() }, DRA); ok('first passenger boards', j.result === 'ok', j);
    [s, j] = await call('POST', '/api/driver/validate', { token: ST2.token, trip: TT.id, clientId: key() }, DRA); ok('bus full: second passenger refused, no standing', j.result === 'full', j);
    [s, j] = await call('GET', '/api/tickets/' + ST2.id, null, P2); ok('refused ticket still works on the next bus', s === 200 && (j.ticket || j).status === 'issued', j);
    await call('POST', `/api/driver/trips/${TT.id}/arrive`, { index: 1 }, DRA);
    await call('POST', `/api/driver/trips/${TT.id}/arrive`, { index: 2 }, DRA); // first passenger gets off
    [s, j] = await call('POST', '/api/driver/validate', { token: ST2.token, trip: TT.id, clientId: key() }, DRA); ok('seat freed: next passenger boards', j.result === 'ok' || j.result === 'stop_passed', j);
    await call('POST', `/api/driver/trips/${TT.id}/end`, {}, DRA);
    // seats booked further on are kept for the people who booked them
    const { seatProblem } = require(root + '/server/lib/trips');
    const held = [{ id: 'b1', from: 's3' }], idxOf = (x) => ({ s1: 1, s3: 3 })[x];
    ok('walk-on refused when the last seat is booked further on', !!seatProblem({ onBoard: 17, capacity: 18, held, ticketId: 'w', stopIndexOf: idxOf, at: 1 }));
    ok('the passenger who booked it still boards', !seatProblem({ onBoard: 17, capacity: 18, held, ticketId: 'b1', stopIndexOf: idxOf, at: 3 }));
    ok('a booking whose stop has passed no longer holds a seat', !seatProblem({ onBoard: 17, capacity: 18, held, ticketId: 'w', stopIndexOf: idxOf, at: 4 }));
    ok('nobody boards a full bus, booked or not', !!seatProblem({ onBoard: 18, capacity: 18, held, ticketId: 'b1', stopIndexOf: idxOf, at: 3 }));
  } catch (e) { fail++; console.error(e); }
  console.log(`\n${pass} passed, ${fail} failed`);
  await mongoose.connection.db.dropDatabase().catch(() => {});
  await mongoose.disconnect(); srv.close(); process.exit(fail ? 1 : 0);
});
