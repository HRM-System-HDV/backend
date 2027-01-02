"use strict";

const express = require("express");
const SoapController = require("../controllers/SoapController");

const router = express.Router();

// GET /soap/payroll?wsdl — trả WSDL (chấp nhận ?wsdl / ?WSDL / ?WSDL=1)
router.get("/", (req, res) => {
  if (req.query && Object.keys(req.query).some((k) => k.toLowerCase() === "wsdl")) {
    return SoapController.sendWsdl(req, res);
  }
  return SoapController.sendFault(res, "Thiếu tham số ?wsdl", 400);
});

// POST /soap/payroll — nhận PayoutRequest XML, trả PayoutResponse XML
router.post("/", SoapController.handlePayout);

module.exports = router;
