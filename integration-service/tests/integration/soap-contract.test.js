"use strict";

process.env.DATABASE_URL = "";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { createServer } = require("node:http");
const request = require("supertest");
const { validateXML } = require("xmllint-wasm");
const app = require("../../src/app");
const config = require("../../src/config");
const clients = require("../../src/clients/ServiceClient");
const { parsePayoutRequest } = require("../../src/services/SoapService");

const headers = { "x-user-id": randomUUID(), "x-user-role": "admin", "Content-Type": "text/xml" };
const id = randomUUID();
const payload = `<p:PayoutRequest xmlns:p="http://hrm.company.com/payroll">
  <idempotencyKey>TEST-X-01</idempotencyKey>
  <debitAccount>970400001000</debitAccount>
  <content>Chi lương &amp; thưởng</content>
  <totalAmount>600000</totalAmount>
  <beneficiaryCount>1</beneficiaryCount>
  <payslipId>${id}</payslipId>
</p:PayoutRequest>`;

function envelope(body) {
  return `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/">
    <s:Header/><s:Body>${body}</s:Body>
  </s:Envelope>`;
}

function send(xml) {
  return request(app).post("/soap/payroll").set(headers).send(xml);
}

test("CreatePayout: XML gửi và nhận qua HTTP đều hợp lệ theo XSD lấy từ WSDL", async t => {
  const wsdl = await request(app).get("/soap/payroll?wsdl").expect(200);
  const schema = wsdl.text.match(/<xsd:schema\b[\s\S]*?<\/xsd:schema>/)[0];
  const transactionId = randomUUID();
  const forward = t.mock.method(clients, "payout", async () => ({
    id: transactionId, bankReference: "GD-000001", status: "success",
  }));
  const response = await send(envelope(payload)).expect(200);
  const reply = response.text.match(/<soap:Body>([\s\S]+)<\/soap:Body>/)[1];
  assert.ok(reply.includes(`<transactionId>${transactionId}</transactionId>`));
  assert.deepEqual(forward.mock.calls[0].arguments[0], {
    idempotencyKey: "TEST-X-01", debitAccount: "970400001000", content: "Chi lương & thưởng",
    totalAmount: "600000", beneficiaryCount: 1, payslipIds: [id],
  });
  const result = await validateXML({ xml: [payload, reply], schema: [schema] });
  assert.equal(result.valid, true, result.rawOutput);
  const missingNamespace = await validateXML({ xml: [reply.replaceAll("tns:PayoutResponse", "PayoutResponse")], schema: [schema] });
  assert.equal(missingNamespace.valid, false);
});

test("SOAP từ chối sai cấu trúc, namespace, trường bắt buộc và kiểu dữ liệu trước khi gọi Payroll", async t => {
  const forward = t.mock.method(clients, "payout", async () => assert.fail("Không được chuyển lệnh lỗi"));
  const invalid = [
    payload.replace("company.com", "example.org"),
    payload.replace(/<content>.*<\/content>/, ""),
    payload.replace("<beneficiaryCount>1</beneficiaryCount>", ""),
    payload.replace("<content>Chi lương &amp; thưởng</content>", "<content/>"),
    payload.replace("<totalAmount>", "<content>Chi</content><totalAmount>"),
    payload.replace("600000", "1e5"),
    payload.replace(">1<", ">0<"),
    payload.replace(">1<", ">1.5<"),
    payload.replace(id, "123"),
    payload.replace("</content>", "</wrong>"),
    payload + payload,
  ];
  for (const body of invalid) {
    const response = await send(envelope(body)).expect(400);
    assert.match(response.text, /<faultcode>soap:Client<\/faultcode>/);
  }
  await send(envelope(payload).replace("s:Body", "s:Header")).expect(400);
  await send(envelope(payload).replace("schemas.xmlsoap.org", "example.org")).expect(400);
  assert.equal(forward.mock.callCount(), 0);
});

test("SOAP giữ thứ tự nhiều phiếu và đọc namespace khai báo ở Envelope", () => {
  const next = randomUUID();
  const xml = envelope(payload)
    .replace(' xmlns:p="http://hrm.company.com/payroll"', "")
    .replace("<s:Envelope", '<s:Envelope xmlns:p="http://hrm.company.com/payroll"')
    .replace("</p:PayoutRequest>", `<payslipId>${next}</payslipId></p:PayoutRequest>`);
  assert.deepEqual(parsePayoutRequest(xml).data.payslipIds, [id, next]);
});

test("UC04-T10: mất kết nối Payroll trả HTTP 502 và soap:Server", async t => {
  const server = createServer(req => req.socket.destroy());
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const previous = config.payrollServiceUrl;
  t.after(() => {
    config.payrollServiceUrl = previous;
    server.close();
  });
  config.payrollServiceUrl = `http://127.0.0.1:${server.address().port}`;
  const response = await send(envelope(payload)).expect(502);
  assert.match(response.text, /<faultcode>soap:Server<\/faultcode>/);
  assert.match(response.text, /Không kết nối được dịch vụ liên quan/);
});
