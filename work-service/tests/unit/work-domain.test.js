"use strict";
process.env.DATABASE_URL = "";
const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const service = require("../../src/services/WorkService");
const db = require("../../src/config/database");
const org = require("../../src/clients/OrgClient");
const integration = require("../../src/clients/IntegrationClient");
const identity = require("../../src/clients/IdentityClient");
const clock = require("../../src/utils/time");
const admin = { userId: randomUUID(), role: "admin", name: "Quản trị" };
let people;
beforeEach((t) => {
  people = new Map();
  t.mock.method(db, "getPrisma", () => null);
  t.mock.method(org, "getEmployee", async (id) => { const e = people.get(id); if (!e) throw Object.assign(new Error("Không tìm thấy nhân viên"), { status: 404 }); return e; });
  t.mock.method(org, "listEmployees", async (branchId) => [...people.values()].filter((e) => !branchId || e.branchId === branchId));
  t.mock.method(integration, "getWifiConfigs", async (branchId) => [{ branchId, status: "hoạt động", bssid: "aa:bb:cc:dd:ee:ff", ssid: "HRM" }]);
  t.mock.method(integration, "writeBacklog", async () => ({ ok: true }));
  t.mock.method(integration, "deleteFileByUrl", async () => {});
  t.mock.method(identity, "getUserName", async (id) => ({ id, name: "Người nộp ảnh" }));
});
function employee(overrides = {}) {
  const e = { id: randomUUID(), branchId: randomUUID(), name: "Nhân viên", salaryType: "hourly", salary: "30000", ...overrides };
  people.set(e.id, e); return e;
}
function staff(e) { return { role: "staff", userId: randomUUID(), employeeId: e.id, branchId: e.branchId }; }
test("task listing skips deleted assignees and still returns valid tasks", async () => {
  const removed = employee();
  const active = employee();
  const oldTask = await service.createTask({ title: "Old task", assignedTo: removed.id }, admin);
  const activeTask = await service.createTask({ title: "Active task", assignedTo: active.id }, admin);
  people.delete(removed.id);

  const listed = await service.listTasks({ assignedTo: active.id }, admin);
  assert.ok(listed.some(task => task.id === activeTask.id));
  assert.deepEqual(await service.listTasks({ assignedTo: removed.id }, admin), []);
  assert.ok((await service.listTasks({}, admin)).some(task => task.id === activeTask.id));
  assert.ok(!(await service.listTasks({}, admin)).some(task => task.id === oldTask.id));
});
const wifi = { bssid: "AA:BB:CC:DD:EE:FF", ssid: "HRM" };
async function fixture(t, opts = {}) {
  let instant = Date.parse("2026-11-01T00:00:00+07:00");
  t.mock.method(Date, "now", () => instant);
  const e = employee(opts.employee);
  const template = await service.createTemplate({ templateCode: randomUUID(), name: "Ca", startTime: opts.start || "07:00", endTime: opts.end || "12:00" }, admin);
  const shift = await service.createShift({ employeeId: e.id, branchId: e.branchId, templateId: template.id, workDate: "2026-11-12" }, admin);
  await service.updateConfig({ gracePeriodMinutes: 0, checkoutWindowMinutes: 60, latePenaltyPct: 10, earlyLeavePenaltyPct: 10, earlyCheckinMinutes: 15, allowDoubleCheckin: false, doubleCheckinEarlyMinutes: 0, doubleCheckinLateMinutes: 0 }, admin);
  return { e, actor: staff(e), template, shift, setTime: (iso) => { instant = Date.parse(iso); } };
}
test("date/overnight boundaries and invalid dates", () => {
  assert.throws(() => clock.date("2026-02-30"), /Ngày/);
  assert.throws(() => clock.date("bad"), /Ngày/);
  const b = clock.bounds({ workDate: "2026-11-12", scheduledStart: "22:00", scheduledEnd: "06:00" });
  assert.equal((b.end - b.start) / 3600000, 8);
});
test("shift summary lists coworkers and counts assignments within the caller's branch", async (t) => {
  const f = await fixture(t);
  const colleague = employee({ branchId: f.e.branchId, name: "Cùng chi nhánh", phone: "0123456789" });
  const otherBranch = employee({ name: "Chi nhánh khác" });
  const cancelledEmployee = employee({ branchId: f.e.branchId });
  const assignment = { templateId: f.template.id, workDate: "2026-11-12" };
  await service.createShift({ ...assignment, employeeId: colleague.id, branchId: colleague.branchId }, admin);
  await service.createShift({ ...assignment, employeeId: otherBranch.id, branchId: otherBranch.branchId }, admin);
  const cancelled = await service.createShift({
    ...assignment, employeeId: cancelledEmployee.id, branchId: cancelledEmployee.branchId,
  }, admin);
  await service.updateShift(cancelled.id, { status: "đã hủy" }, admin);
  const summary = await service.listShiftSummary(f.actor);
  assert.deepEqual(summary.find((row) => row.templateId === f.template.id), {
    ...assignment, scheduledStart: "07:00", scheduledEnd: "12:00", staffCount: 2,
    staff: [{ id: f.e.id, name: f.e.name }, { id: colleague.id, name: colleague.name }],
  });
  await assert.rejects(service.listShiftSummary(f.actor, otherBranch.branchId), { status: 403 });
  const manager = { userId: randomUUID(), role: "manager", branchId: f.e.branchId };
  assert.deepEqual(await service.listShiftSummary(manager), summary);
  assert.deepEqual(await service.listShiftSummary(admin, f.e.branchId), summary);
  const all = await service.listShiftSummary(admin);
  assert.equal(all.find((row) => row.templateId === f.template.id).staffCount, 3);
  const personal = await service.listShifts({ employeeId: f.e.id }, f.actor);
  assert.deepEqual(personal.map((row) => row.id), [f.shift.id]);
});
test("concurrent duplicate assignment rejected; overlap rejected; adjacent ca permitted", async (t) => {
  const f = await fixture(t);
  const results = await Promise.allSettled([1, 2].map(() => service.createShift({ employeeId: f.e.id, branchId: f.e.branchId, templateId: f.template.id, workDate: "2026-11-13" }, admin)));
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(results.find((r) => r.status === "rejected").reason.status, 409);
  const overlap = await service.createTemplate({ templateCode: randomUUID(), name: "Trùng giờ", startTime: "11:00", endTime: "14:00" }, admin);
  await assert.rejects(service.createShift({ employeeId: f.e.id, branchId: f.e.branchId, templateId: overlap.id, workDate: "2026-11-12" }, admin), { status: 409 });
  const adjacent = await service.createTemplate({ templateCode: randomUUID(), name: "Liền ca", startTime: "12:00", endTime: "17:00" }, admin);
  assert.ok((await service.createShift({ employeeId: f.e.id, branchId: f.e.branchId, templateId: adjacent.id, workDate: "2026-11-12" }, admin)).id);
});
test("check-in checks Wi-Fi and employee identity before recording attendance", async (t) => {
  const f = await fixture(t); f.setTime("2026-11-12T07:00:00+07:00");
  await assert.rejects(service.checkin({ shiftId: f.shift.id, wifi: { bssid: "other" } }, f.actor), { status: 403 });
  await assert.rejects(service.checkin({ shiftId: f.shift.id, employeeId: randomUUID(), wifi }, f.actor), { status: 403 });
  assert.ok((await service.checkin({ shiftId: f.shift.id, wifi }, f.actor)).checkIn);
});

