// All SwiftGo data models. Money is always whole pesewas (integers).
const { Schema, model, models } = require('mongoose');
const { ObjectId } = Schema.Types;

const define = (name, schema) => models[name] || model(name, schema);

// People: passengers sign in with phone + SMS code; drivers and operators with phone + PIN.
const UserSchema = new Schema(
  {
    phone: { type: String, required: true, unique: true, match: /^\+233\d{9}$/ },
    name: { type: String, trim: true, maxlength: 80, default: '' },
    role: { type: String, enum: ['passenger', 'driver', 'admin'], default: 'passenger', index: true },
    pinHash: { type: String, default: '' }, // drivers and admins only (scrypt)
    balance: { type: Number, default: 0, min: 0 }, // wallet, pesewas
    status: { type: String, enum: ['active', 'suspended'], default: 'active' },
    tokenVersion: { type: Number, default: 0 },
    lastSeenAt: { type: Date },
  },
  { timestamps: true }
);

const OtpSchema = new Schema({
  phone: { type: String, required: true, index: true },
  codeHash: { type: String, required: true },
  attempts: { type: Number, default: 0 },
  expiresAt: { type: Date, required: true, index: { expires: 0 } }, // MongoDB deletes it after expiry
});

// Every movement of money. `reference` is unique, so a retried request can never charge or credit twice.
const TransactionSchema = new Schema(
  {
    user: { type: ObjectId, ref: 'User', required: true, index: true },
    type: { type: String, enum: ['topup', 'fare', 'refund', 'adjustment'], required: true },
    amount: { type: Number, required: true }, // + credit, - debit (pesewas)
    balanceAfter: { type: Number },
    status: { type: String, enum: ['pending', 'success', 'failed'], default: 'pending', index: true },
    reference: { type: String, required: true, unique: true },
    provider: { type: String, default: '' }, // demo, paystack, wallet, admin
    method: { type: String, default: '' }, // e.g. mtn / vod / atl mobile money
    ticket: { type: ObjectId, ref: 'Ticket' },
    note: { type: String, maxlength: 200, default: '' },
    by: { type: ObjectId, ref: 'User' }, // who made an adjustment
  },
  { timestamps: true }
);
TransactionSchema.index({ createdAt: -1 });

const StopSchema = new Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 80 },
    area: { type: String, trim: true, maxlength: 80, default: '' },
    lat: { type: Number, min: -90, max: 90 },
    lng: { type: Number, min: -180, max: 180 },
    active: { type: Boolean, default: true },
  },
  { timestamps: true }
);

const RouteSchema = new Schema(
  {
    code: { type: String, required: true, unique: true, trim: true, uppercase: true, maxlength: 12 },
    name: { type: String, required: true, trim: true, maxlength: 80 },
    color: { type: String, default: '#16C784', match: /^#[0-9a-fA-F]{6}$/ },
    stops: [{ type: ObjectId, ref: 'Stop' }], // in travel order
    schedule: { type: String, trim: true, maxlength: 200, default: '' }, // e.g. "Every 20 min, 5:30am–9pm"
    active: { type: Boolean, default: true },
  },
  { timestamps: true }
);

// Fare between two stops on a route (same price both directions)
const FareSchema = new Schema(
  {
    route: { type: ObjectId, ref: 'Route', required: true },
    a: { type: ObjectId, ref: 'Stop', required: true },
    b: { type: ObjectId, ref: 'Stop', required: true },
    price: { type: Number, required: true, min: 0 },
  },
  { timestamps: true }
);
FareSchema.index({ route: 1, a: 1, b: 1 }, { unique: true });

const VehicleSchema = new Schema(
  {
    plate: { type: String, required: true, unique: true, trim: true, uppercase: true, maxlength: 20 },
    label: { type: String, trim: true, maxlength: 40, default: '' }, // e.g. "Bus 03"
    capacity: { type: Number, min: 1, max: 100, default: 18 },
    route: { type: ObjectId, ref: 'Route' },
    active: { type: Boolean, default: true },
  },
  { timestamps: true }
);

const TicketSchema = new Schema(
  {
    user: { type: ObjectId, ref: 'User', required: true, index: true },
    route: { type: ObjectId, ref: 'Route', required: true },
    from: { type: ObjectId, ref: 'Stop', required: true },
    to: { type: ObjectId, ref: 'Stop', required: true },
    fare: { type: Number, required: true },
    status: { type: String, enum: ['issued', 'used', 'expired', 'refunded'], default: 'issued', index: true },
    code: { type: String, required: true, unique: true }, // short code for manual checks, e.g. K7Q-4M2
    token: { type: String, required: true }, // signed QR content
    expiresAt: { type: Date, required: true },
    usedAt: { type: Date },
    vehicle: { type: ObjectId, ref: 'Vehicle' },
    driver: { type: ObjectId, ref: 'User' },
    trip: { type: ObjectId, ref: 'Trip', index: true }, // the bus run they boarded
    alightedAt: { type: Date }, // when the driver dropped them at their stop
  },
  { timestamps: true }
);
TicketSchema.index({ createdAt: -1 });

// One run of a bus along its route, in one direction. The driver starts it, scans passengers on,
// and taps each stop on arrival; SwiftGo then tells the driver who gets off there.
const TripSchema = new Schema(
  {
    vehicle: { type: ObjectId, ref: 'Vehicle', required: true, index: true },
    route: { type: ObjectId, ref: 'Route', required: true, index: true },
    driver: { type: ObjectId, ref: 'User', required: true, index: true },
    direction: { type: String, enum: ['up', 'down'], default: 'up' }, // up = route stop order, down = reverse
    stops: [{ type: ObjectId, ref: 'Stop' }], // in this trip's travel order (fixed when the trip starts)
    at: { type: Number, default: 0 }, // index in `stops` of the stop the bus is at / last left
    visits: [{ stop: { type: ObjectId, ref: 'Stop' }, at: Date, _id: false }],
    status: { type: String, enum: ['active', 'ended'], default: 'active', index: true },
    startedAt: { type: Date, default: Date.now },
    endedAt: { type: Date },
    boarded: { type: Number, default: 0 },
    alighted: { type: Number, default: 0 },
    clientId: { type: String, unique: true, sparse: true },
  },
  { timestamps: true }
);
TripSchema.index({ startedAt: -1 });

// Every scan on a bus, including duplicates and failures (audit trail)
const ValidationSchema = new Schema(
  {
    ticket: { type: ObjectId, ref: 'Ticket' },
    vehicle: { type: ObjectId, ref: 'Vehicle' },
    driver: { type: ObjectId, ref: 'User' },
    trip: { type: ObjectId, ref: 'Trip' },
    scannedAt: { type: Date, required: true },
    offline: { type: Boolean, default: false },
    result: { type: String, enum: ['ok', 'already_used', 'expired', 'wrong_route', 'wrong_direction', 'stop_passed', 'invalid', 'refunded'], required: true },
    clientId: { type: String, unique: true, sparse: true }, // de-duplicates offline syncs
  },
  { timestamps: true }
);
ValidationSchema.index({ scannedAt: -1 });

module.exports = {
  User: define('User', UserSchema),
  Otp: define('Otp', OtpSchema),
  Transaction: define('Transaction', TransactionSchema),
  Stop: define('Stop', StopSchema),
  Route: define('Route', RouteSchema),
  Fare: define('Fare', FareSchema),
  Vehicle: define('Vehicle', VehicleSchema),
  Ticket: define('Ticket', TicketSchema),
  Trip: define('Trip', TripSchema),
  Validation: define('Validation', ValidationSchema),
};
