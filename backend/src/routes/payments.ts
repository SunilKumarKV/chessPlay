// @ts-nocheck
import express from "express";
import rateLimit from "express-rate-limit";
import auth from "../middleware/auth";
import Payment from "../models/Payment";
import Subscription from "../models/Subscription";
import Coupon from "../models/Coupon";
import User from "../models/User";
import { PLANS, normalizePlan, planConfig } from "../config/plans";
import razorpay from "../services/razorpayService";
import { queueEmailEvent } from "../services/emailEventService";
import { validateBody } from "../middleware/validate";
import logger from "../utils/safeLogger";
import { BillingError, changeSubscription, confirmRazorpayPayment, rejectLowerTier } from "../repositories/billingRepository";

const router = express.Router();

const paymentLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many payment attempts. Please slow down." },
});

const webhookLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many webhook attempts." },
});

const validateCreateOrder = validateBody({
  plan: { required: true, max: 40, pattern: /^[a-z_]+$/ },
  coupon: { max: 32, pattern: /^[A-Za-z0-9_-]*$/ },
});

const validateVerifyPayment = validateBody({
  razorpay_order_id: { max: 80, pattern: /^[A-Za-z0-9_:-]*$/ },
  orderId: { max: 80, pattern: /^[A-Za-z0-9_:-]*$/ },
  razorpay_payment_id: { max: 80, pattern: /^[A-Za-z0-9_:-]*$/ },
  paymentId: { max: 80, pattern: /^[A-Za-z0-9_:-]*$/ },
  razorpay_signature: { max: 128, pattern: /^[a-fA-F0-9]*$/ },
  signature: { max: 128, pattern: /^[a-fA-F0-9]*$/ },
});

function normalizeCoupon(code) {
  return String(code || "").trim().toUpperCase().replace(/[^A-Z0-9_-]/g, "").slice(0, 32);
}

async function couponDiscount(code, plan) {
  const normalized = normalizeCoupon(code);
  if (!normalized) return { code: "", discountPercent: 0, discountAmount: 0 };
  const coupon = await Coupon.findOne({ code: normalized, active: true });
  if (!coupon) return { code: normalized, discountPercent: 0, discountAmount: 0, invalid: true };
  if (coupon.expiresAt && new Date(coupon.expiresAt).getTime() < Date.now()) return { code: normalized, discountPercent: 0, discountAmount: 0, invalid: true };
  if (coupon.maxRedemptions && coupon.redeemedCount >= coupon.maxRedemptions) return { code: normalized, discountPercent: 0, discountAmount: 0, invalid: true };
  if (coupon.plans?.length && !coupon.plans.includes(plan)) return { code: normalized, discountPercent: 0, discountAmount: 0, invalid: true };
  return { code: normalized, discountPercent: coupon.discountPercent || 0, discountAmount: coupon.discountAmount || 0 };
}

function discountedAmount(baseAmount, coupon = {}) {
  const afterPercent = baseAmount * (1 - (coupon.discountPercent || 0) / 100);
  return Math.max(1, Math.round(afterPercent - (coupon.discountAmount || 0)));
}

function checkoutAvailable() {
  return razorpay.isConfigured() && Boolean(process.env.RAZORPAY_WEBHOOK_SECRET);
}

function billingFailure(res, error, fallback) {
  if (error instanceof BillingError) return res.status(error.status).json({ message: error.message });
  logger.error(fallback, error);
  return res.status(503).json({ message: fallback });
}

function capturedPayment(entity) {
  if (entity?.status !== "captured" || typeof entity.id !== "string" || !/^pay_[A-Za-z0-9]+$/.test(entity.id)
    || typeof entity.order_id !== "string" || !/^order_[A-Za-z0-9]+$/.test(entity.order_id)
    || !Number.isSafeInteger(entity.amount) || entity.amount <= 0 || typeof entity.currency !== "string") {
    return null;
  }
  return { id: entity.id, orderId: entity.order_id, amount: entity.amount, currency: entity.currency };
}

router.post("/create-order", auth, paymentLimiter, validateCreateOrder, async (req, res) => {
  try {
    if (!checkoutAvailable()) return res.status(503).json({ message: "Razorpay checkout is unavailable." });
    const plan = normalizePlan(req.body.plan);
    if (plan === "free") return res.status(400).json({ message: "Choose a paid plan." });
    const user = await User.findById(req.user.userId);
    if (!user) return res.status(404).json({ message: "User not found" });
    rejectLowerTier(user, plan);
    const config = planConfig(plan);
    const coupon = await couponDiscount(req.body.coupon, plan);
    if (coupon.invalid) return res.status(400).json({ message: "Coupon is not valid." });
    const amount = discountedAmount(config.amountInr, coupon);
    const receipt = `CP-${Date.now()}-${String(req.user.userId).slice(-6)}`;
    const order = await razorpay.createOrder({ amount, currency: "INR", receipt, notes: { plan, coupon: coupon.code } });
    await Payment.create({
      user: req.user.userId,
      provider: "razorpay",
      providerOrderId: order.id,
      webhookEventId: `order:${order.id}`,
      plan,
      amount,
      currency: "INR",
      status: "created",
      raw: { order, coupon },
    });
    res.status(201).json({
      order,
      keyId: razorpay.publicKey(),
      configured: true,
      message: "Razorpay order created.",
    });
  } catch (error) {
    return billingFailure(res, error, "Unable to create payment order.");
  }
});

