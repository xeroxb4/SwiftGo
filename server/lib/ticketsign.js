// Ticket signatures (ECDSA P-256, SHA-256).
// The server signs each ticket with the private key; driver devices check it with the public key,
// so a ticket can be verified on the bus even with no network. The format matches browser WebCrypto
// ("ieee-p1363" signature encoding).
const crypto = require('crypto');
const config = require('../config');

let privateKey = null;
let publicKey = null;
function keys() {
  if (!privateKey) {
    if (!config.ticketPrivateKey || !config.ticketPublicKey) throw new Error('Ticket keys are not set');
    privateKey = crypto.createPrivateKey(config.ticketPrivateKey);
    publicKey = crypto.createPublicKey(config.ticketPublicKey);
  }
  return { privateKey, publicKey };
}

// Ticket token: "SG1.<payload>.<signature>" (all base64url). Short field names keep the QR code small.
function signTicket(t) {
  const payload = {
    i: String(t._id), // ticket id
    r: String(t.route), // route
    o: String(t.from), // origin stop
    d: String(t.to), // destination stop
    f: t.fare, // fare in pesewas
    e: Math.floor(new Date(t.expiresAt).getTime() / 1000), // expiry (unix seconds)
  };
  if (t.code) payload.c = t.code; // short code, so the driver sees it even offline
  if (t.validFrom) payload.s = Math.floor(new Date(t.validFrom).getTime() / 1000); // booked seat: not valid before this
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.sign('sha256', Buffer.from(`SG1.${body}`), { key: keys().privateKey, dsaEncoding: 'ieee-p1363' });
  return `SG1.${body}.${sig.toString('base64url')}`;
}

function verifyTicket(token) {
  if (typeof token !== 'string' || !token.startsWith('SG1.')) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const ok = crypto.verify(
    'sha256',
    Buffer.from(`SG1.${parts[1]}`),
    { key: keys().publicKey, dsaEncoding: 'ieee-p1363' },
    Buffer.from(parts[2], 'base64url')
  );
  if (!ok) return null;
  try {
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString());
  } catch {
    return null;
  }
}

// Public key as JWK, for driver devices (WebCrypto importKey)
function publicJwk() {
  return keys().publicKey.export({ format: 'jwk' });
}

// Can tickets be signed and checked? (the two keys load and belong together). Used by /api/health.
function keysWork() {
  try {
    const t = signTicket({ _id: 'x', route: 'r', from: 'a', to: 'b', fare: 1, expiresAt: Date.now() + 60000 });
    return !!verifyTicket(t);
  } catch {
    return false;
  }
}

module.exports = { signTicket, verifyTicket, publicJwk, keysWork };
