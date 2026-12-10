// @ts-nocheck
import crypto from "crypto";

function isConfigured() {
  return Boolean(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET);
}

function publicKey() {
  return process.env.RAZORPAY_KEY_ID || "";
}

function authHeader() {
  return `Basic ${Buffer.from(`${process.env.RAZORPAY_KEY_ID}:${process.env.RAZORPAY_KEY_SECRET}`).toString("base64")}`;
}

function signatureMatches(secret, message, signature) {
  if (!secret || typeof signature !== "string" || !/^[a-f0-9]{64}$/i.test(signature)) return false;
  const expected = crypto.createHmac("sha256", secret).update(message).digest();
  return crypto.timingSafeEqual(expected, Buffer.from(signature, "hex"));
}

async function createOrder({ amount, currency = "INR", receipt, notes = {} }) {
  const paiseAmount = Math.round(Number(amount) * 100);
  if (!Number.isFinite(paiseAmount) || paiseAmount <= 0) {
    throw new Error("Invalid order amount");
  }

  if (!isConfigured()) throw new Error("Razorpay is not configured");
  const response = await fetch("https://api.razorpay.com/v1/orders", {
    method: "POST",
    headers: {
      Authorization: authHeader(),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ amount: paiseAmount, currency, receipt, notes }),
    signal: AbortSignal.timeout(8000),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error?.description || "Unable to create Razorpay order");
  return { ...data, configured: true };
}

async function fetchPayment(id) {
  if (!isConfigured()) throw new Error("Razorpay is not configured");
  const response = await fetch(`https://api.razorpay.com/v1/payments/${encodeURIComponent(id)}`, {
    headers: { Authorization: authHeader() },
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error("Razorpay payment lookup failed");
  return response.json();
}

function verifyPaymentSignature({ orderId, paymentId, signature }) {
  return signatureMatches(process.env.RAZORPAY_KEY_SECRET, `${orderId}|${paymentId}`, signature);
}

function verifyWebhookSignature(rawBody, signature) {
  return Buffer.isBuffer(rawBody) && signatureMatches(process.env.RAZORPAY_WEBHOOK_SECRET, rawBody, signature);
}

export default { createOrder, fetchPayment, isConfigured, publicKey, verifyPaymentSignature, verifyWebhookSignature };
export { createOrder, isConfigured, publicKey, verifyPaymentSignature, verifyWebhookSignature };
