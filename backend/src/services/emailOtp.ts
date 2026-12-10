import bcrypt from "bcryptjs";
import { mutateUser } from "../lib/prismaDocumentModel";
import { prisma } from "../lib/prisma";
import { sendSecurityEmail } from "../utils/email";
import { generateOtp, hashOtp } from "../utils/otp";

type Purpose = "email-verification" | "password-reset";
const cooldownMs = 60_000;
const lifetimeMs = 10 * 60_000;
const maxAttempts = 5;

const fields = {
  "email-verification": {
    hash: "emailVerificationTokenHash",
    expiry: "emailVerificationExpires",
    sent: "emailVerificationSentAt",
    attempts: "emailVerificationAttempts",
    subject: "Verify your ChessPlay account",
  },
  "password-reset": {
    hash: "passwordResetTokenHash",
    expiry: "passwordResetExpires",
    sent: "passwordResetSentAt",
    attempts: "passwordResetAttempts",
    subject: "Reset your ChessPlay password",
  },
} as const;

export async function deliverEmailCode(user: { _id: string; email: string }, purpose: Purpose) {
  const field = fields[purpose];
  const otp = generateOtp();
  const digest = hashOtp({ userId: user._id, otp, purpose });
  const issued = await mutateUser(user._id, (current) => {
    const now = Date.now();
    if (current.email !== user.email || current.deletedAt || current.isBanned) return null;
    if (purpose === "email-verification" && current.emailVerified) return null;
    if (now - Date.parse(current[field.sent]) < cooldownMs) return null;
    return {
      [field.hash]: digest,
      [field.expiry]: new Date(now + lifetimeMs).toISOString(),
      [field.sent]: new Date(now).toISOString(),
      [field.attempts]: 0,
    };
  });
  if (!issued) return false;
  try {
    await sendSecurityEmail({
      to: user.email,
      subject: field.subject,
      text: `Your ChessPlay code is ${otp}. It expires in 10 minutes. If you did not request it, you can ignore this message.`,
    });
  } catch (error) {
    await mutateUser(user._id, (current) => current[field.hash] === digest
      ? { [field.hash]: null, [field.expiry]: null, [field.sent]: null }
      : null);
    throw error;
  }
  return true;
}

export async function consumeEmailCode({
  userId, purpose, code, email, password, sessionVersion,
}: {
  userId: string;
  purpose: Purpose;
  code: unknown;
  email?: string;
  password?: string;
  sessionVersion?: number;
}) {
  if (typeof code !== "string" || !/^\d{6}$/.test(code.trim())) return false;
  const field = fields[purpose];
  const expectedHash = hashOtp({ userId, otp: code, purpose });

  let passwordHash: string | undefined;
  if (purpose === "password-reset") {
    if (!password) return false;
    // Check the digest before bcrypt, then check it again under the row lock.
    const record = await prisma?.documentRecord.findUnique({ where: { id: userId, collection: "User" } });
    const data = record?.data as Record<string, unknown> | undefined;
    if (data?.[field.hash] === expectedHash && Date.parse(String(data[field.expiry])) > Date.now()) {
      passwordHash = await bcrypt.hash(password, 12);
    }
  }

  let consumed = false;
  await mutateUser(userId, (current) => {
    if (current.deletedAt || current.isBanned) return null;
    if (purpose === "email-verification") {
      if (current.emailVerified || (current.tokenVersion || 0) !== sessionVersion) return null;
    } else if (current.email !== email) return null;
    const attempts = Number(current[field.attempts] || 0);
    if (!current[field.hash] || !(Date.parse(current[field.expiry]) > Date.now()) || attempts >= maxAttempts) return null;
    if (current[field.hash] !== expectedHash) return { [field.attempts]: attempts + 1 };
    if (purpose === "password-reset" && !passwordHash) return null;

    consumed = true;
    return {
      [field.hash]: null,
      [field.expiry]: null,
      [field.attempts]: 0,
      ...(purpose === "email-verification"
        ? { emailVerified: true }
        : { password: passwordHash, refreshTokenHash: null, tokenVersion: (current.tokenVersion || 0) + 1 }),
    };
  });
  return consumed;
}
