// All SwiftGo data models. Money is always whole pesewas (integers).
const { Schema, model, models } = require('mongoose');
const { ObjectId } = Schema.Types;

const define = (name, schema) => models[name] || model(name, schema);

// People: passengers sign in with an emailed code (or an SMS code); drivers and operators with phone + PIN.
const UserSchema = new Schema(
  {
    phone: { type: String, match: /^\+233\d{9}$/ }, // required for staff; for passengers it's their mobile money number
    email: { type: String, trim: true, lowercase: true, maxlength: 120, match: /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/ },
    name: { type: String, trim: true, maxlength: 80, default: '' },
    role: { type: String, enum: ['passenger', 'driver', 'admin'], default: 'passenger', index: true },
    pinHash: { type: String, default: '' }, // drivers and admins only (scrypt)
    balance: { type: Number, default: 0, min: 0 }, // wallet, pesewas
    status: { type: String, enum: ['active', 'suspended', 'removed'], default: 'active' },
    // Staff: why they were suspended or removed, and every change of status (kept when removed)
    statusReason: { type: String, enum: ['skill', 'misconduct', 'other', null], default: null },
    statusNote: { type: String, maxlength: 300, default: '' },
    statusAt: { type: Date },
    // Drivers: their ID numbers (the photos are DriverDoc)
    papers: { ghanaCard: { type: String, trim: true, maxlength: 20, default: '' }, licenceNo: { type: String, trim: true, maxlength: 30, default: '' }, licenceClass: { type: String, trim: true, maxlength: 10, default: '' }, licenceExpiry: { type: String, default: '' } },
    statusLog: [{ _id: false, status: String, reason: String, note: String, at: Date, by: { type: ObjectId, ref: 'User' } }],
    tokenVersion: { type: Number, default: 0 },
    lastSeenAt: { type: Date },
    pinFails: { type: Number, default: 0 }, // passenger PIN: wrong tries in a row
    pinLockedUntil: { type: Date },
    codeLoginAt: { type: Date }, // last sign-in with an emailed code (lets a forgotten PIN be replaced)
    googleSub: { type: String }, // Google account id, for "Continue with Google"
  },
  { timestamps: true }
);
// Unique when present (many passengers have no phone or no email yet)
UserSchema.index({ phone: 1 }, { unique: true, partialFilterExpression: { phone: { $type: 'string' } } });
UserSchema.index({ email: 1 }, { unique: true, partialFilterExpression: { email: { $type: 'string' } } });
UserSchema.pre('validate', function () {
  if (this.role !== 'passenger' && !this.phone) this.invalidate('phone', 'Staff accounts need a phone number.');
  if (this.role === 'passenger' && !this.phone && !this.email) this.invalidate('email', 'A passenger needs an email address or a phone number.');
});

// A one-time sign-in code, sent to a phone number or an email address (`to`)
const OtpSchema = new Schema({
  to: { type: String, required: true, index: true },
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
    minutesPerStop: { type: Number, min: 1, max: 60, default: 5 }, // used to estimate when a bus reaches each stop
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
    // Bought for someone else: their name, and a private link to send them the ticket
    holder: { type: String, trim: true, maxlength: 60, default: '' },
    shareId: { type: String, index: { unique: true, sparse: true } },
    group: { type: ObjectId, ref: 'Transaction', index: true }, // bought together in one payment
    alerts: [String], // phone alerts already sent for this ticket (trip id + kind), so each is sent once
    // Stayed on past their stop: each change of destination and the extra fare paid for it
    changes: [{ _id: false, from: { type: ObjectId, ref: 'Stop' }, to: { type: ObjectId, ref: 'Stop' }, fare: Number, at: Date }],
    // Booked seats (from a pass): one ticket per day, valid around its departure time
    pass: { type: ObjectId, ref: 'Pass', index: true },
    departure: { type: ObjectId, ref: 'Departure' },
    serviceDate: { type: String }, // YYYY-MM-DD (Ghana time = UTC)
    validFrom: { type: Date },
  },
  { timestamps: true }
);
TicketSchema.index({ createdAt: -1 });
TicketSchema.index({ departure: 1, serviceDate: 1 });

// Timetable: a bus leaving the first stop (in its direction) at a set time on set days
const DepartureSchema = new Schema(
  {
    route: { type: ObjectId, ref: 'Route', required: true, index: true },
    direction: { type: String, enum: ['up', 'down'], default: 'up' },
    time: { type: String, required: true, match: /^([01]\d|2[0-3]):[0-5]\d$/ }, // "06:30"
    days: { type: [Number], default: [1, 2, 3, 4, 5] }, // 0 = Sunday … 6 = Saturday
    vehicle: { type: ObjectId, ref: 'Vehicle' },
    capacity: { type: Number, min: 1, max: 100, default: 18 }, // used when no bus is assigned
    active: { type: Boolean, default: true },
  },
  { timestamps: true }
);

