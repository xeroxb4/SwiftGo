// All settings in one place, read from environment variables.
const env = process.env;

const config = {
  isProduction: env.NODE_ENV === 'production' || !!env.VERCEL || !!env.RENDER,
  mongoUri: env.MONGODB_URI || '',
  mongoDb: env.MONGODB_DB || 'swiftgo',
  sessionSecret: env.SESSION_SECRET || '',
  sessionDays: 30,
  ticketPrivateKey: (env.TICKET_PRIVATE_KEY || '').replace(/\\n/g, '\n'),
  ticketPublicKey: (env.TICKET_PUBLIC_KEY || '').replace(/\\n/g, '\n'),
  ticketValidMinutes: Math.max(10, Number(env.TICKET_VALID_MINUTES) || 120),
  otpProvider: env.OTP_PROVIDER || 'console',
  otpDevEcho: env.OTP_DEV_ECHO === 'true',
  arkeselKey: env.ARKESEL_API_KEY || '',
  smsSender: (env.SMS_SENDER_ID || 'SwiftGo').slice(0, 11), // sender names are at most 11 characters
  smsSandbox: env.SMS_SANDBOX === 'true', // Arkesel test mode: accepted but not delivered
  paymentsMode: ['demo', 'paystack', 'off'].includes(env.PAYMENTS_MODE) ? env.PAYMENTS_MODE : 'off',
  paystackSecret: env.PAYSTACK_SECRET_KEY || '',
  currency: 'GHS',
  minTopup: 100, // pesewas (GH₵ 1.00)
  maxTopup: 50000, // pesewas (GH₵ 500.00) per top-up
  maxWallet: 200000, // pesewas (GH₵ 2,000.00)
};

// Problems that stop money features from working safely
config.problems = () => {
  const p = [];
  if (!config.mongoUri) p.push('MONGODB_URI is not set');
  if (config.sessionSecret.length < 32) p.push('SESSION_SECRET must be at least 32 characters');
  if (!config.ticketPrivateKey || !config.ticketPublicKey) p.push('TICKET_PRIVATE_KEY / TICKET_PUBLIC_KEY are not set');
  if (config.paymentsMode === 'paystack' && !config.paystackSecret) p.push('PAYSTACK_SECRET_KEY is not set');
  if (config.isProduction && config.otpDevEcho) p.push('OTP_DEV_ECHO must be off in production');
  if (config.otpProvider === 'arkesel' && !config.arkeselKey) p.push('ARKESEL_API_KEY is not set');
  if (!['console', 'arkesel'].includes(config.otpProvider)) p.push('OTP_PROVIDER must be arkesel or console');
  return p;
};

module.exports = config;
