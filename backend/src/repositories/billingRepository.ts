import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "../config/prisma";
import { normalizePlan, planConfig } from "../config/plans";
import { hasPlanAccess } from "../services/planAccess";

type Tx = Prisma.TransactionClient;
type Data = Prisma.JsonObject;
type Row = { id: string; data: Data };

export class BillingError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

function lockDocument(tx: Tx, collection: string, id: string) {
  return tx.$queryRaw<Row[]>`
    SELECT id, data FROM document_records WHERE collection = ${collection} AND id = ${id} FOR UPDATE
  `.then(([row]) => row);
}

async function save(tx: Tx, row: Row, patch: Prisma.InputJsonObject) {
  const data = { ...row.data, ...patch };
  await tx.documentRecord.update({ where: { id: row.id }, data: { data } });
  return data;
}

function create(tx: Tx, collection: string, data: Prisma.InputJsonObject, id?: string) {
  return tx.documentRecord.create({ data: { id, collection, data } });
}

function publicDocument(id: string, data: Record<string, unknown>, createdAt?: Date) {
  return { ...data, id, _id: id, ...(createdAt ? { createdAt } : {}) };
}

const planRank: Record<string, number> = { free: 0, pro: 1, premium: 2, lifetime: 3 };
const dayMs = 86_400_000;

export function rejectLowerTier(account: Data, plan: string) {
  if (hasPlanAccess(account) && planRank[normalizePlan(account.plan)] > planRank[normalizePlan(plan)]) {
    throw new BillingError(409, "A higher plan is already active. Contact support before changing plans.");
  }
}

async function grantPlan(tx: Tx, user: Row, plan: string, days: number, entitlements: Prisma.InputJsonObject, source: {
  provider: string; id: string;
}) {
  rejectLowerTier(user.data, plan);
  const now = Date.now();
  const previousExpiry = Date.parse(String(user.data.planExpiresAt ?? user.data.supporterExpiresAt ?? ""));
  const active = hasPlanAccess(user.data, now);
  const sameTier = normalizePlan(user.data.plan) === normalizePlan(plan);
  const starts = new Date(now).toISOString();
  const base = active && sameTier && previousExpiry > now ? previousExpiry : now;
  const end = Math.max(base + days * dayMs, active && previousExpiry > now ? previousExpiry : now);
  const expires = new Date(end).toISOString();

  const updated = await save(tx, user, {
    plan,
    planStatus: "active",
    planStartedAt: starts,
    planExpiresAt: expires,
    isSupporter: true,
    isPremium: true,
    supporterSince: user.data.supporterSince || starts,
    supporterPlan: plan,
    supporterExpiresAt: expires,
    adsDisabled: Boolean(entitlements.noAds),
    entitlements,
  });
  await create(tx, "Subscription", {
    user: user.id, plan, status: "active", provider: source.provider, billingSourceId: source.id,
    currentPeriodStart: starts, currentPeriodEnd: expires,
  });
  return { expires, user: updated };
}