test("check-in too early rejected; late allowed and early checkout penalties sum against real hourly ca", async (t) => {
  const f = await fixture(t);
  f.setTime("2026-11-12T06:44:00+07:00");
  await assert.rejects(service.checkin({ shiftId: f.shift.id, wifi }, f.actor), /Chưa đến/);
  f.setTime("2026-11-12T07:01:00+07:00");
  assert.equal((await service.checkin({ shiftId: f.shift.id, wifi }, f.actor)).status, "late");
  await assert.rejects(service.checkin({ shiftId: f.shift.id, wifi }, f.actor), { status: 409 });
  let read = await service.listAttendance({ employeeId: f.e.id, month: "2026-11" }, f.actor);
  assert.equal(read[0].penaltyAmount, "0"); assert.equal(read[0].earnedSalary, "0");
  f.setTime("2026-11-12T11:01:00+07:00");
  const closed = await service.checkout({ shiftId: f.shift.id, wifi }, f.actor);
  assert.equal(closed.status, "late_early_leave"); assert.equal(closed.penaltyAmount, "24000");
  read = await service.listAttendance({ employeeId: f.e.id, month: "2026-11" }, f.actor);
  assert.equal(read[0].workedSeconds, 14400); assert.equal(read[0].earnedSalary, "120000");
});
test("checkout at deadline is blocked and old unclosed attendance does not block next ca", async (t) => {
  const f = await fixture(t);
  const template2 = await service.createTemplate({ templateCode: randomUUID(), name: "Sau", startTime: "13:00", endTime: "17:00" }, admin);
  const next = await service.createShift({ employeeId: f.e.id, branchId: f.e.branchId, templateId: template2.id, workDate: "2026-11-12" }, admin);
  f.setTime("2026-11-12T07:00:00+07:00"); await service.checkin({ shiftId: f.shift.id, wifi }, f.actor);
  f.setTime("2026-11-12T13:00:00+07:00");
  await assert.rejects(service.checkout({ shiftId: f.shift.id, wifi }, f.actor), /hết hạn/);
  assert.ok((await service.checkin({ shiftId: next.id, wifi }, f.actor)).checkIn);
  const rows = await service.listAttendance({ employeeId: f.e.id }, f.actor);
  assert.equal(rows.find((r) => r.shiftId === f.shift.id).checkOut, null);
  assert.equal(rows.find((r) => r.shiftId === f.shift.id).penaltyAmount, "0");
});
test("double attendance normalizes both join times and prevents duplicate writes", async (t) => {
  const f = await fixture(t);
  const template2 = await service.createTemplate({ templateCode: randomUUID(), name: "Trưa", startTime: "12:00", endTime: "17:00" }, admin);
  const next = await service.createShift({ employeeId: f.e.id, branchId: f.e.branchId, templateId: template2.id, workDate: "2026-11-12" }, admin);
  await service.updateConfig({ allowDoubleCheckin: true, doubleCheckinEarlyMinutes: 5, doubleCheckinLateMinutes: 5 }, admin);
  f.setTime("2026-11-12T07:00:00+07:00"); await service.checkin({ shiftId: f.shift.id, wifi }, f.actor);
  f.setTime("2026-11-12T11:58:00+07:00");
  const pair = await service.doubleAttendance({ shiftId: f.shift.id, nextShiftId: next.id, wifi }, f.actor);
  assert.equal(pair.previous.checkOut.toISOString(), "2026-11-12T05:00:00.000Z");
  assert.equal(pair.next.checkIn.toISOString(), pair.previous.checkOut.toISOString());
  assert.equal(pair.previous.penaltyAmount, "0"); assert.equal(pair.next.checkOut, null);
  await assert.rejects(service.doubleAttendance({ shiftId: f.shift.id, nextShiftId: next.id, wifi }, f.actor), { status: 409 });
  const list = await service.listAttendance({ employeeId: f.e.id }, f.actor);
  assert.equal(list.length, 2); assert.equal(list.find((r) => r.shiftId === next.id).earnedSalary, "0");
});
test("double attendance Postgres transaction rolls back previous checkout if next insert fails", async (t) => {
  const e = employee(); const previousId = randomUUID(), nextId = randomUUID();
  let store = {
    shift: [{ id: previousId, employeeId: e.id, workDate: new Date("2026-11-12"), scheduledStart: "07:00", scheduledEnd: "12:00", status: "đang làm" },
      { id: nextId, employeeId: e.id, workDate: new Date("2026-11-12"), scheduledStart: "12:00", scheduledEnd: "17:00", status: "đang làm" }],
    attendance: [{ id: randomUUID(), shiftId: previousId, employeeId: e.id, checkIn: new Date("2026-11-12T07:00:00+07:00"), checkOut: null }],
    attendanceConfig: [{ branchId: null, gracePeriodMinutes: 0, checkoutWindowMinutes: 60, allowDoubleCheckin: true, doubleCheckinEarlyMinutes: 5, doubleCheckinLateMinutes: 5, latePenaltyPct: 10, earlyLeavePenaltyPct: 10 }],
  };
  const fake = {};
  for (const model of Object.keys(store)) fake[model] = {
    findMany: async () => store[model], findUnique: async ({ where }) => store[model].find((r) => r.id === where.id),
    update: async ({ where, data }) => Object.assign(store[model].find((r) => r.id === where.id), data),
    create: async () => { throw new Error("insert failed"); },
  };
  let transactionOptions;
  fake.$transaction = async (fn, options) => { transactionOptions = options; const snapshot = structuredClone(store); try { return await fn(fake); } catch (error) { store = snapshot; throw error; } };
  t.mock.method(db, "getPrisma", () => fake); t.mock.method(Date, "now", () => Date.parse("2026-11-12T12:03:00+07:00"));
  await assert.rejects(service.doubleAttendance({ shiftId: previousId, nextShiftId: nextId, wifi }, staff(e)), /insert failed/);
  assert.equal(store.attendance[0].checkOut, null); assert.equal(store.attendance.length, 1); assert.equal(transactionOptions.isolationLevel, "Serializable");
});
test("zero-length attendance stays visible for review until corrected", async (t) => {
  const f = await fixture(t, { employee: { salaryType: "monthly", salary: "9100000", standardWorkDays: 26 } });
  f.setTime("2026-11-13T09:00:00+07:00");
  const same = "2026-11-12T09:00:00+07:00";
  const saved = await service.saveAttendance(f.shift.id, { checkIn: same, checkOut: same }, admin);
  assert.equal(saved.status, "needs_review");
  const shift = await service.getShiftById(f.shift.id, f.actor);
  assert.equal(shift.attendanceState, "completed");
  assert.equal(shift.attendance.status, "needs_review");
  const [entry] = await service.listAttendance({ employeeId: f.e.id }, f.actor);
  assert.equal(entry.complete, false);
  assert.equal(entry.workedSeconds, 0);
  assert.equal(entry.earnedSalary, "0");
  assert.equal(entry.penaltyAmount, "0");
  await service.saveAttendance(f.shift.id, {
    checkIn: "2026-11-12T07:00:00+07:00", checkOut: "2026-11-12T12:00:00+07:00",
  }, admin);
  const [corrected] = await service.listAttendance({ employeeId: f.e.id }, f.actor);
  assert.equal(corrected.status, "present");
  assert.equal(corrected.earnedSalary, "350000");
  assert.equal(corrected.complete, true);
});
test("overnight ca can checkout after midnight", async (t) => {
  const f = await fixture(t, { start: "22:00", end: "06:00" });
  f.setTime("2026-11-12T22:00:00+07:00"); await service.checkin({ shiftId: f.shift.id, wifi }, f.actor);
  f.setTime("2026-11-13T01:00:00+07:00");
  assert.ok((await service.listShifts({employeeId: f.e.id}, f.actor)).some((r) => r.id === f.shift.id));
  f.setTime("2026-11-13T06:00:00+07:00"); await service.checkout({ shiftId: f.shift.id, wifi }, f.actor);
  const attendance = (await service.listAttendance({ employeeId: f.e.id }, f.actor))[0];
  assert.equal(attendance.workedSeconds, 8 * 3600); assert.equal(attendance.penaltyAmount, "0");
});
test("manual admin times work after expiry, manager cannot cross branch, monthly wage recomputes current salary", async (t) => {
  const f = await fixture(t, { employee: { salaryType: "monthly", salary: "7800000", standardWorkDays: 26 } });
  f.setTime("2026-11-13T09:00:00+07:00");
  await assert.rejects(service.saveAttendance(f.shift.id, { checkIn: "2026-11-12T07:00:00+07:00", checkOut: "2026-11-12T12:00:00+07:00" }, { userId: randomUUID(), role: "manager", branchId: randomUUID() }), { status: 403 });
  await service.saveAttendance(f.shift.id, { checkIn: "2026-11-12T07:00:00+07:00", checkOut: "2026-11-12T12:00:00+07:00" }, admin);
  assert.equal((await service.listAttendance({ employeeId: f.e.id }, f.actor))[0].earnedSalary, "300000");
  f.e.salary = "10400000";
  assert.equal((await service.listAttendance({ employeeId: f.e.id }, f.actor))[0].earnedSalary, "400000");
});
test("common task shared completion only for assigned ca; personal task direct and isolated", async (t) => {
  const f = await fixture(t); const colleague = employee({ branchId: f.e.branchId }); const outsider = employee({ branchId: f.e.branchId });
  await service.createShift({ employeeId: colleague.id, branchId: colleague.branchId, templateId: f.template.id, workDate: "2026-11-12" }, admin);
  const shared = await service.createTask({ title: "Dọn chung", branchId: f.e.branchId, workDate: "2026-11-12", templateId: f.template.id, requirePhoto: true }, admin);
  await assert.rejects(service.updateTask(shared.id, { status: "done" }, f.actor), /minh chứng/);
  await assert.rejects(service.updateTask(shared.id, { status: "done", proofPhotoUrl: "http://image" }, staff(outsider)), { status: 403 });
  await service.updateTask(shared.id, { status: "done", proofPhotoUrl: "http://image" }, f.actor);
  assert.equal((await service.getTaskById(shared.id, staff(colleague))).status, "done");
  const special = await service.createTask({ title: "Đặc cách", branchId: f.e.branchId, workDate: "2026-11-12", templateId: f.template.id, requirePhoto: true }, admin);
  const bypassed = await service.updateTask(special.id, { status: "done" }, admin);
  assert.equal(bypassed.status, "done");
  assert.ok(!bypassed.proofPhotoUrl);
  const personal = await service.createTask({ title: "Riêng", assignedTo: f.e.id }, admin);
  assert.ok((await service.listTasks({}, f.actor)).some((r) => r.id === personal.id));
  assert.ok(!(await service.listTasks({ workDate: "2026-11-12" }, f.actor)).some((r) => r.id === personal.id));
  await assert.rejects(service.updateTask(personal.id, { status: "done" }, staff(colleague)), { status: 403 });
});
test("task deadlines preserve time and timezone across create, update and completion", async () => {
  const e = employee();
  const task = await service.createTask({ title: "Deadline", assignedTo: e.id, dueDate: "2026-11-15T17:30:00+07:00" }, admin);
  assert.equal(new Date(task.dueDate).toISOString(), "2026-11-15T10:30:00.000Z");
  const changed = await service.updateTask(task.id, { dueDate: "2026-11-16T18:45:00+07:00" }, admin);
  assert.equal(new Date(changed.dueDate).toISOString(), "2026-11-16T11:45:00.000Z");
  const done = await service.updateTask(task.id, { status: "done" }, staff(e));
  assert.equal(new Date(done.dueDate).toISOString(), "2026-11-16T11:45:00.000Z");
  await assert.rejects(service.createTask({ title: "Bad deadline", assignedTo: e.id, dueDate: "2026-11-15T17:30" }, admin), { status: 400 });
  const legacy = await service.createTask({ title: "Legacy date", assignedTo: e.id, dueDate: "2026-11-15" }, admin);
  assert.equal(new Date(legacy.dueDate).toISOString(), "2026-11-14T17:00:00.000Z");
});

