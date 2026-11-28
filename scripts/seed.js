// Creates the first operator account (from ADMIN_PHONE / ADMIN_PIN).
// With --demo it also adds a clearly marked DEMO route, stops, fares, a bus and a driver for testing.
//   npm run seed        npm run seed:demo
const mongoose = require('mongoose');
const { connect } = require('../server/db');
const { User, Stop, Route, Fare, Vehicle } = require('../server/models');
const { hashPin, validPin } = require('../server/lib/pins');
const { normalizePhone } = require('../server/lib/util');
const { pair } = require('../server/lib/network');

(async () => {
  await connect();
  const phone = normalizePhone(process.env.ADMIN_PHONE);
  const pin = process.env.ADMIN_PIN;
  if (phone && validPin(pin)) {
    const existing = await User.findOne({ phone });
    if (existing) console.log(`Operator ${phone} already exists (${existing.role}).`);
    else {
      await User.create({ phone, name: 'Operator', role: 'admin', pinHash: hashPin(pin) });
      console.log(`Operator account created for ${phone}. Sign in at /ops with your PIN.`);
    }
  } else {
    console.log('Set ADMIN_PHONE and ADMIN_PIN (4-8 digits) in .env to create the operator account.');
  }

  if (process.argv.includes('--demo')) {
    if (await Route.exists({ code: 'DEMO1' })) {
      console.log('Demo route already exists.');
    } else {
      // Demo data for testing only. Replace with your real corridor in the operator dashboard.
      const names = [['Demo Terminal', 'Start'], ['Demo Junction', ''], ['Demo Market', ''], ['Demo Hospital', ''], ['Demo University', 'End']];
      const stops = await Stop.insertMany(names.map(([name, area]) => ({ name, area })));
      const route = await Route.create({ code: 'DEMO1', name: 'Demo Line (test data)', color: '#16C784', stops: stops.map((s) => s._id), schedule: 'Demo schedule: every 20 minutes' });
      const fares = [];
      for (let i = 0; i < stops.length; i++)
        for (let j = i + 1; j < stops.length; j++) {
          const [a, b] = pair(stops[i]._id, stops[j]._id);
          fares.push({ route: route._id, a, b, price: 300 + (j - i - 1) * 150 }); // GH₵ 3.00 + 1.50 per extra stop
        }
      await Fare.insertMany(fares);
      await Vehicle.create({ plate: 'DEMO-0001', label: 'Demo Bus 1', capacity: 18, route: route._id });
      console.log('Demo route DEMO1 with 5 stops, fares and Demo Bus 1 created.');
    }
    const dPhone = normalizePhone(process.env.DEMO_DRIVER_PHONE || '');
    const dPin = process.env.DEMO_DRIVER_PIN;
    if (dPhone && validPin(dPin) && !(await User.exists({ phone: dPhone }))) {
      await User.create({ phone: dPhone, name: 'Demo Driver', role: 'driver', pinHash: hashPin(dPin) });
      console.log(`Demo driver ${dPhone} created.`);
    }
  }
  await mongoose.disconnect();
})().catch(async (err) => {
  console.error(err.message);
  await mongoose.disconnect();
  process.exit(1);
});