export async function submitProof(data: Prisma.InputJsonObject & { user: string; utr: string; plan: string }) {
  return prisma.$transaction(async (tx) => {
    // The same reference can arrive from different accounts at the same time.
    await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext('chessplay:payment-proof'), hashtext(${data.utr}))`;
    const user = await lockDocument(tx, "User", data.user);
    if (!user) throw new BillingError(404, "User not found");
    const duplicate = await tx.documentRecord.findFirst({
      where: {
        collection: "SupporterRequest",
        OR: [
          { data: { path: ["utr"], equals: data.utr } },
          { AND: [
            { data: { path: ["user"], equals: data.user } },
            { data: { path: ["status"], equals: "pending" } },
          ] },
        ],
      },
    });
    if (duplicate) {
      const recorded = duplicate.data as Data;
      if (recorded.user === data.user && recorded.utr === data.utr && recorded.plan === data.plan
        && recorded.paymentMethod === data.paymentMethod && recorded.amount === data.amount) {
        return { request: publicDocument(duplicate.id, recorded, duplicate.createdAt), created: false };
      }
      throw new BillingError(409, "This reference was submitted or you already have a pending request.");
    }
    rejectLowerTier(user.data, data.plan);
    const request = await create(tx, "SupporterRequest", { ...data, status: "pending" });
    return { request: publicDocument(request.id, request.data as Data, request.createdAt), created: true };
  });
}

async function rewardReferral(tx: Tx, userId: string, plan: string) {
  const [referral] = await tx.$queryRaw<Row[]>`
    SELECT id, data FROM document_records
      WHERE collection = 'Referral'
      AND data->>'referred' = ${userId}
      AND data->>'status' IN ('joined', 'upgraded')
      ORDER BY id LIMIT 1 FOR UPDATE
  `;
  if (!referral || typeof referral.data.referrer !== "string" || referral.data.referrer === userId) return;
  const referrer = await lockDocument(tx, "User", referral.data.referrer);
  if (!referrer || referrer.data.deletedAt) return;
  const rewardCoins = plan === "pro" ? 500 : 150;
  await save(tx, referrer, { coins: Number(referrer.data.coins || 0) + rewardCoins });
  await save(tx, referral, { status: "rewarded", coinsEarned: rewardCoins, rewardReason: `${plan} upgrade` });
}

export function reviewProof(id: string, actor: string, configFor: (plan: string) => {
  days: number; entitlements: Prisma.InputJsonObject;
} | undefined, rejectionReason?: string) {
  return prisma.$transaction(async (tx) => {
    const request = await lockDocument(tx, "SupporterRequest", id);
    if (!request) throw new BillingError(404, "Supporter request not found");
    const targetStatus = rejectionReason ? "rejected" : "approved";
    const user = await lockDocument(tx, "User", String(request.data.user));
    if (!user || user.data.deletedAt) throw new BillingError(404, "User not found");
    if (request.data.status === targetStatus) {
      return { request: publicDocument(id, request.data), user: user.data, changed: false };
    }
    if (request.data.status !== "pending") throw new BillingError(409, "Request is already reviewed");

    const plan = String(request.data.plan);
    const review = { status: targetStatus, reviewedBy: actor, reviewedAt: new Date().toISOString() };
    const configured = configFor(plan);
    const { grantDays, grantEntitlements } = request.data;
    const config = configured && typeof grantDays === "number" && grantDays > 0
      && grantEntitlements && typeof grantEntitlements === "object" && !Array.isArray(grantEntitlements)
      ? { days: grantDays, entitlements: grantEntitlements }
      : configured;
    if (!rejectionReason && !config) throw new BillingError(409, "This plan is no longer available");
    const grant = rejectionReason ? null : await grantPlan(tx, user, plan, config!.days, config!.entitlements, {
      provider: "manual", id,
    });
    if (grant) await rewardReferral(tx, user.id, plan);
    const reviewed = await save(tx, request, {
      ...review, ...(grant ? { expiresAt: grant.expires } : { rejectionReason }),
    });
    await create(tx, "AdminAuditLog", {
      actor, action: `payment_request_${targetStatus}`, targetType: "SupporterRequest", targetId: id,
      details: { plan, ...(rejectionReason ? { reason: rejectionReason } : {}) },
    });
    return { request: publicDocument(id, reviewed), user: grant?.user ?? user.data, changed: true };
  });
}

export function confirmRazorpayPayment(payment: {
  id: string; orderId: string; amount: number; currency: string;
}, options: { userId?: string; eventId?: string } = {}) {
  return prisma.$transaction(async (tx) => {
    const [order] = await tx.$queryRaw<Row[]>`
      SELECT id, data FROM document_records
        WHERE collection = 'Payment' AND data->>'provider' = 'razorpay'
        AND data->>'providerOrderId' = ${payment.orderId}
        ORDER BY id LIMIT 1 FOR UPDATE
    `;
    if (!order || (options.userId && order.data.user !== options.userId)) {
      throw new BillingError(options.eventId ? 503 : 404, "Payment order not found");
    }
    if (order.data.currency !== payment.currency || Math.round(Number(order.data.amount) * 100) !== payment.amount) {
      throw new BillingError(409, "Captured amount or currency does not match the order");
    }
    const eventRecordId = options.eventId
      ? `razorpay_event_${createHash("sha256").update(options.eventId).digest("hex")}`
      : null;
    if (eventRecordId) {
      const event = await tx.documentRecord.findUnique({ where: { id: eventRecordId } });
      if (event) {
        const existing = event.data as Data;
        if (existing.orderId !== payment.orderId || existing.paymentId !== payment.id) {
          throw new BillingError(409, "Event reference does not match the payment");
        }
        const { raw, ...visible } = order.data;
        return { duplicate: true, payment: publicDocument(order.id, visible) };
      }
    }

    const alreadyPaid = order.data.status === "paid";
    if (alreadyPaid && order.data.providerPaymentId !== payment.id) {
      throw new BillingError(409, "This order already has a different payment");
    }
    if (!alreadyPaid && order.data.status !== "created") throw new BillingError(409, "Order cannot be confirmed");

    let data = order.data;
    if (!alreadyPaid) {
      const user = await lockDocument(tx, "User", String(order.data.user));
      if (!user || user.data.deletedAt) throw new BillingError(409, "Payment account is unavailable");
      const plan = normalizePlan(order.data.plan);
      if (plan === "free") throw new BillingError(409, "Order has no paid plan");
      const config = planConfig(plan);
      await grantPlan(tx, user, plan, config.durationDays, config.entitlements, { provider: "razorpay", id: order.id });

      const raw = order.data.raw as { coupon?: { code?: string } } | undefined;
      if (raw?.coupon?.code) {
        const [coupon] = await tx.$queryRaw<Row[]>`
          SELECT id, data FROM document_records WHERE collection = 'Coupon'
            AND data->>'code' = ${raw.coupon.code} ORDER BY id LIMIT 1 FOR UPDATE
        `;
        if (coupon) await save(tx, coupon, { redeemedCount: Number(coupon.data.redeemedCount || 0) + 1 });
      }
      data = await save(tx, order, { providerPaymentId: payment.id, status: "paid" }) as Data;
      await create(tx, "EmailEvent", {
        user: user.id, email: user.data.email ?? "", type: "payment_success", status: "queued",
        scheduledFor: new Date().toISOString(), payload: { plan, amount: order.data.amount, currency: payment.currency },
      });
    }

    if (eventRecordId) {
      await create(tx, "WebhookEvent", {
        provider: "razorpay", eventId: options.eventId!, eventType: "payment.captured",
        orderId: payment.orderId, paymentId: payment.id, status: "processed",
      }, eventRecordId);
    }
    const { raw, ...visible } = data;
    return { duplicate: alreadyPaid, payment: publicDocument(order.id, visible) };
  });
}

export function changeSubscription(userId: string, action: "cancel" | "free" | "trial") {
  return prisma.$transaction(async (tx) => {
    const user = await lockDocument(tx, "User", userId);
    if (!user) throw new BillingError(404, "User not found");
    const now = new Date().toISOString();
    if (action === "trial") {
      if (user.data.trialUsed || hasPlanAccess(user.data)) throw new BillingError(409, "Trial is unavailable for this account");
      const legacyTrial = await tx.documentRecord.findFirst({ where: { collection: "Subscription", AND: [
        { data: { path: ["user"], equals: userId } },
        { data: { path: ["trialEndsAt"], not: Prisma.AnyNull } },
      ] } });
      if (legacyTrial) throw new BillingError(409, "Trial already used");
      const grant = await grantPlan(tx, user, "pro", 7, planConfig("pro").entitlements, { provider: "manual", id: `trial:${userId}` });
      const trial = await tx.documentRecord.findFirstOrThrow({ where: {
        collection: "Subscription", data: { path: ["billingSourceId"], equals: `trial:${userId}` },
      } });
      const subscription = await save(tx, { id: trial.id, data: trial.data as Data }, { status: "trialing", trialEndsAt: grant.expires });
      await tx.documentRecord.update({ where: { id: user.id }, data: { data: {
        ...grant.user, planStatus: "trialing", trialUsed: true, trialUsedAt: now,
      } } });
      return publicDocument(trial.id, subscription, trial.createdAt);
    }

    if (action === "cancel" && !hasPlanAccess(user.data)) return null;
    const subscriptions = await tx.documentRecord.findMany({
      where: { collection: "Subscription", AND: [
        { data: { path: ["user"], equals: userId } },
        { OR: ["active", "trialing", "pending"].map((status) => ({ data: { path: ["status"], equals: status } })) },
      ] },
      orderBy: { createdAt: "desc" },
    });
    const patch = { status: "cancelled", cancelledAt: now, cancelAtPeriodEnd: action === "cancel" };
    for (const subscription of subscriptions) {
      await save(tx, { id: subscription.id, data: subscription.data as Data }, patch);
    }
    const expires = user.data.planExpiresAt ?? user.data.supporterExpiresAt ?? null;
    if (action === "cancel" && expires) {
      await save(tx, user, { planStatus: "cancelled" });
    } else {
      await save(tx, user, {
        plan: "free", planStatus: action === "cancel" ? "cancelled" : "active",
        planExpiresAt: null, isPremium: false, isSupporter: false, supporterPlan: "none",
        supporterExpiresAt: null, adsDisabled: false, entitlements: {},
      });
    }
    const latest = subscriptions[0];
    return latest ? publicDocument(latest.id, { ...(latest.data as Data), ...patch }, latest.createdAt) : null;
  });
}