test("photo submitter names resolve by user ID, deduplicate lookups and tolerate lookup failure", async (t) => {
  const e = employee(); const actor = staff(e);
  const tasks = await Promise.all([1, 2].map(() => service.createTask({ title: "Photo", assignedTo: e.id, requirePhoto: true }, admin)));
  for (const task of tasks) await service.updateTask(task.id, { proofPhotoUrl: "http://image", status: "done" }, actor);
  const lookup = t.mock.method(identity, "getUserName", async (id) => {
    assert.equal(id, actor.userId);
    assert.notEqual(id, e.id);
    return { id, name: "Tên người nộp" };
  });
  const listed = (await service.listTasks({ assignedTo: e.id }, admin));
  assert.equal(lookup.mock.callCount(), 1);
  assert.ok(listed.every((task) => task.photoSubmittedByName === "Tên người nộp"));
  assert.equal((await service.getTaskById(tasks[0].id, admin)).photoSubmittedByName, "Tên người nộp");
  const submittedAt = listed[0].photoSubmittedAt;
  const approved = await service.updateTask(tasks[0].id, { status: "done", proofPhotoUrl: "http://image" }, admin);
  assert.equal(approved.photoSubmittedBy, actor.userId);
  assert.equal(new Date(approved.photoSubmittedAt).getTime(), new Date(submittedAt).getTime());
  t.mock.method(identity, "getUserName", async () => { throw new Error("offline"); });
  assert.equal((await service.getTaskById(tasks[0].id, admin)).photoSubmittedByName, null);
});

