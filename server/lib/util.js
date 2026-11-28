const { isValidObjectId } = require('mongoose');

// Errors with an HTTP status and a message that is safe to show the user
class HttpError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
const httpError = (status, message, code) => new HttpError(status, message, code);

const asyncRoute = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function pick(body, keys) {
  const out = {};
  for (const k of keys) if (body && Object.prototype.hasOwnProperty.call(body, k)) out[k] = body[k];
  return out;
}

// Ghana phone numbers → +233XXXXXXXXX. Returns null if it isn't a valid number.
function normalizePhone(input) {
  const digits = String(input || '').replace(/[^\d+]/g, '');
  let n = digits;
  if (n.startsWith('+233')) n = n.slice(4);
  else if (n.startsWith('233')) n = n.slice(3);
  else if (n.startsWith('0')) n = n.slice(1);
  if (!/^[235]\d{8}$/.test(n)) return null;
  return '+233' + n;
}

// Money is stored as whole pesewas (integers) so totals never drift. GH₵ 1.00 = 100.
const cedis = (pesewas) => `GH₵ ${(pesewas / 100).toFixed(2)}`;
function toPesewas(amount) {
  const n = Number(amount);
  if (!Number.isFinite(n)) return null;
  return Math.round(n * 100);
}

const isId = (v) => typeof v === 'string' && isValidObjectId(v);

module.exports = { HttpError, httpError, asyncRoute, pick, normalizePhone, cedis, toPesewas, isId };
