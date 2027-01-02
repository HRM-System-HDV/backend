"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { errorHandler } = require("../../src/middlewares/errorHandler");

test("UC03-T26: lỗi lưu giao dịch chỉ công bố mã tra cứu, giữ chi tiết trong nhật ký", t => {
  const log = t.mock.method(console, "error", () => {});
  const error = Object.assign(new Error("Prisma transaction failed at bank_accounts"), { code: "P2004" });
  const res = {
    status(value) { assert.equal(value, 500); return this; },
    json(value) { return value; },
  };
  const response = errorHandler(error, {}, res);
  const [, reference, logged] = log.mock.calls[0].arguments;
  assert.equal(logged, error);
  assert.match(reference, /^[a-f0-9-]{36}$/);
  assert.ok(response.error.message.includes(reference));
  assert.equal(response.error.code, "INTERNAL_SERVER_ERROR");
  assert.doesNotMatch(JSON.stringify(response), /Prisma|bank_accounts|P2004/);
});
