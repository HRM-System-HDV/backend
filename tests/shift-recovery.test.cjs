"use strict";

// node --test tests/shift-recovery.test.cjs
// Mặc định dùng bộ nhớ. Với PostgreSQL, chuẩn bị riêng hai CSDL thử nghiệm và chạy migration trước.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { once } = require("node:events");
const workUrl = process.env.WORK_SWAP_TEST_URL || "";
const integrationUrl = process.env.INTEGRATION_SWAP_TEST_URL || "";
if (workUrl || integrationUrl) {
  assert.equal(new URL(workUrl).pathname, "/swap_work_test");
  assert.equal(new URL(integrationUrl).pathname, "/swap_integration_test");
}
process.env.NODE_ENV = "test";
process.env.INTERNAL_API_TOKEN = randomUUID();
process.env.DATABASE_URL = workUrl;
const app = require("../work-service/src/app");
const work = require("../work-service/src/services/WorkService");
const org = require("../work-service/src/clients/OrgClient");
const workDb = require("../work-service/src/config/database");
process.env.DATABASE_URL = integrationUrl;
const integration = require("../integration-service/src/services/IntegrationService");
const clients = require("../integration-service/src/clients/ServiceClient");
const config = require("../integration-service/src/config");
const integrationDb = require("../integration-service/src/config/database");
const admin = { userId: randomUUID(), role: "admin", name: "Admin" };
const server = app.listen(0, "127.0.0.1");

before(async () => {
  if (!server.listening) await once(server, "listening");
  config.workServiceUrl = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  server.close();
  await Promise.all([workDb.disconnect(), integrationDb.disconnect()]);
});

async function fixture(t, twoWay) {
  const branchId = randomUUID();
  const owner = { userId: randomUUID(), employeeId: randomUUID(), branchId, role: "staff" };
  const recipient = randomUUID();
  const employee = async id => ({ id, branchId, name: "Nhân viên", status: "đang làm" });
  t.mock.method(org, "getEmployee", employee);
  t.mock.method(clients, "employee", employee);
  const shift = async (employeeId, startTime, endTime) => {
    const template = await work.createTemplate({ templateCode: randomUUID(), name: "Ca", startTime, endTime }, admin);
    return work.createShift({ employeeId, templateId: template.id, workDate: "2099-06-11", branchId }, admin);
  };
  const source = await shift(owner.employeeId, "07:00", "12:00");
  const target = twoWay ? await shift(recipient, "13:00", "18:00") : null;
  const row = await integration.createRequest({
    type: "shift_swap", title: "Đổi ca", content: "Thay đổi lịch",
    sourceShiftId: source.id, targetEmployeeId: recipient, targetShiftId: target?.id ?? null,
  }, owner);
  const approve = () => integration.reviewRequest(row.id, true, { reviewNote: "Đã kiểm tra" }, admin);
  const verify = async () => {
    const current = await integration.getRequest(row.id, owner);
    assert.equal(current.status, "approved");
    assert.equal(current.reviewedBy, admin.userId);
    assert.equal(current.reviewNote, "Đã kiểm tra");
    assert.equal((await clients.shift(source.id)).employeeId, recipient);
    if (target) assert.equal((await clients.shift(target.id)).employeeId, owner.employeeId);
    assert.equal((await integration.listNotifications(owner)).filter(n => n.requestId === row.id).length, 1);
    assert.equal((await clients.swapReceipt(row.id)).sourceEmployeeId, owner.employeeId);
  };
  return { approve, verify, row, owner };
}

test("mất phản hồi sau khi Work hoán đổi hai ca, duyệt lại và tác vụ nền cùng đối soát", async t => {
  const { approve, verify, row, owner } = await fixture(t, true);
  const post = clients.swapShifts;
  const send = t.mock.method(clients, "swapShifts", async command => {
    await post(command);
    throw Object.assign(new Error("Mất phản hồi"), { status: 502 });
  });
  await assert.rejects(approve(), { status: 502 });
  const pending = await integration.getRequest(row.id, owner);
  assert.equal(pending.swapProcessing, true);
  assert.equal(pending.swapIntent, undefined);
  await assert.rejects(integration.deleteRequest(row.id, owner), { status: 409 });
  await assert.rejects(integration.reviewRequest(row.id, false, {}, admin), { status: 409 });
  await Promise.all([approve(), integration.recoverPendingSwaps()]);
  assert.equal(send.mock.callCount(), 1);
  await verify();
});

test("Work chưa nhận lệnh làm thay, phát lại cùng mã lượt sau khi kết nối trở lại", async t => {
  const { approve, verify } = await fixture(t, false);
  const post = t.mock.method(clients, "swapShifts");
  post.mock.mockImplementationOnce(async () => { throw new Error("Mất kết nối"); });
  await assert.rejects(approve(), /Mất kết nối/);
  await integration.recoverPendingSwaps();
  assert.deepEqual(post.mock.calls[0].arguments, post.mock.calls[1].arguments);
  await verify();
});

if (integrationUrl) {
  test("PostgreSQL hoàn tác bước chốt đơn sau khi Work đã ghi lịch, đối soát sau khi kết nối lại", async t => {
    const { approve, verify, row } = await fixture(t, false);
    const db = integrationDb.getPrisma();
    const original = integrationDb.getPrisma;
    const getPrisma = t.mock.method(integrationDb, "getPrisma", () => ({
      request: {
        findUnique: args => db.request.findUnique(args),
        updateMany: args => args.data.status !== "approved" ? db.request.updateMany(args)
          : db.$transaction(async tx => {
              assert.equal((await tx.request.updateMany(args)).count, 1);
              throw new Error("Mô phỏng lỗi trước khi commit");
            }),
      },
    }));
    await assert.rejects(approve(), /lỗi trước khi commit/);
    getPrisma.mock.mockImplementation(original);
    assert.equal((await db.request.findUnique({ where: { id: row.id } })).status, "pending");
    assert.equal((await clients.swapReceipt(row.id)).requestId, row.id);
    await Promise.all([integrationDb.disconnect(), workDb.disconnect()]);
    await integration.recoverPendingSwaps();
    await verify();
  });
}
