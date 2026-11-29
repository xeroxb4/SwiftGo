// Phone notifications (Web Push): "your bus is 2 stops away", "your stop is next".
// The signing keys (VAPID) are made once and kept in the database, so nothing has to be set up by hand.
const webpush = require('web-push');
const { Setting, PushSub } = require('../models');

const SUBJECT = process.env.PUBLIC_URL || 'https://swiftgo-sandy.vercel.app';
const testMode = process.env.NODE_ENV === 'test';
const sent = []; // what would have been sent, in tests

let keys = null;
async function getKeys() {
  if (keys) return keys;
  let s = await Setting.findOne({ key: 'vapid' }).lean();
  if (!s || !s.value || !s.value.publicKey) {
    const k = webpush.generateVAPIDKeys();
    await Setting.updateOne({ key: 'vapid' }, { $setOnInsert: { value: k } }, { upsert: true }); // first one wins
    s = await Setting.findOne({ key: 'vapid' }).lean();
  }
  keys = s.value;
  return keys;
}
const publicKey = async () => (await getKeys()).publicKey;

// Send one message to every phone a user has turned alerts on for. Never throws.
async function notify(userId, msg) {
  try {
    const subs = await PushSub.find({ user: userId }).lean();
    if (!subs.length) return 0;
    const payload = JSON.stringify({ title: msg.title, body: msg.body, url: msg.url || '/app', tag: msg.tag || undefined });
    if (testMode) {
      sent.push({ user: String(userId), ...msg });
      return subs.length;
    }
    const k = await getKeys();
    const opts = { vapidDetails: { subject: SUBJECT, publicKey: k.publicKey, privateKey: k.privateKey }, TTL: 600, urgency: 'high', timeout: 4000 };
    const results = await Promise.allSettled(subs.map((s) => webpush.sendNotification({ endpoint: s.endpoint, keys: s.keys }, payload, opts)));
    const gone = subs.filter((s, i) => results[i].status === 'rejected' && [404, 410].includes(results[i].reason && results[i].reason.statusCode));
    if (gone.length) await PushSub.deleteMany({ _id: { $in: gone.map((s) => s._id) } });
    return results.filter((r) => r.status === 'fulfilled').length;
  } catch (err) {
    console.error('[push]', err.message);
    return 0;
  }
}

module.exports = { publicKey, notify, sent };
