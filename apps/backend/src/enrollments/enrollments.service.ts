import { randomInt } from 'node:crypto';

import { HttpStatus, Injectable } from '@nestjs/common';

import { AppException } from '../common/exceptions/app-exception.js';
import { RedisService } from '../redis/redis.service.js';
import { ChallengeInput } from './dto/challenge.dto.js';
import type { VerifyInput } from './dto/verify.dto.js';

// Six-digit codes without a leading zero: 100000 to 999999. randomInt's max is exclusive.
const OTP_MIN = 100_000;
const OTP_MAX = 1_000_000;
const OTP_TTL_SECONDS = 120;

// Rate limit: 5 challenge requests per phone number per hour (3600 seconds).
const MAX_CHALLENGES_PER_WINDOW = 5;
const CHALLENGE_WINDOW_SECONDS = 3_600;

// Verify brute-force protection: 5 wrong attempts per phone per OTP window.
const MAX_VERIFY_ATTEMPTS = 5;

// What CREATE_CHALLENGE_SCRIPT replies.
const CHALLENGE_PENDING = 0;
const CHALLENGE_LIMIT_REACHED = -1;

// What VERIFY_CHALLENGE_SCRIPT replies.
const VERIFY_SUCCESS = 1;
const VERIFY_LIMIT_EXCEEDED = -1;

// Atomic create challenge: checks pending OTP, checks rate limit, increments count, stores OTP.
// All in one Lua script so nothing changes if rejected. The count never expires before the
// OTP it counted: a code issued in the window's last two minutes extends the count's expiry
// to the OTP's TTL. COUNT is written before OTP because Lua has no rollback.
const CREATE_CHALLENGE_SCRIPT = `
if redis.call('EXISTS', KEYS[1]) == 1 then
  return 0
end
if (tonumber(redis.call('GET', KEYS[2])) or 0) >= tonumber(ARGV[3]) then
  return -1
end
redis.call('INCR', KEYS[2])
local countTtl = redis.call('TTL', KEYS[2])
if countTtl < 0 then
  redis.call('EXPIRE', KEYS[2], ARGV[4])
elseif countTtl < tonumber(ARGV[2]) then
  redis.call('EXPIRE', KEYS[2], ARGV[2])
end
redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
return 1
`;

// Atomic verify challenge: checks OTP, tracks failed attempts per phone.
// KEYS[1] = OTP key (enrollment:otp:{phone})
// KEYS[2] = verify attempt counter (enrollment:verify-count:{phone})
// ARGV[1] = submitted OTP
// ARGV[2] = max verify attempts (5)
// ARGV[3] = verify counter TTL (120s = OTP TTL, so counter never expires before OTP)
// Returns: 1 = success (OTP consumed), 0 = invalid OTP, -1 = verify limit exceeded
const VERIFY_CHALLENGE_SCRIPT = `
local storedOtp = redis.call('GET', KEYS[1])
if storedOtp == ARGV[1] then
  -- Correct OTP: consume it and reset verify counter
  redis.call('DEL', KEYS[1])
  redis.call('DEL', KEYS[2])
  return 1
end
-- Wrong or missing OTP: check verify limit
local attempts = tonumber(redis.call('GET', KEYS[2])) or 0
if attempts >= tonumber(ARGV[2]) then
  return -1
end
-- Increment failed attempt counter
redis.call('INCR', KEYS[2])
local counterTtl = redis.call('TTL', KEYS[2])
if counterTtl < 0 then
  redis.call('EXPIRE', KEYS[2], ARGV[3])
end
return 0
`;

// One pending challenge per phone number. REDIS_KEY_PREFIX is added by ioredis.
function challengeKey(phone: string): string {
  return `enrollment:otp:${phone}`;
}

// How many codes a phone number got in the current window. verifyChallenge never touches it,
// so using a code doesn't give the number its limit back.
function challengeCountKey(phone: string): string {
  return `enrollment:otp-count:${phone}`;
}

// Verify attempt counter per phone number.
function verifyCountKey(phone: string): string {
  return `enrollment:verify-count:${phone}`;
}

export interface ChallengeResult {
  expiresIn: number;
}

export interface VerifyResult {
  verified: true;
}

@Injectable()
export class EnrollmentsService {
  constructor(private readonly redis: RedisService) {}

  // Stores the code as a plain Redis string, not JSON. A pending challenge stays as it is: a new
  // request for the same number changes neither the code nor its TTL, and fails with
  // OTP_ALREADY_SENT. A number that used up its codes for the window fails with OTP_LIMIT_EXCEEDED.
  async createChallenge(input: ChallengeInput): Promise<ChallengeResult> {
    const code = randomInt(OTP_MIN, OTP_MAX).toString();
    const result = await this.redis.eval(
      CREATE_CHALLENGE_SCRIPT,
      2,
      challengeKey(input.phone),
      challengeCountKey(input.phone),
      code,
      OTP_TTL_SECONDS,
      MAX_CHALLENGES_PER_WINDOW,
      CHALLENGE_WINDOW_SECONDS,
    );

    if (result === CHALLENGE_PENDING) {
      throw new AppException(
        'OTP_ALREADY_SENT',
        HttpStatus.TOO_MANY_REQUESTS,
        'کد تأیید قبلاً ارسال شده است. لطفاً کمی بعد دوباره تلاش کنید.',
      );
    }

    if (result === CHALLENGE_LIMIT_REACHED) {
      throw new AppException(
        'OTP_LIMIT_EXCEEDED',
        HttpStatus.TOO_MANY_REQUESTS,
        'تعداد درخواست کد تأیید برای این شماره بیش از حد مجاز است. لطفاً بعداً دوباره تلاش کنید.',
      );
    }

    // TODO: Send the code to phoneNumber by SMS.

    return { expiresIn: OTP_TTL_SECONDS };
  }

  // Verifies the OTP with per-phone brute-force protection.
  // A missing, expired or wrong code gets the same error (no info leak).
  // After MAX_VERIFY_ATTEMPTS wrong attempts for a phone, further attempts are blocked
  // with OTP_VERIFY_LIMIT_EXCEEDED until a new challenge is created (which resets the counter).
  async verifyChallenge(input: VerifyInput): Promise<VerifyResult> {
    const result = await this.redis.eval(
      VERIFY_CHALLENGE_SCRIPT,
      2,
      challengeKey(input.phone),
      verifyCountKey(input.phone),
      input.otp,
      MAX_VERIFY_ATTEMPTS,
      OTP_TTL_SECONDS,
    );

    if (result === VERIFY_SUCCESS) {
      return { verified: true };
    }

    if (result === VERIFY_LIMIT_EXCEEDED) {
      throw new AppException(
        'OTP_VERIFY_LIMIT_EXCEEDED',
        HttpStatus.TOO_MANY_REQUESTS,
        'تعداد تلاش‌های تأیید کد از حد مجاز گذشته است. لطفاً کد جدید درخواست کنید.',
      );
    }

    // VERIFY_INVALID (0) - wrong OTP, missing OTP, or expired OTP
    throw new AppException(
      'OTP_INVALID',
      HttpStatus.BAD_REQUEST,
      'کد وارد شده نادرست است یا منقضی شده است.',
    );
  }
}
