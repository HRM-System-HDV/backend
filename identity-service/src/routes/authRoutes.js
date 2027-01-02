"use strict";

const express = require("express");
const AuthController = require("../controllers/AuthController");
const { sessionMiddleware } = require("../middlewares/session");
const { internalOnly } = require("../middlewares/internalOnly");

const router = express.Router();

// Public routes
router.post("/login", AuthController.login);
router.post("/refresh", AuthController.refresh);
router.post("/logout", (req, res, next) => {
  // Access token hợp lệ vẫn xác định được thiết bị của ứng dụng mobile.
  sessionMiddleware(req, res, () => AuthController.logout(req, res, next));
});
router.post("/forgot-password", AuthController.forgotPassword);
router.post("/complete-password-reset", async (req, res, next) => {
  try {
    const data = await require("../services/AuthService").completePasswordReset(req.body);
    res.json({ data, message: "Đã đặt lại mật khẩu" });
  } catch (error) { next(error); }
});

// Chỉ service nội bộ gọi thẳng, không qua gateway.
router.post("/sync-employee", internalOnly, AuthController.syncEmployee);
router.get("/internal/admin-recipients", internalOnly, async (_req, res, next) => {
  try {
    const users = await require("../services/AuthService").listUsersUseCase({ role: "admin" });
    res.json({ data: users.filter(user => user.systemRole === "admin").map(user => user.id) });
  } catch (error) { next(error); }
});
router.get("/internal/users/:id/name", internalOnly, AuthController.getUserName);
router.post("/internal/employee-roles", internalOnly, async (req, res, next) => {
  try { res.json({ data: await require("../services/AuthService").getEmployeeRolesUseCase(req.body?.employeeIds) }); }
  catch (error) { next(error); }
});

// Protected routes (cần phiên đăng nhập)
router.get("/me", sessionMiddleware, AuthController.me);
router.get("/users", sessionMiddleware, AuthController.listUsers);
router.put("/users/:id", sessionMiddleware, AuthController.updateUser);

router.post("/change-password", sessionMiddleware, AuthController.changePassword);
router.post("/reset-password", sessionMiddleware, AuthController.resetPassword);
router.get("/devices", sessionMiddleware, AuthController.getDevices);
router.delete("/devices/:id", sessionMiddleware, AuthController.revokeDevice);

module.exports = router;
