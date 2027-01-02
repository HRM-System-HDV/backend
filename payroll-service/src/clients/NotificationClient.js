"use strict";
const axios = require("axios");
const config = require("../config");
const { InternalServerError } = require("../utils/errors");

async function send(body) {
  try {
    await axios.post(`${config.integrationUrl}/internal/payroll-notifications`, body, {
      timeout: 1800,
      headers: { "x-internal-token": config.internalToken },
    });
  } catch {
    throw new InternalServerError("Không gửi được thông báo phiếu lương. Vui lòng thử lại.");
  }
}

module.exports = { send };
