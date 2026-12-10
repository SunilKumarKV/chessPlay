import crypto from 'node:crypto';
import { getJwtSecret } from './security';

function generateOtp() {
  return String(crypto.randomInt(0, 1000000)).padStart(6, '0');
}

function hashOtp({ userId, otp, purpose }: { userId: string; otp: string; purpose: string }) {
  return crypto
    .createHmac('sha256', getJwtSecret('access'))
    .update(`${purpose}:${userId}:${String(otp || '').trim()}`)
    .digest('hex');
}

export {
  generateOtp,
  hashOtp,
};
