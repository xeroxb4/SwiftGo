// Starts the SwiftGo server (local development and Render).
const app = require('./app');
const config = require('./config');
const { connect } = require('./db');

const port = process.env.PORT || 4500;
app.listen(port, async () => {
  console.log(`SwiftGo server running at http://localhost:${port}`);
  console.log(`  Passenger app: http://localhost:${port}/app   Driver: /driver   Operator: /ops`);
  try {
    const m = await connect();
    console.log(`MongoDB: connected (database "${m.connection.name}")`);
  } catch (err) {
    console.error(`MongoDB: could not connect: ${err.message}`);
  }
  const problems = config.problems();
  console.log(`Payments: ${config.paymentsMode}${config.paymentsMode === 'demo' ? ' (no real money)' : ''}`);
  console.log(`Sign-in codes: ${config.otpProvider}${config.otpDevEcho ? ' (codes shown in the app for testing)' : ''}`);
  if (problems.length) console.warn('Setup needed:\n  - ' + problems.join('\n  - '));
});
