// Prints fresh secrets for .env / Vercel / Render:
//   SESSION_SECRET, TICKET_PRIVATE_KEY and TICKET_PUBLIC_KEY (ECDSA P-256)
// Keep the output private. Never commit it.
const crypto = require('crypto');

const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const oneLine = (pem) => pem.trim().replace(/\n/g, '\\n');

console.log('# Paste these into .env (and the same values into Vercel and Render):\n');
console.log(`SESSION_SECRET=${crypto.randomBytes(36).toString('base64url')}`);
console.log(`TICKET_PRIVATE_KEY=${oneLine(privateKey.export({ type: 'pkcs8', format: 'pem' }))}`);
console.log(`TICKET_PUBLIC_KEY=${oneLine(publicKey.export({ type: 'spki', format: 'pem' }))}`);
