// Wallet ledger. Rules:
//  - every money movement is a Transaction with a unique `reference` (retries can't double-charge/credit)
//  - balances only change with atomic $inc, guarded so they never go below zero or above the wallet limit
//  - a pending credit is "claimed" (pending → success) exactly once before the balance moves
const { User, Transaction } = require('../models');
const config = require('../config');
const { httpError } = require('./util');

const isDup = (err) => err && err.code === 11000;

// Record a credit we expect (e.g. a top-up waiting for mobile money). Returns the existing one on retry.
async function createPendingCredit({ user, amount, reference, provider, method, type = 'topup', note = '' }) {
  try {
    return await Transaction.create({ user, type, amount, reference, provider, method, note, status: 'pending' });
  } catch (err) {
    if (isDup(err)) return Transaction.findOne({ reference });
    throw err;
  }
}

// Move a pending credit into the wallet. Safe to call many times; only the first call credits.
async function completeCredit(reference, { expectAmount } = {}) {
  const txn = await Transaction.findOne({ reference });
  if (!txn) throw httpError(404, 'Payment not found.');
  if (txn.status !== 'pending') return txn;
  if (expectAmount != null && expectAmount !== txn.amount) {
    await Transaction.updateOne({ _id: txn._id, status: 'pending' }, { status: 'failed', note: 'Amount did not match' });
    return Transaction.findById(txn._id);
  }
  const claimed = await Transaction.findOneAndUpdate({ _id: txn._id, status: 'pending' }, { status: 'success' }, { returnDocument: 'after' });
  if (!claimed) return Transaction.findById(txn._id); // someone else completed it first
  const user = await User.findOneAndUpdate(
    { _id: txn.user, balance: { $lte: config.maxWallet - txn.amount } },
    { $inc: { balance: txn.amount } },
    { returnDocument: 'after' }
  );
  if (!user) {
    // Would go over the wallet limit: don't credit, mark failed so it can be refunded by the provider
    await Transaction.updateOne({ _id: txn._id }, { status: 'failed', note: 'Wallet limit reached' });
    return Transaction.findById(txn._id);
  }
  claimed.balanceAfter = user.balance;
  await claimed.save();
  return claimed;
}

async function failCredit(reference, note = '') {
  await Transaction.updateOne({ reference, status: 'pending' }, { status: 'failed', note: String(note).slice(0, 200) });
  return Transaction.findOne({ reference });
}

// Take a fare from the wallet. Returns { txn, replay } — replay=true if this reference was already used.
async function debit({ user, amount, reference, note = '' }) {
  let txn;
  try {
    txn = await Transaction.create({ user, type: 'fare', amount: -amount, reference, provider: 'wallet', note, status: 'pending' });
  } catch (err) {
    if (isDup(err)) return { txn: await Transaction.findOne({ reference }), replay: true };
    throw err;
  }
  const updated = await User.findOneAndUpdate({ _id: user, balance: { $gte: amount } }, { $inc: { balance: -amount } }, { returnDocument: 'after' });
  if (!updated) {
    txn.status = 'failed';
    txn.note = 'Not enough balance';
    await txn.save();
    throw httpError(402, 'Not enough money in your wallet. Please top up first.', 'insufficient_funds');
  }
  txn.status = 'success';
  txn.balanceAfter = updated.balance;
  await txn.save();
  return { txn, replay: false };
}

// Give money back (e.g. a refunded ticket). Idempotent by reference.
async function refund({ user, amount, reference, ticket, note = '', by }) {
  let txn;
  try {
    txn = await Transaction.create({ user, type: 'refund', amount, reference, provider: by ? 'admin' : 'wallet', ticket, note, by, status: 'pending' });
  } catch (err) {
    if (isDup(err)) return Transaction.findOne({ reference });
    throw err;
  }
  return completeCredit(txn.reference);
}

module.exports = { createPendingCredit, completeCredit, failCredit, debit, refund };