test("configuration strict values, per-branch scope, no write for internal", async () => {
  await assert.rejects(service.updateConfig({ latePenaltyPct: 101 }, admin), { status: 400 });
  await assert.rejects(service.updateConfig({ latePenaltyAmount: 20000 }, admin), { status: 400 });
  await assert.rejects(service.updateConfig({ latePenaltyPct: 1 }, { internal: true }), { status: 403 });
  await assert.rejects(service.updateConfig({ latePenaltyPct: 1 }, { internal: true, role: "admin", userId: randomUUID() }), { status: 403 });
  // Staff/manager chỉ đọc được cấu hình; manager sửa chi nhánh mình, không sửa chi nhánh khác.
  await assert.rejects(service.updateConfig({ gracePeriodMinutes: 3 }, { userId: randomUUID(), role: "staff" }), { status: 403 });
  const branchA = randomUUID(); const branchB = randomUUID();
  const managerA = { userId: randomUUID(), role: "manager", branchId: branchA };
  await assert.rejects(service.updateConfig({ gracePeriodMinutes: 3 }, managerA, branchB), { status: 403 });
  await assert.rejects(service.getConfig(managerA, branchB), { status: 403 });
  assert.equal((await service.getConfig(managerA)).branchId, null);
  const savedA = await service.updateConfig({ gracePeriodMinutes: 7 }, managerA);
  assert.equal(savedA.branchId, branchA); assert.equal(savedA.gracePeriodMinutes, 7);
  // Admin: không truyền branchId -> row mặc định hệ thống; truyền branchId -> row riêng chi nhánh.
  assert.equal((await service.updateConfig({ gracePeriodMinutes: 2 }, admin, branchB)).branchId, branchB);
  assert.equal((await service.getConfig(managerA)).gracePeriodMinutes, 7);
  assert.equal((await service.getConfig({ userId: randomUUID(), role: "staff", branchId: branchB })).gracePeriodMinutes, 2);
  assert.equal((await service.getConfig(admin)).gracePeriodMinutes, 0);
  // Ca thuộc chi nhánh nào dùng cấu hình chi nhánh đó (kế thừa row mặc định khi chưa có row riêng).
  assert.equal((await service.getConfig(admin, branchA)).gracePeriodMinutes, 7);
});
// Q-B-01: getShiftById phải trả ca KÈM chấm công + trạng thái chấm công + trạng thái ca,
// để service khác (integration) kiểm được "ca đã chấm công chưa".
test("getShiftById trả kèm chấm công, trạng thái chấm công và trạng thái ca", async (t) => {
  const f = await fixture(t);
  const chua = await service.getShiftById(f.shift.id, f.actor);
  assert.equal(chua.attendance, null); assert.equal(chua.attendanceState, "not_started");
  assert.equal(chua.canCheckout, false); assert.equal(chua.status, "đang làm");
  f.setTime("2026-11-12T07:05:00+07:00");
  await service.checkin({ shiftId: f.shift.id, wifi }, f.actor);
  const da = await service.getShiftById(f.shift.id, f.actor);
  assert.ok(da.attendance); assert.ok(da.attendance.checkIn); assert.equal(da.attendance.checkOut, null);
  assert.equal(da.attendanceState, "working"); assert.equal(da.canCheckout, true);
  assert.equal(da.status, "đang làm");
});
// Q-B-02: ca đã hủy không được tính khi kiểm tra trùng => hủy ca xong phân lại được ca mẫu đó.
test("ca đã hủy không bị tính khi kiểm tra trùng: hủy xong được phân lại cùng ca mẫu", async (t) => {
  const f = await fixture(t);
  await service.updateShift(f.shift.id, { status: "đã hủy" }, admin);
  const again = await service.createShift({ employeeId: f.e.id, branchId: f.e.branchId, templateId: f.template.id, workDate: "2026-11-12" }, admin);
  assert.equal(again.status, "đang làm");
  // Ca đang hiệu lực thì vẫn chặn trùng như cũ.
  await assert.rejects(service.createShift({ employeeId: f.e.id, branchId: f.e.branchId, templateId: f.template.id, workDate: "2026-11-12" }, admin), { status: 409 });
});
// Q-B-03: nhân viên nghỉ việc không được phân ca/chấm công; admin vẫn xem và hủy được ca cũ.
test("nhân viên nghỉ việc bị chặn phân ca và chấm công, admin vẫn quản lý được ca cũ", async (t) => {
  const f = await fixture(t);
  f.e.status = "nghỉ việc";
  await assert.rejects(service.createShift({ employeeId: f.e.id, branchId: f.e.branchId, templateId: f.template.id, workDate: "2026-11-13" }, admin), { status: 403 });
  await assert.rejects(service.registerShift({ employeeId: f.e.id, templateId: f.template.id, registerDate: "2026-11-13" }, f.actor), { status: 403 });
  await assert.rejects(service.checkin({ shiftId: f.shift.id, wifi }, f.actor), { status: 403 });
  // Đọc lịch sử và thao tác dọn dẹp ca cũ vẫn được phép.
  assert.equal((await service.getShiftById(f.shift.id, admin)).id, f.shift.id);
  assert.equal((await service.listShifts({ employeeId: f.e.id }, admin)).length, 1);
  await service.updateShift(f.shift.id, { status: "đã hủy" }, admin);
});
// Q-B-06: giờ bắt đầu = giờ kết thúc là lỗi nhập liệu, không phải ca 24 giờ.
test("ca mẫu có giờ bắt đầu bằng giờ kết thúc bị từ chối; ca qua đêm vẫn hợp lệ", async () => {
  await assert.rejects(service.createTemplate({ templateCode: randomUUID(), name: "Trùng giờ", startTime: "08:00", endTime: "08:00" }, admin), { status: 400 });
  const overnight = await service.createTemplate({ templateCode: randomUUID(), name: "Qua đêm", startTime: "22:00", endTime: "06:00" }, admin);
  assert.ok(overnight.id);
  const tpl = await service.createTemplate({ templateCode: randomUUID(), name: "Ca", startTime: "07:00", endTime: "12:00" }, admin);
  await assert.rejects(service.updateTemplate(tpl.id, { endTime: "07:00" }, admin), { status: 400 });
  await assert.rejects(service.updateTemplate(tpl.id, { startTime: "12:00" }, admin), { status: 400 });
  assert.equal((await service.updateTemplate(tpl.id, { endTime: "11:00" }, admin)).endTime, "11:00");
});

test("requireWifi switch is enforced by backend for check-in and checkout", async (t) => {
  const f=await fixture(t);f.setTime("2026-11-12T07:00:00+07:00");
  await assert.rejects(service.checkin({shiftId:f.shift.id},f.actor),{status:403});
  await service.updateConfig({requireWifi:false},admin,f.e.branchId);
  assert.ok((await service.checkin({shiftId:f.shift.id},f.actor)).checkIn);
  f.setTime("2026-11-12T12:00:00+07:00");
  await service.updateConfig({requireWifi:true},admin,f.e.branchId);
  await assert.rejects(service.checkout({shiftId:f.shift.id,wifi:{bssid:"other"}},f.actor),{status:403});
  await assert.rejects(service.checkout({shiftId:f.shift.id},f.actor),{status:403});
  await service.updateConfig({requireWifi:false},admin,f.e.branchId);
  assert.ok((await service.checkout({shiftId:f.shift.id},f.actor)).checkOut);
});
