type PlanAccount = {
  plan?: string;
  planStatus?: string;
  planExpiresAt?: string | Date | null;
  supporterExpiresAt?: string | Date | null;
  supporterPlan?: string;
  isPremium?: boolean;
  isSupporter?: boolean;
  adsDisabled?: boolean;
};

export function planExpired(user: PlanAccount, now = Date.now()) {
  const expiry = user.planExpiresAt ?? user.supporterExpiresAt;
  if (expiry == null) return false;
  const timestamp = new Date(expiry).getTime();
  return !Number.isFinite(timestamp) || timestamp <= now;
}

export function hasPlanAccess(user: PlanAccount, now = Date.now()) {
  if (planExpired(user, now) || ["expired", "revoked"].includes(user.planStatus || "")) return false;
  if (user.planStatus === "cancelled" && (user.planExpiresAt ?? user.supporterExpiresAt) == null) return false;
  return Boolean(user.isPremium || user.isSupporter || (user.plan && user.plan !== "free"));
}
