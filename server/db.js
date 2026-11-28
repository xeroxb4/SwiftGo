// One shared MongoDB connection (cached on `global` so Vercel functions reuse it).
const mongoose = require('mongoose');
const config = require('./config');

const cached = global.__swiftgoMongo || (global.__swiftgoMongo = { conn: null, promise: null });

async function connect() {
  if (cached.conn) return cached.conn;
  if (!config.mongoUri) throw new Error('MONGODB_URI is not set');
  if (!cached.promise) {
    cached.promise = mongoose
      .connect(config.mongoUri, { dbName: config.mongoDb, serverSelectionTimeoutMS: 8000, maxPoolSize: 10 })
      .catch((err) => {
        cached.promise = null;
        throw err;
      });
  }
  cached.conn = await cached.promise;
  if (!cached.indexed) {
    cached.indexed = true;
    // Bring the users' indexes up to date once per start (phone became optional when email sign-in arrived)
    try {
      await require('./models').User.syncIndexes();
    } catch (err) {
      console.error('[db] could not update user indexes:', err.message);
    }
  }
  return cached.conn;
}

module.exports = { connect };