// Seats taken on one departure on one day. Only ever changed with guarded $inc, so it can't be oversold.
const SeatCountSchema = new Schema({
  departure: { type: ObjectId, ref: 'Departure', required: true },
  date: { type: String, required: true },
  n: { type: Number, default: 0, min: 0 },
});
SeatCountSchema.index({ departure: 1, date: 1 }, { unique: true });

// A pass: one payment for the same trip on several days (and optionally the trip home)
const PassSchema = new Schema(
  {
    user: { type: ObjectId, ref: 'User', required: true, index: true },
    route: { type: ObjectId, ref: 'Route', required: true },
    from: { type: ObjectId, ref: 'Stop', required: true },
    to: { type: ObjectId, ref: 'Stop', required: true },
    out: { type: ObjectId, ref: 'Departure', required: true },
    back: { type: ObjectId, ref: 'Departure' },
    dates: [String],
    trips: { type: Number, required: true },
    fare: { type: Number, required: true }, // normal single fare
    perTrip: { type: Number, required: true }, // after discount
    total: { type: Number, required: true },
    discountPercent: { type: Number, default: 0 },
    status: { type: String, enum: ['active', 'cancelled', 'done'], default: 'active' },
    reference: { type: String, required: true, unique: true },
  },
  { timestamps: true }
);

// Operator settings (one document per key)
const SettingSchema = new Schema({ key: { type: String, required: true, unique: true }, value: Schema.Types.Mixed }, { timestamps: true });

// One run of a bus along its route, in one direction. The driver starts it, scans passengers on,
// and taps each stop on arrival; SwiftGo then tells the driver who gets off there.
const TripSchema = new Schema(
  {
    vehicle: { type: ObjectId, ref: 'Vehicle', required: true, index: true },
    route: { type: ObjectId, ref: 'Route', required: true, index: true },
    driver: { type: ObjectId, ref: 'User', required: true, index: true },
    direction: { type: String, enum: ['up', 'down'], default: 'up' }, // up = route stop order, down = reverse
    departure: { type: ObjectId, ref: 'Departure' }, // the timetable slot this run serves, if any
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
RouteSchema.add({ path: { key: String, coords: [[Number]], at: Date, failedAt: Date } }); // the road it follows (see lib/roads.js)
TripSchema.add({ pos: { lat: Number, lng: Number, acc: Number, heading: Number, speed: Number, at: Date } });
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
    result: { type: String, enum: ['ok', 'already_used', 'expired', 'too_early', 'wrong_route', 'wrong_direction', 'stop_passed', 'invalid', 'refunded', 'full'], required: true },
    clientId: { type: String, unique: true, sparse: true }, // de-duplicates offline syncs
  },
  { timestamps: true }
);
ValidationSchema.index({ scannedAt: -1 });

// A passenger's star rating of the driver for one ride (one per ticket)
const RatingSchema = new Schema(
  {
    ticket: { type: ObjectId, ref: 'Ticket', required: true, unique: true },
    user: { type: ObjectId, ref: 'User', required: true },
    driver: { type: ObjectId, ref: 'User', required: true, index: true },
    trip: { type: ObjectId, ref: 'Trip' },
    stars: { type: Number, required: true, min: 1, max: 5 },
    comment: { type: String, trim: true, maxlength: 300, default: '' },
  },
  { timestamps: true }
);

// A complaint with optional video, by a passenger about the driver (or something else on the bus),
// or by a driver about a passenger. Evidence for the operator to review and act on.
const ReportSchema = new Schema(
  {
    by: { type: ObjectId, ref: 'User', required: true, index: true },
    byRole: { type: String, enum: ['passenger', 'driver'], required: true },
    about: { type: String, enum: ['driver', 'passenger', 'other'], required: true },
    aboutUser: { type: ObjectId, ref: 'User', index: true },
    ticket: { type: ObjectId, ref: 'Ticket' },
    trip: { type: ObjectId, ref: 'Trip' },
    vehicle: { type: ObjectId, ref: 'Vehicle' },
    route: { type: ObjectId, ref: 'Route' },
    note: { type: String, trim: true, maxlength: 1000, default: '' },
    video: {
      type: { type: String },
      size: Number,
      chunks: Number,
      seconds: Number,
      complete: { type: Boolean, default: false },
    },
    status: { type: String, enum: ['open', 'reviewed', 'actioned', 'dismissed'], default: 'open', index: true },
    outcome: { type: String, trim: true, maxlength: 500, default: '' },
    reviewedBy: { type: ObjectId, ref: 'User' },
    reviewedAt: { type: Date },
    key: { type: String, required: true }, // the phone's id for this report: retries don't make duplicates
  },
  { timestamps: true }
);
ReportSchema.index({ by: 1, key: 1 }, { unique: true });
ReportSchema.index({ createdAt: -1 });

