
import nodemailer from "nodemailer";

let cachedTransporter = null;
let cachedConfigKey = null;

function escapeHtml(value = "") {
  return String(value).replace(/[&<>"']/g, (char) => {
    const entities = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    };

    return entities[char];
  });
}

function getTransporter() {
  const smtpHost = process.env.SMTP_HOST?.trim();
  const smtpPort = Number(process.env.SMTP_PORT || 587);
  const smtpUser =
    process.env.SMTP_USER?.trim() || process.env.EMAIL_USER?.trim();
  const smtpPass =
    process.env.SMTP_PASS || process.env.EMAIL_PASS;

  if (!smtpUser || !smtpPass) {
    throw new Error(
      "SMTP is not configured. Set SMTP_USER and SMTP_PASS in your backend environment."
    );
  }

  if (!Number.isInteger(smtpPort) || smtpPort < 1 || smtpPort > 65535) {
    throw new Error("Invalid SMTP_PORT configuration.");
  }

  const configKey = [
    smtpHost || "gmail",
    smtpPort,
    smtpUser,
    process.env.SMTP_SECURE,
    process.env.EMAIL_SERVICE,
  ].join("|");

  if (cachedTransporter && cachedConfigKey === configKey) {
    return cachedTransporter;
  }

  const transportOptions = smtpHost
    ? {
        host: smtpHost,
        port: smtpPort,
        secure:
          process.env.SMTP_SECURE === "true" || smtpPort === 465,
        auth: {
          user: smtpUser,
          pass: smtpPass,
        },
      }
    : {
        service: process.env.EMAIL_SERVICE || "gmail",
        auth: {
          user: smtpUser,
          pass: smtpPass,
        },
      };

  cachedTransporter = nodemailer.createTransport(transportOptions);
  cachedConfigKey = configKey;

  return cachedTransporter;
}

export async function sendMail({ to, subject, text, html }) {
  if (!to || !subject || (!text && !html)) {
    return {
      delivered: false,
      mode: "smtp",
      error: "Recipient, subject, and email content are required.",
    };
  }

  const smtpUser =
    process.env.SMTP_USER?.trim() || process.env.EMAIL_USER?.trim();

  const from =
    process.env.SMTP_FROM?.trim() ||
    process.env.SMTP_USER?.trim() ||
    process.env.EMAIL_USER?.trim();

  if (!from || !smtpUser) {
    return {
      delivered: false,
      mode: "smtp",
      error: "SMTP sender email is not configured.",
    };
  }

  try {
    const transporter = getTransporter();

    const info = await transporter.sendMail({
      from: `BlinkMeet <${from}>`,
      to,
      subject,
      text,
      html,
    });

    const accepted = Array.isArray(info.accepted)
      ? info.accepted.length > 0
      : Boolean(info.accepted);

    if (!accepted) {
      console.error("SMTP did not accept the email.");

      return {
        delivered: false,
        mode: "smtp",
        error: "The email provider did not accept the message.",
      };
    }

    console.log(`BlinkMeet email accepted by SMTP for: ${to}`);

    return {
      delivered: true,
      mode: "smtp",
      messageId: info.messageId,
    };
  } catch (error) {
    console.error("BlinkMeet email sending failed:", error.message);

    return {
      delivered: false,
      mode: "smtp",
      error: error.message,
    };
  }
}

export async function sendVerificationEmail({ to, name, code }) {
  const displayName = escapeHtml(name || "there");
  const safeCode = escapeHtml(code);

  const subject = "Your BlinkMeet Email Verification Code";

  const text = `Hi ${name || "there"},

Your BlinkMeet verification code is: ${code}

This code expires in 15 minutes. If you did not request this, you can safely ignore this email.
`;

  const html = `
    <div style="font-family:Segoe UI,Arial,sans-serif;max-width:520px;margin:0 auto;padding:24px;background:#0f172a;color:#e2e8f0;border-radius:12px;">
      <h2 style="margin:0 0 12px;color:#ffffff;">
        Verify your BlinkMeet email
      </h2>

      <p style="margin:0 0 16px;font-size:14px;line-height:1.6;color:#cbd5e1;">
        Hi ${displayName}, enter the verification code below to complete your BlinkMeet registration:
      </p>

      <div style="margin:20px 0;padding:16px;text-align:center;background:#1e293b;border:1px solid #334155;border-radius:10px;">
        <span style="font-size:28px;font-weight:700;letter-spacing:6px;color:#a78bfa;">
          ${safeCode}
        </span>
      </div>

      <p style="margin:0;font-size:12px;color:#94a3b8;">
        This code expires in 15 minutes. If you didn't request an account, you can ignore this email.
      </p>
    </div>
  `;

  return sendMail({ to, subject, text, html });
}

export async function sendPasswordResetEmail({ to, name, code }) {
  const displayName = escapeHtml(name || "there");
  const safeCode = escapeHtml(code);

  const subject = "BlinkMeet Password Reset Code";

  const text = `Hi ${name || "there"},

Your BlinkMeet password reset code is: ${code}

This code expires in 15 minutes.
`;

  const html = `
    <div style="font-family:Segoe UI,Arial,sans-serif;max-width:520px;margin:0 auto;padding:24px;background:#0f172a;color:#e2e8f0;border-radius:12px;">
      <h2 style="margin:0 0 12px;color:#ffffff;">
        Reset your BlinkMeet password
      </h2>

      <p style="margin:0 0 16px;font-size:14px;line-height:1.6;color:#cbd5e1;">
        Hi ${displayName}, use the code below to reset your password:
      </p>

      <div style="margin:20px 0;padding:16px;text-align:center;background:#1e293b;border:1px solid #334155;border-radius:10px;">
        <span style="font-size:28px;font-weight:700;letter-spacing:6px;color:#a78bfa;">
          ${safeCode}
        </span>
      </div>

      <p style="margin:0;font-size:12px;color:#94a3b8;">
        This code expires in 15 minutes.
      </p>
    </div>
  `;

  return sendMail({ to, subject, text, html });
}
