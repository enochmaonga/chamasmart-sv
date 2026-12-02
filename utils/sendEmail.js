const nodemailer = require('nodemailer');

function createTransporter() {
  const smtpHost = process.env.SMTP_HOST?.trim();
  const smtpPort = Number(process.env.SMTP_PORT || 587);
  const smtpUser = (process.env.SMTP_USER || process.env.EMAIL_USER)?.trim();
  const smtpPass = (process.env.SMTP_PASS || process.env.EMAIL_PASS)?.trim();

  if (smtpHost) {
    return {
      user: smtpUser,
      transporter: nodemailer.createTransport({
        host: smtpHost,
        port: smtpPort,
        secure: process.env.SMTP_SECURE === 'true' || smtpPort === 465,
        auth: smtpUser && smtpPass ? { user: smtpUser, pass: smtpPass } : undefined,
      }),
    };
  }

  if (smtpUser && smtpPass) {
    return {
      user: smtpUser,
      transporter: nodemailer.createTransport({
        service: 'gmail',
        auth: {
          user: smtpUser,
          pass: smtpPass,
        },
      }),
    };
  }

  return null;
}

const sendEmail = async (to, subject, text, html) => {
  const config = createTransporter();

  if (!config) {
    const err = new Error(
      'Email service is not configured. Set EMAIL_USER and EMAIL_PASS (or SMTP_HOST, SMTP_USER, SMTP_PASS) in server/.env.'
    );
    err.code = 'EMAIL_NOT_CONFIGURED';
    err.statusCode = 503;
    throw err;
  }

  const from = process.env.EMAIL_FROM?.trim() || config.user;

  return config.transporter.sendMail({
    from,
    to,
    subject,
    text,
    ...(html ? { html } : {}),
  });
};

function isEmailConfigured() {
  return Boolean(createTransporter());
}

sendEmail.isEmailConfigured = isEmailConfigured;
module.exports = sendEmail;
