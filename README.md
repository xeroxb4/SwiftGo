# SwiftGo

Cashless tickets for scheduled minibuses in Ghana. A Lymexa Group company.
Client and server live together in this one folder.

| Address | Who | What |
| --- | --- | --- |
| `/` | everyone | SwiftGo landing page |
| `/app` | passengers | sign up / sign in with email + emailed code, top up wallet, buy tickets, show QR ticket (works offline) |
| `/driver` | drivers | scan tickets with the phone camera, works offline, syncs later |
| `/ops` | operators | routes, stops, fares, buses, staff, passengers, tickets, money, scans |

```
client/            the apps (no build step)
  index.html       landing page
  app.html         passenger app (installable, offline tickets)
  driver.html      driver validator
  ops.html         operator dashboard
  assets/          shared design system (sg.css) and helpers (sg.js)
  sw.js            offline support
server/            Express + MongoDB (Mongoose)
  models/          users, wallets (ledger), routes, stops, fares, vehicles, tickets, scans
  lib/wallet.js    money rules (see below)
  lib/ticketsign.js  signed QR tickets (ECDSA P-256)
  lib/payments.js  top-ups: demo / Paystack mobile money / off
  routes/          auth, account, network, tickets, driver, admin, webhooks
api/index.js       Vercel entry point
scripts/           seed (first operator, demo data), key generator
```

## Money rules (built in, tested)

- Money is stored as whole pesewas, never decimals.
- Every movement is a ledger transaction with a unique reference: a retried top-up or purchase can never charge or credit twice.
- Wallets change only with atomic, guarded updates: a wallet can never go below zero, even with several purchases at the same moment.
- If a ticket can't be created after payment, the fare is refunded automatically.
- The wallet balance always equals the sum of its successful transactions.

## Tickets

Each ticket is a signed token in a QR code. Driver phones check the signature with the public key, so tickets
are verified on the bus even with no network. Scans are queued on the phone and sent when it is back online;
the server makes sure each ticket boards only once.

## Finding a route

Passengers choose where they get on and where they get off, from every stop on every route (with search).
SwiftGo finds the route or routes that connect them, cheapest first, and shows how far away the next bus is.
Stops shared by several routes (e.g. Tema Station) are added once and put on each route.

## Trips: boarding and drop-offs

1. The driver opens `/driver`, picks the bus and starts a trip in one direction (needs signal once).
   A bus set to **Any route** in Fleet asks the driver which route they are driving today.
2. Passengers show their QR ticket. The driver sees **BOARD**, the passenger's first name and **Drop at <stop>**.
   Tickets for the other direction, another route, or a stop the bus has already passed are refused.
3. The trip screen shows the next stop and who is getting off there. Tapping **Arrived** brings up a full-screen
   **DROP OFF** alert listing those passengers. Arrivals and scans work offline and sync later, in order.
4. Passengers see where their bus is before boarding, and on board how many stops are left, with an alert when theirs is next.
5. Operators follow every bus in **Live trips** on `/ops`, with the passenger list and drop-off stops.

## Passes: book the same bus for the week

1. On `/ops`, open a route and add its **timetable**: the times buses leave the first stop, in each direction,
   and the days they run. Set "Minutes between stops" on the route so SwiftGo can tell passengers when the
   bus reaches their stop.
2. In the passenger app, **Pass** lets a passenger pick their stops, their bus (e.g. "about 06:30 at Tema
   Station"), optionally the bus home, and the days (this week, next week, or any days up to 14 ahead).
   They pay once. Seats are counted per bus per day, so a bus is never oversold.
3. Each day becomes its own QR ticket that opens 15 minutes before the bus reaches their stop.
   Shown earlier, the driver sees **Booked for a later bus**.
4. A day not ridden goes back to the wallet automatically once it has passed. Passengers (or operators)
   can cancel the remaining days at any time for a full refund of those days.
5. Operators see **Bookings** (seats per bus per day, and every pass) and set the **pass discount** in Settings.

## Set up locally (VS Code)

```
npm install
npm run keys          # prints SESSION_SECRET + ticket keys: paste into .env
copy .env.example .env   # then fill in MONGODB_URI, ADMIN_PHONE, ADMIN_PIN and the keys
npm run seed          # creates the first operator account
npm run seed:demo     # optional: a clearly marked demo route, fares and bus for testing
npm run dev           # http://localhost:4500
```

Tests (wipe their own throwaway database; never use your real one):

```
TEST_MONGODB_URI=mongodb://127.0.0.1:27017 npm test
```

## Before real money

- `PAYMENTS_MODE=demo` credits wallets with **no real money** (pilots and testing). Switch to `paystack`
  with a live Paystack key, and set the webhook URL to `https://<your-domain>/api/webhooks/paystack`.
- `OTP_PROVIDER=console` only prints sign-in codes in the server log. Connect an SMS provider in
  `server/lib/otp.js` and set `OTP_DEV_ECHO=false` before launch.
