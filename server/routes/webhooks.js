// Paystack webhook: confirms mobile money top-ups. Needs the raw request body to check the signature.
const express = require('express');
const payments = require('../lib/payments');
const wallet = require('../lib/wallet');
const { Transaction } = require('../models');

const router = express.Router();

router.post('/paystack', express.raw({ type: '*/*', limit: '200kb' }), async (req, res) => {
  if (!payments.verifyWebhook(req.body, req.get('x-paystack-signature'))) return res.status(401).end();
  res.status(200).end(); // answer quickly; Paystack retries on errors
  try {
    const event = JSON.parse(req.body.toString());
    const d = event.data || {};
    if (!d.reference || !(await Transaction.exists({ reference: d.reference, type: 'topup' }))) return;
    if (event.event === 'charge.success' && d.currency === 'GHS') await wallet.completeCredit(d.reference, { expectAmount: d.amount });
    if (event.event === 'charge.failed') await wallet.failCredit(d.reference, d.gateway_response || 'Payment failed');
  } catch (err) {
    console.error('[paystack webhook]', err.message);
  }
});

module.exports = router;
