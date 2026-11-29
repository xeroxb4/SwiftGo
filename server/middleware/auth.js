// Reads "Authorization: Bearer <token>", loads the user and checks their role.
const { User } = require('../models');
const sessions = require('../lib/sessions');
const { httpError } = require('../lib/util');

function requireUser(...roles) {
  return async (req, res, next) => {
    try {
      const h = req.get('authorization') || '';
      const p = sessions.read(h.startsWith('Bearer ') ? h.slice(7) : '');
      if (!p) throw httpError(401, 'Please sign in again.', 'signed_out');
      const user = await User.findById(p.sub);
      if (!user || (user.tokenVersion || 0) !== p.v) throw httpError(401, 'Please sign in again.', 'signed_out');
      if (user.status !== 'active') throw httpError(403, user.status === 'removed' ? 'This account has been closed.' : 'This account is suspended. Please contact SwiftGo support.');
      if (roles.length && !roles.includes(user.role)) throw httpError(403, 'You do not have access to this.');
      req.user = user;
      req.session = p;
      next();
    } catch (err) {
      next(err);
    }
  };
}

module.exports = { requireUser };