// Video pieces (each under 2 MB, so uploads fit through the hosting request limits)
const ReportChunkSchema = new Schema({
  report: { type: ObjectId, ref: 'Report', required: true },
  n: { type: Number, required: true },
  data: { type: Buffer, required: true },
});
ReportChunkSchema.index({ report: 1, n: 1 }, { unique: true });

// A driver's identity papers: Ghana Card and driving licence, front and back (photos, checked by the operator)
const DOC_KINDS = ['ghana_card_front', 'ghana_card_back', 'licence_front', 'licence_back'];
const DriverDocSchema = new Schema(
  {
    user: { type: ObjectId, ref: 'User', required: true },
    kind: { type: String, enum: DOC_KINDS, required: true },
    type: { type: String, required: true },
    size: { type: Number, required: true },
    data: { type: Buffer, required: true },
    status: { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending' },
    note: { type: String, trim: true, maxlength: 300, default: '' }, // why it was rejected
    reviewedBy: { type: ObjectId, ref: 'User' },
    reviewedAt: { type: Date },
  },
  { timestamps: true }
);
DriverDocSchema.index({ user: 1, kind: 1 }, { unique: true });

// Hiring a whole bus for one trip: paid up front, confirmed (or declined and refunded) by the operator
const CharterSchema = new Schema(
  {
    user: { type: ObjectId, ref: 'User', required: true, index: true },
    route: { type: ObjectId, ref: 'Route', required: true },
    direction: { type: String, enum: ['up', 'down'], default: 'up' },
    date: { type: String, required: true }, // YYYY-MM-DD (Ghana time = UTC)
    time: { type: String, required: true, match: /^([01]\d|2[0-3]):[0-5]\d$/ },
    seats: { type: Number, required: true },
    price: { type: Number, required: true }, // pesewas
    pickup: { type: String, trim: true, maxlength: 120, default: '' }, // where to meet, if not the first stop
    contact: { type: String, trim: true, maxlength: 40, default: '' },
    note: { type: String, trim: true, maxlength: 300, default: '' },
    status: { type: String, enum: ['requested', 'confirmed', 'declined', 'cancelled', 'done'], default: 'requested', index: true },
    vehicle: { type: ObjectId, ref: 'Vehicle' },
    driver: { type: ObjectId, ref: 'User' },
    opNote: { type: String, trim: true, maxlength: 300, default: '' },
    decidedBy: { type: ObjectId, ref: 'User' },
    decidedAt: { type: Date },
    key: { type: String, required: true },
  },
  { timestamps: true }
);
CharterSchema.index({ user: 1, key: 1 }, { unique: true });
CharterSchema.index({ date: 1, time: 1 });

// A phone that asked for bus alerts (Web Push subscription)
const PushSubSchema = new Schema(
  {
    user: { type: ObjectId, ref: 'User', required: true, index: true },
    endpoint: { type: String, required: true, unique: true },
    keys: { p256dh: { type: String, required: true }, auth: { type: String, required: true } },
    ua: { type: String, maxlength: 200, default: '' },
  },
  { timestamps: true }
);

module.exports = {
  PushSub: define('PushSub', PushSubSchema),
  DriverDoc: define('DriverDoc', DriverDocSchema),
  Charter: define('Charter', CharterSchema),
  Rating: define('Rating', RatingSchema),
  Report: define('Report', ReportSchema),
  ReportChunk: define('ReportChunk', ReportChunkSchema),
  User: define('User', UserSchema),
  Otp: define('Otp', OtpSchema),
  Transaction: define('Transaction', TransactionSchema),
  Stop: define('Stop', StopSchema),
  Route: define('Route', RouteSchema),
  Fare: define('Fare', FareSchema),
  Vehicle: define('Vehicle', VehicleSchema),
  Ticket: define('Ticket', TicketSchema),
  Trip: define('Trip', TripSchema),
  Departure: define('Departure', DepartureSchema),
  SeatCount: define('SeatCount', SeatCountSchema),
  Pass: define('Pass', PassSchema),
  Setting: define('Setting', SettingSchema),
  Validation: define('Validation', ValidationSchema),
};
