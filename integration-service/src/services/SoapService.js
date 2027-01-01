"use strict";

const { SaxesParser } = require("saxes");

const SOAP_NS = "http://schemas.xmlsoap.org/soap/envelope/";
const PAYROLL_NS = "http://hrm.company.com/payroll";
const FIELDS = ["idempotencyKey", "debitAccount", "content", "totalAmount", "beneficiaryCount"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function escapeXml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

// SOAP 1.1 document/literal. Chỉ phần tử gốc trong Body dùng namespace của Payroll.
function readEnvelope(xml) {
  const parser = new SaxesParser({ xmlns: true });
  const stack = [];
  let root;
  parser.on("doctype", () => { throw new Error("DTD"); });
  parser.on("opentag", ({ uri, local, attributes }) => {
    if (stack.length >= 4 || Object.values(attributes).some(a => a.uri !== "http://www.w3.org/2000/xmlns/")) {
      throw new Error("Unexpected XML structure");
    }
    const node = { uri, local, children: [], text: "" };
    if (stack.length) stack.at(-1).children.push(node);
    else root = node;
    stack.push(node);
  });
  parser.on("closetag", () => stack.pop());
  function appendText(value) {
    if (stack.length === 4) stack.at(-1).text += value;
    else if (value.trim()) throw new Error("Unexpected XML text");
  }
  parser.on("text", appendText);
  parser.on("cdata", appendText);
  parser.write(xml).close();
  return root;
}

function parsePayoutRequest(xml) {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) return { error: "SOAP không được chứa DTD hoặc thực thể ngoài" };
  let envelope;
  try {
    envelope = readEnvelope(xml);
  } catch {
    return { error: "Cấu trúc XML không hợp lệ" };
  }
  if (envelope?.uri !== SOAP_NS || envelope.local !== "Envelope") {
    return { error: "Cần Envelope của SOAP 1.1" };
  }
  const parts = envelope.children;
  const header = parts[0];
  if (header?.uri === SOAP_NS && header.local === "Header" && !header.children.length) parts.shift();
  const [body] = parts;
  if (parts.length !== 1 || body.uri !== SOAP_NS || body.local !== "Body" || body.children.length !== 1) {
    return { error: "Body phải chứa đúng một PayoutRequest" };
  }
  const [request] = body.children;
  if (request.uri !== PAYROLL_NS || request.local !== "PayoutRequest") {
    return { error: "PayoutRequest sai tên hoặc namespace theo WSDL" };
  }

  // xsd:sequence áp dụng cho các trường cục bộ. Chỉ payslipId được phép lặp.
  const fields = request.children;
  const data = { payslipIds: [] };
  for (const [i, field] of fields.entries()) {
    const name = FIELDS[i] || "payslipId";
    if (field.uri || field.local !== name || !field.text.trim()) {
      return { error: "Thiếu hoặc sai thứ tự trường bắt buộc: " + name };
    }
    if (name === "payslipId") data.payslipIds.push(field.text.trim());
    else data[name] = field.text.trim();
  }
  if (!data.payslipIds.length || data.payslipIds.some(id => !UUID.test(id))) {
    return { error: "Cần danh sách payslipId UUID đã xác nhận" };
  }
  if (data.totalAmount.startsWith("-")) return { error: "Tổng tiền chi không được âm" };
  if (!/^\d{1,15}$/.test(data.totalAmount)) return { error: "Tổng tiền chi phải là số nguyên VNĐ tối đa 15 chữ số" };
  const count = Number(data.beneficiaryCount);
  if (!/^\+?\d+$/.test(data.beneficiaryCount) || count < 1 || count > 2147483647) {
    return { error: "Số người hưởng phải là số nguyên dương kiểu xsd:int" };
  }
  data.beneficiaryCount = count;
  return { data };
}

function buildPayoutResponse({ transactionId, bankReference, status }) {
  return `<?xml version="1.0" encoding="UTF-8"?>` +
    `<soap:Envelope xmlns:soap="${SOAP_NS}">` +
    `<soap:Body><tns:PayoutResponse xmlns:tns="${PAYROLL_NS}">` +
    `<transactionId>${escapeXml(transactionId)}</transactionId>` +
    `<bankReference>${escapeXml(bankReference)}</bankReference>` +
    `<status>${escapeXml(status || "success")}</status>` +
    `</tns:PayoutResponse></soap:Body></soap:Envelope>`;
}

