"use strict";

require("dotenv").config();
const app = require("./src/app");
const config = require("./src/config");
const database = require("./src/config/database");
const { recoverPendingSwaps } = require("./src/services/IntegrationService");

async function reconcileSwaps() {
  try { await recoverPendingSwaps(); }
  catch (err) { console.warn("Lỗi đối soát đơn đổi ca:", err.message); }
  finally { setTimeout(reconcileSwaps, 30000).unref(); }
}

async function startServer() {
  try {
    await database.connect();
    await require("node:fs/promises").mkdir(config.storageDir, { recursive: true });
    if (require.main === module) {
      void reconcileSwaps();
      app.listen(config.port, () => {
        console.log(`[${config.serviceName}] running at http://localhost:${config.port}`);
      });
    }
  } catch (error) {
    console.error(`[${config.serviceName}] Failed to start:`, error);
    process.exit(1);
  }
}

if (require.main === module) startServer();

module.exports = app;
