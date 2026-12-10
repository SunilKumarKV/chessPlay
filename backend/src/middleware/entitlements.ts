// @ts-nocheck
import User from "../models/User";
import { entitlementsForPlan, getPlanLimits, normalizePlan } from "../config/plans";

import { hasPlanAccess, planExpired } from "../services/planAccess";

async function getUserEntitlements(userId) {
  const user = await User.findById(userId).select("plan supporterPlan planStatus isPremium isSupporter entitlements planExpiresAt supporterExpiresAt");
  if (!user) return { plan: "free", entitlements: {}, limits: getPlanLimits("free") };
  const active = hasPlanAccess(user);
  const plan = getUserPlan(user);
  return {
    plan,
    entitlements: active ? entitlementsForPlan(plan, user.entitlements) : {},
    limits: getPlanLimits(plan),
    planStatus: planExpired(user) ? "expired" : user.planStatus || "active",
    planExpiresAt: user.planExpiresAt ?? user.supporterExpiresAt ?? null,
    isPremium: active,
  };
}

function getUserPlan(user) {
  if (!user || !hasPlanAccess(user)) return "free";
  return normalizePlan(user.plan === "free" ? user.supporterPlan : user.plan || user.supporterPlan);
}

function requirePlan(allowedPlans = []) {
  const allowed = new Set(allowedPlans.map(normalizePlan));
  return async (req, res, next) => {
    try {
      const state = await getUserEntitlements(req.user?.userId);
      if (!allowed.has(state.plan)) {
        return res.status(402).json({ message: "Upgrade required for this feature.", plan: state.plan });
      }
      req.entitlements = state;
      return next();
    } catch {
      return res.status(500).json({ message: "Unable to verify plan access." });
    }
  };
}

function hasFeature(feature) {
  return async (req, res, next) => {
    try {
      const state = req.entitlements || await getUserEntitlements(req.user?.userId);
      if (!state.entitlements?.[feature]) {
        return res.status(402).json({ message: "Premium feature required.", feature });
      }
      req.entitlements = state;
      return next();
    } catch {
      return res.status(500).json({ message: "Unable to verify feature access." });
    }
  };
}

const requireFeature = hasFeature;

export { getPlanLimits,
  getUserPlan,
  getUserEntitlements,
  hasFeature,
  requireFeature,
  requirePlan, };