router.post("/verify", auth, paymentLimiter, validateVerifyPayment, async (req, res) => {
  try {
    const orderId = String(req.body.razorpay_order_id || req.body.orderId || "");
    const paymentId = String(req.body.razorpay_payment_id || req.body.paymentId || "");
    const signature = String(req.body.razorpay_signature || req.body.signature || "");
    if (!razorpay.verifyPaymentSignature({ orderId, paymentId, signature })) {
      return res.status(400).json({ message: "Payment signature verification failed." });
    }
    const order = await Payment.findOne({ provider: "razorpay", providerOrderId: orderId, user: req.user.userId });
    if (!order) return res.status(404).json({ message: "Payment order not found." });
    const captured = capturedPayment(await razorpay.fetchPayment(paymentId));
    if (!captured || captured.id !== paymentId || captured.orderId !== orderId) {
      return res.status(409).json({ message: "Payment has not been captured for this order." });
    }
    const result = await confirmRazorpayPayment(captured, { userId: req.user.userId });
    return res.json({
      message: result.duplicate ? "Payment already verified." : "Payment verified and plan activated.",
      payment: result.payment,
    });
  } catch (error) {
    return billingFailure(res, error, "Unable to verify payment.");
  }
});

router.get("/history", auth, async (req, res) => {
  const payments = await Payment.find({ user: req.user.userId }).sort({ createdAt: -1 }).limit(50).select("-raw");
  const subscriptions = await Subscription.find({ user: req.user.userId }).sort({ createdAt: -1 }).limit(10);
  res.json({ payments, subscriptions });
});

router.post("/webhook", webhookLimiter, async (req, res) => {
  if (!process.env.RAZORPAY_WEBHOOK_SECRET) return res.status(503).json({ message: "Razorpay webhook is unavailable." });
  const rawBody = req.rawBody;
  if (!razorpay.verifyWebhookSignature(rawBody, req.get("x-razorpay-signature"))) {
    return res.status(401).json({ message: "Invalid webhook signature." });
  }
  let event;
  try {
    event = JSON.parse(rawBody.toString("utf8"));
  } catch {
    return res.status(400).json({ message: "Invalid webhook payload." });
  }
  if (event?.event !== "payment.captured") return res.json({ received: true, ignored: true });
  const eventId = req.get("x-razorpay-event-id");
  const payment = capturedPayment(event.payload?.payment?.entity);
  if (!eventId || eventId.length > 160 || !payment) return res.status(400).json({ message: "Invalid captured payment event." });
  try {
    const { duplicate } = await confirmRazorpayPayment(payment, { eventId });
    return res.json({ received: true, duplicate });
  } catch (error) {
    return billingFailure(res, error, "Webhook processing failed. Please retry.");
  }
});

router.post("/trial/start", auth, paymentLimiter, async (req, res) => {
  try {
    const subscription = await changeSubscription(req.user.userId, "trial");
    const user = await User.findById(req.user.userId).select("email");
    await queueEmailEvent("trial_expiring", {
      user: req.user.userId, email: user?.email || "",
      scheduledFor: new Date(Date.parse(subscription.trialEndsAt) - 86_400_000),
      payload: { plan: "pro", trialEndsAt: subscription.trialEndsAt },
    }).catch(() => {});
    return res.status(201).json({ message: "7-day Pro trial started.", subscription });
  } catch (error) {
    return billingFailure(res, error, "Unable to start trial.");
  }
});

router.post("/subscription/cancel", auth, paymentLimiter, async (req, res) => {
  try {
    const subscription = await changeSubscription(req.user.userId, "cancel");
    return res.json({ message: "Cancellation recorded. Access continues through any remaining paid period.", subscription });
  } catch (error) {
    return billingFailure(res, error, "Unable to cancel subscription.");
  }
});

router.post("/subscription/downgrade", auth, paymentLimiter, async (req, res) => {
  if (req.body?.plan && req.body.plan !== "free") {
    return res.status(400).json({ message: "Choose Free to end paid access, or purchase a paid plan." });
  }
  try {
    await changeSubscription(req.user.userId, "free");
    return res.json({ message: "Plan changed to Free.", plan: "free" });
  } catch (error) {
    return billingFailure(res, error, "Unable to change plan.");
  }
});

router.post("/coupon/validate", paymentLimiter, async (req, res) => {
  const plan = normalizePlan(req.body.plan);
  const result = await couponDiscount(req.body.coupon, plan);
  if (result.invalid) return res.status(404).json({ valid: false, message: "Coupon not valid." });
  const config = planConfig(plan);
  res.json({ valid: Boolean(result.discountPercent || result.discountAmount), ...result, originalAmount: config.amountInr, finalAmount: discountedAmount(config.amountInr, result) });
});

router.get("/plans", (_req, res) => {
  res.json({ plans: PLANS, razorpayConfigured: checkoutAvailable() });
});

export default router;
