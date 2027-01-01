"use strict";

const { randomUUID } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const path = require("node:path");

async function withAdmin(connection, operation) {
  const address = new URL(connection);
  if (!["localhost", "127.0.0.1", "[::1]"].includes(address.hostname) ||
      !["postgresql:", "postgres:"].includes(address.protocol) || address.search) {
    throw new Error("HRM_FLOW_POSTGRES_URL phải trỏ tới PostgreSQL cục bộ, không có tham số truy vấn.");
  }
  const { PrismaClient } = require("../../identity-service/node_modules/@prisma/client");
  const admin = new PrismaClient({ datasources: { db: { url: connection } } });
  try {
    await operation(admin, address);
  } finally {
    await admin.$disconnect();
  }
}

async function createTestDatabases(services, databases, connection) {
  await withAdmin(connection, async (admin, address) => {
    for (const service of services) {
      const name = "hrm_flow_" + randomUUID().replaceAll("-", "");
      await admin.$executeRawUnsafe('CREATE DATABASE "' + name + '"');
      address.pathname = "/" + name;
      databases.set(service, address.href);
      const cwd = path.resolve(__dirname, "../..", service);
      const cli = path.join(cwd, "node_modules/prisma/build/index.js");
      execFileSync(process.execPath, [cli, "migrate", "deploy"], {
        cwd, windowsHide: true, env: { ...process.env, DATABASE_URL: address.href },
      });
      console.log(service + ": PostgreSQL, migrations OK");
    }
  });
}

async function dropTestDatabases(databases, connection) {
  await withAdmin(connection, async admin => {
    for (const url of databases.values()) {
      const name = new URL(url).pathname.slice(1);
      if (!/^hrm_flow_[a-f0-9]{32}$/.test(name)) throw new Error("Tên DB thử không hợp lệ");
      await admin.$executeRawUnsafe('DROP DATABASE "' + name + '"');
    }
  });
}

module.exports = { createTestDatabases, dropTestDatabases };
