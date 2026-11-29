// "Continue with Google": the app gets a signed ID token from Google's sign-in button; we ask Google to
// confirm it (tokeninfo endpoint), then check it was issued for SwiftGo and that the email is verified.
const config = require('../config');

const ISSUERS = ['accounts.google.com', 'https://accounts.google.com'];

// Returns { sub, email, name } or null
async function verify(credential) {
  if (!config.googleClientId || typeof credential !== 'string' || credential.length > 4096) return null;
  try {
    const r = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) return null;
    const t = await r.json();
    if (t.aud !== config.googleClientId) return null; // issued for another app
    if (!ISSUERS.includes(t.iss)) return null;
    if (String(t.email_verified) !== 'true' || !t.email) return null;
    if (Number(t.exp) * 1000 < Date.now()) return null;
    return { sub: String(t.sub), email: String(t.email).toLowerCase(), name: String(t.name || '').trim().slice(0, 80) };
  } catch {
    return null;
  }
}

module.exports = { verify };
