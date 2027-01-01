"use strict";
const nodemailer = require("nodemailer");

async function sendResetLink(email, token) {
  const { RESET_EMAIL_USER, RESET_EMAIL_PASSWORD, RESET_WEB_URL } = process.env;
  if (!RESET_EMAIL_USER || !RESET_EMAIL_PASSWORD || !RESET_WEB_URL) return;
  const link = new URL("/reset-password", RESET_WEB_URL);
  link.hash = new URLSearchParams({ token }).toString();
  const transport = nodemailer.createTransport({
    service: "gmail",
    auth: { user: RESET_EMAIL_USER, pass: RESET_EMAIL_PASSWORD },
    connectionTimeout: 5000,
    socketTimeout: 8000,
  });
  await transport.sendMail({
    from: RESET_EMAIL_USER,
    to: email,
    subject: "HRM Enterprise — Đặt lại mật khẩu",
    text: `Dùng liên kết sau trong 15 phút để đặt lại mật khẩu: ${link.href}
Nếu bạn không yêu cầu, hãy bỏ qua thư này.`,
  });
}
module.exports = { sendResetLink };
