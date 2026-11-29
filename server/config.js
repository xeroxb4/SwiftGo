// All settings in one place, read from environment variables.
const env = process.env;

// Ticket keys pasted into a dashboard often lose their "-----BEGIN … KEY-----" lines or newlines.
// Rebuild a proper PEM from whatever is there: the base64 body is what matters.
function pem(raw, label) {
  const s = String(raw || '').replace(/\\n/g, '\n').trim();
  if (!s) return '';
  const body = s.replace(/-----(BEGIN|END)[^-]*-----/g, '').replace(/[^A-Za-z0-9+/=]/g, '');
  if (!body) return '';
  if (label === 'PRIVATE KEY' && body.startsWith('MHc')) label = 'EC PRIVATE KEY'; // older "SEC1" form
  return `-----BEGIN ${label}-----\n${body.match(/.{1,64}/g).join('\n')}\n-----END ${label}-----\n`;
}

const config = {
  isProduction: env.NODE_ENV === 'production' || !!env.VERCEL || !!env.RENDER,
  mongoUri: env.MONGODB_URI || '',
  mongoDb: env.MONGODB_DB || 'swiftgo',
  sessionSecret: env.SESSION_SECRET || '',
  sessionDays: 30,
  googleClientId: (env.GOOGLE_CLIENT_ID || '').trim(), // "Continue with Google" (OAuth web client id)
  ticketPrivateKey: pem(env.TICKET_PRIVATE_KEY, 'PRIVATE KEY'),
  ticketPublicKey: pem(env.TICKET_PUBLIC_KEY, 'PUBLIC KEY'),
  ticketValidMinutes: Math.max(10, Number(env.TICKET_VALID_MINUTES) || 120),
  otpProvider: env.OTP_PROVIDER || 'console',
  otpDevEcho: env.OTP_DEV_ECHO === 'true',
  mnotifyKey: (env.MNOTIFY_API_KEY || '').trim().replace(/^['"]|['"]$/g, ''), // tolerate stray spaces or quotes from pasting
  hubtelClientId: (env.HUBTEL_CLIENT_ID || '').trim(),
  hubtelClientSecret: (env.HUBTEL_CLIENT_SECRET || '').trim(),
  smtpHost: env.SMTP_HOST || '',
  smtpPort: Number(env.SMTP_PORT) || 465,
  smtpUser: (env.SMTP_USER || '').trim(),
  smtpPass: (env.SMTP_PASS || '').replace(/\s+/g, ''), // Gmail shows app passwords in groups of 4 with spaces
  smsSender: (env.SMS_SENDER_ID || 'SwiftGo').slice(0, 11), // sender names are at most 11 characters
  paymentsMode: ['demo', 'paystack', 'off'].includes(env.PAYMENTS_MODE) ? env.PAYMENTS_MODE : 'off',
  paystackSecret: env.PAYSTACK_SECRET_KEY || '',
  currency: 'GHS',
  minTopup: 100, // pesewas (GH₵ 1.00)
  maxTopup: 50000, // pesewas (GH₵ 500.00) per top-up
  maxWallet: 200000, // pesewas (GH₵ 2,000.00)
};

config.mailReady = !!(config.smtpHost && config.smtpUser && config.smtpPass);
config.mailFrom = env.MAIL_FROM || (config.smtpUser ? `SwiftGo <${config.smtpUser}>` : '');

// Problems that stop money features from working safely
config.problems = () => {
  const p = [];
  if (!config.mongoUri) p.push('MONGODB_URI is not set');
  if (config.sessionSecret.length < 32) p.push('SESSION_SECRET must be at least 32 characters');
  if (!config.ticketPrivateKey || !config.ticketPublicKey) p.push('TICKET_PRIVATE_KEY / TICKET_PUBLIC_KEY are not set');
  if (config.paymentsMode === 'paystack' && !config.paystackSecret) p.push('PAYSTACK_SECRET_KEY is not set');
  if (config.isProduction && config.otpDevEcho) p.push('OTP_DEV_ECHO must be off in production');
  if (config.isProduction && !config.mailReady) p.push('Sign-in emails are not set up (SMTP_HOST, SMTP_USER, SMTP_PASS)');
  if (config.otpProvider === 'mnotify' && !config.mnotifyKey) p.push('MNOTIFY_API_KEY is not set');
  if (config.otpProvider === 'hubtel' && (!config.hubtelClientId || !config.hubtelClientSecret)) p.push('HUBTEL_CLIENT_ID and HUBTEL_CLIENT_SECRET are not set');
  if (!['console', 'mnotify', 'hubtel'].includes(config.otpProvider)) p.push('OTP_PROVIDER must be mnotify, hubtel or console');
  return p;
};

module.exports = config;
