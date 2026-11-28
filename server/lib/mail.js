// Sign-in codes by email. Works with Gmail (an app password) or any SMTP service. Settings:
//   SMTP_HOST (smtp.gmail.com), SMTP_PORT (465 or 587), SMTP_USER (the Gmail address), SMTP_PASS (the app password),
//   MAIL_FROM (optional, e.g. "SwiftGo <lymexagroup@gmail.com>")
// Without SMTP settings the code is printed in the server log (development only).
const nodemailer = require('nodemailer');
const config = require('../config');

let transport = null;
function getTransport() {
  if (transport) return transport;
  if (!config.mailReady) return null;
  transport = nodemailer.createTransport({
    host: config.smtpHost,
    port: config.smtpPort,
    secure: config.smtpPort === 465,
    auth: { user: config.smtpUser, pass: config.smtpPass },
    connectionTimeout: 8000,
    greetingTimeout: 8000,
    socketTimeout: 12000,
  });
  return transport;
}

const codeText = (code) =>
  [
    `Your SwiftGo code is ${code}`,
    '',
    'Enter it in the SwiftGo app to sign in. It expires in 5 minutes.',
    'If you did not ask for this code, you can ignore this email. Never share your code with anyone.',
    '',
    'SwiftGo · cashless minibuses · a Lymexa company',
  ].join('\n');

// A simple, phone-friendly email: dark header with the SwiftGo name, the code large and spaced out
const codeHtml = (code) => `<!doctype html><html><body style="margin:0;background:#eef1f6;font-family:Arial,Helvetica,sans-serif;color:#0a0f1c">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#eef1f6;padding:24px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:460px;background:#ffffff;border-radius:16px;overflow:hidden">
<tr><td style="background:#070b14;padding:22px 28px;font-size:22px;font-weight:bold;letter-spacing:-.5px"><span style="color:#3D7BFF">Swift</span><span style="color:#16C784">Go</span></td></tr>
<tr><td style="padding:28px">
<p style="margin:0 0 8px;font-size:16px">Your sign-in code is</p>
<p style="margin:0 0 18px;font-size:38px;font-weight:bold;letter-spacing:10px;color:#0a0f1c">${code}</p>
<p style="margin:0 0 6px;font-size:15px;line-height:1.5">Enter it in the SwiftGo app. It expires in 5 minutes.</p>
<p style="margin:0;font-size:13px;line-height:1.5;color:#5e6880">If you didn't ask for this, ignore this email. Never share your code with anyone, including SwiftGo staff.</p>
</td></tr>
<tr><td style="padding:16px 28px;border-top:1px solid #e2e6ee;font-size:12px;color:#8e98ad">SwiftGo · cashless minibuses · a Lymexa company</td></tr>
</table></td></tr></table></body></html>`;

// Returns { ok, message }. The password is never logged.
async function sendCode(email, code) {
  const t = getTransport();
  if (!t) {
    if (config.isProduction) return { ok: false, message: 'Email is not set up (SMTP settings missing)' };
    console.log(`[otp] SwiftGo code for ${email}: ${code}`);
    return { ok: true, message: 'Printed in the server log (no email settings)' };
  }
  try {
    await t.sendMail({
      from: config.mailFrom,
      to: email,
      subject: `${code} is your SwiftGo code`,
      text: codeText(code),
      html: codeHtml(code),
    });
    return { ok: true, message: 'Sent' };
  } catch (err) {
    const why = err.code === 'EAUTH' ? 'Gmail refused the login: check SMTP_USER and the app password' : err.code === 'ETIMEDOUT' || err.code === 'ESOCKET' ? 'Could not reach the mail server' : err.message;
    return { ok: false, message: why };
  }
}

module.exports = { sendCode, codeHtml, codeText };
