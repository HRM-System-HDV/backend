"use strict";
const { randomUUID } = require("node:crypto");
const { InternalServerError } = require("../utils/errors");

function errorHandler(err, _req, res, _next) {
  const status = err.status || 500;
  if (status >= 500) {
    const reference = randomUUID();
    console.error("[payroll-service]", reference, err);
    const message = err instanceof InternalServerError ? err.message : "Lỗi xử lý tại dịch vụ tính lương";
    return res.status(status).json({
      error: { code: "INTERNAL_SERVER_ERROR", message: message + ". Mã tra cứu " + reference },
    });
  }
  const code = err.code || "INTERNAL_SERVER_ERROR";
  const message = err.message || "Lỗi hệ thống";
  return res.status(status).json({ error: { code, message } });
}

module.exports = { errorHandler };