function buildSoapFault(message, status = 400) {
  const code = status >= 500 ? "soap:Server" : "soap:Client";
  return `<?xml version="1.0" encoding="UTF-8"?>` +
    `<soap:Envelope xmlns:soap="${SOAP_NS}">` +
    `<soap:Body><soap:Fault>` +
    `<faultcode>${code}</faultcode>` +
    `<faultstring>${escapeXml(message || "Lỗi hệ thống")}</faultstring>` +
    `</soap:Fault></soap:Body></soap:Envelope>`;
}

function buildWsdl(serviceUrl) {
  const base = serviceUrl || "http://localhost:4005/soap/payroll";
  return `<?xml version="1.0" encoding="UTF-8"?>` +
    `<definitions name="PayrollService" targetNamespace="${PAYROLL_NS}"` +
    ` xmlns="http://schemas.xmlsoap.org/wsdl/"` +
    ` xmlns:soap="http://schemas.xmlsoap.org/wsdl/soap/"` +
    ` xmlns:tns="${PAYROLL_NS}"` +
    ` xmlns:xsd="http://www.w3.org/2001/XMLSchema">` +
    `<types><xsd:schema xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:tns="${PAYROLL_NS}" elementFormDefault="unqualified" targetNamespace="${PAYROLL_NS}">` +
    `<xsd:simpleType name="RequiredText"><xsd:restriction base="xsd:string"><xsd:pattern value="[\\s\\S]*\\S[\\s\\S]*"/></xsd:restriction></xsd:simpleType>` +
    `<xsd:simpleType name="PayslipId"><xsd:restriction base="xsd:token">` +
    `<xsd:pattern value="[0-9A-Fa-f]{8}(-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12}"/>` +
    `</xsd:restriction></xsd:simpleType>` +
    `<xsd:element name="PayoutRequest"><xsd:complexType><xsd:sequence>` +
    `<xsd:element name="idempotencyKey" type="tns:RequiredText"/>` +
    `<xsd:element name="debitAccount" type="tns:RequiredText"/>` +
    `<xsd:element name="content" type="tns:RequiredText"/>` +
    `<xsd:element name="totalAmount"><xsd:simpleType><xsd:restriction base="xsd:decimal"><xsd:pattern value="[0-9]{1,15}"/></xsd:restriction></xsd:simpleType></xsd:element>` +
    `<xsd:element name="beneficiaryCount"><xsd:simpleType><xsd:restriction base="xsd:int"><xsd:minInclusive value="1"/></xsd:restriction></xsd:simpleType></xsd:element>` +
    `<xsd:element name="payslipId" type="tns:PayslipId" minOccurs="1" maxOccurs="unbounded"/>` +
    `</xsd:sequence></xsd:complexType></xsd:element>` +
    `<xsd:element name="PayoutResponse"><xsd:complexType><xsd:sequence>` +
    `<xsd:element name="transactionId" type="xsd:string"/>` +
    `<xsd:element name="bankReference" type="xsd:string"/>` +
    `<xsd:element name="status" type="xsd:string"/>` +
    `</xsd:sequence></xsd:complexType></xsd:element>` +
    `</xsd:schema></types>` +
    `<message name="PayoutRequestMessage"><part name="parameters" element="tns:PayoutRequest"/></message>` +
    `<message name="PayoutResponseMessage"><part name="parameters" element="tns:PayoutResponse"/></message>` +
    `<portType name="PayrollPortType"><operation name="CreatePayout">` +
    `<input message="tns:PayoutRequestMessage"/><output message="tns:PayoutResponseMessage"/>` +
    `</operation></portType>` +
    `<binding name="PayrollBinding" type="tns:PayrollPortType">` +
    `<soap:binding style="document" transport="http://schemas.xmlsoap.org/soap/http"/>` +
    `<operation name="CreatePayout"><soap:operation soapAction="CreatePayout"/>` +
    `<input><soap:body use="literal"/></input><output><soap:body use="literal"/></output>` +
    `</operation></binding>` +
    `<service name="PayrollService"><port name="PayrollPort" binding="tns:PayrollBinding">` +
    `<soap:address location="${escapeXml(base)}"/>` +
    `</port></service></definitions>`;
}

module.exports = {
  escapeXml,
  parsePayoutRequest,
  buildPayoutResponse,
  buildSoapFault,
  buildWsdl,
};
