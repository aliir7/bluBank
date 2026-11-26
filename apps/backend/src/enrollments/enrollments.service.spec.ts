import { RedisService } from '../redis/redis.service.js';
import { challengeSchema } from './dto/challenge.dto.js';
import { verifySchema } from './dto/verify.dto.js';
import { EnrollmentsService } from './enrollments.service.js';

describe('EnrollmentsService', () => {
  let service: EnrollmentsService;
  let redis: RedisService;
  const evalFn =
    vi.fn<
      (script: string, numKeys: number, ...keysAndArgs: (string | number)[]) => Promise<number>
    >();

  beforeEach(() => {
    vi.clearAllMocks();
    redis = { eval: evalFn } as unknown as RedisService;
    service = new EnrollmentsService(redis);
  });

  describe('createChallenge', () => {
    it('returns expiresIn for a valid Iranian phone number when key was set', async () => {
      // eval returns 1 = success
      evalFn.mockResolvedValueOnce(1);
      const result = await service.createChallenge({ phone: '09121234567' });

      expect(result).toEqual({ expiresIn: 120 });
      expect(evalFn).toHaveBeenCalledTimes(1);
      const [script, numKeys, otpKey, countKey, code, otpTtl, maxPerWindow, windowTtl] =
        evalFn.mock.calls[0] ?? [];
      expect(script).toContain('EXISTS');
      expect(script).toContain('INCR');
      expect(script).toContain('SET');
      expect(numKeys).toBe(2);
      expect(otpKey).toBe('enrollment:otp:09121234567');
      expect(countKey).toBe('enrollment:otp-count:09121234567');
      expect(code).toMatch(/^[1-9]\d{5}$/);
      expect(otpTtl).toBe(120);
      expect(maxPerWindow).toBe(5);
      expect(windowTtl).toBe(3600);
    });

    it('throws OTP_ALREADY_SENT when OTP already pending (eval returns 0)', async () => {
      evalFn.mockResolvedValueOnce(0);

      await expect(service.createChallenge({ phone: '09121234567' })).rejects.toThrow(
        'کد تأیید قبلاً ارسال شده است. لطفاً کمی بعد دوباره تلاش کنید.',
      );
      expect(evalFn).toHaveBeenCalledTimes(1);
      const [script, numKeys, otpKey] = evalFn.mock.calls[0] ?? [];
      expect(script).toContain('EXISTS');
      expect(numKeys).toBe(2);
      expect(otpKey).toBe('enrollment:otp:09121234567');
    });

    it('throws OTP_LIMIT_EXCEEDED when rate limit reached (eval returns -1)', async () => {
      evalFn.mockResolvedValueOnce(-1);

      await expect(service.createChallenge({ phone: '09121234567' })).rejects.toThrow(
        'تعداد درخواست کد تأیید برای این شماره بیش از حد مجاز است. لطفاً بعداً دوباره تلاش کنید.',
      );
      expect(evalFn).toHaveBeenCalledTimes(1);
    });

    it('allows exactly 5 requests per window', async () => {
      for (let i = 1; i <= 5; i++) {
        vi.clearAllMocks();
        evalFn.mockResolvedValueOnce(1);
        const result = await service.createChallenge({ phone: '09121234567' });
        expect(result).toEqual({ expiresIn: 120 });
      }
    });

    it('propagates Redis errors', async () => {
      evalFn.mockRejectedValueOnce(new Error('Redis down'));
      await expect(service.createChallenge({ phone: '09121234567' })).rejects.toThrow('Redis down');
    });
  });

  describe('verifyChallenge', () => {
    const phone = '09121234567';
    const otp = '123456';
    const otpKey = `enrollment:otp:${phone}`;
    const verifyCountKey = `enrollment:verify-count:${phone}`;

    beforeEach(() => {
      vi.clearAllMocks();
    });

    it('returns verified: true when OTP matches (atomic eval returns 1)', async () => {
      evalFn.mockResolvedValueOnce(1); // VERIFY_SUCCESS

      const result = await service.verifyChallenge({ phone, otp });

      expect(result).toEqual({ verified: true });
      expect(evalFn).toHaveBeenCalledTimes(1);
      const [script, numKeys, evalOtpKey, evalVerifyKey, evalOtp, maxAttempts, ttl] =
        evalFn.mock.calls[0] ?? [];
      expect(script).toContain('GET');
      expect(script).toContain('DEL');
      expect(numKeys).toBe(2);
      expect(evalOtpKey).toBe(otpKey);
      expect(evalVerifyKey).toBe(verifyCountKey);
      expect(evalOtp).toBe(otp);
      expect(maxAttempts).toBe(5);
      expect(ttl).toBe(120);
    });

    it('throws OTP_INVALID when OTP is wrong (eval returns 0)', async () => {
      evalFn.mockResolvedValueOnce(0); // VERIFY_INVALID

      await expect(service.verifyChallenge({ phone, otp: '000000' })).rejects.toThrow(
        'کد وارد شده نادرست است یا منقضی شده است.',
      );
      expect(evalFn).toHaveBeenCalledTimes(1);
    });

    it('throws OTP_INVALID when OTP does not exist (eval returns 0, same as wrong)', async () => {
      evalFn.mockResolvedValueOnce(0);

      await expect(service.verifyChallenge({ phone, otp: '000000' })).rejects.toThrow(
        'کد وارد شده نادرست است یا منقضی شده است.',
      );
    });

    it('throws OTP_INVALID when OTP has expired (eval returns 0, same as missing)', async () => {
      evalFn.mockResolvedValueOnce(0);

      await expect(service.verifyChallenge({ phone, otp: '000000' })).rejects.toThrow(
        'کد وارد شده نادرست است یا منقضی شده است.',
      );
    });

    it('increments verify counter on wrong OTP (eval returns 0)', async () => {
      evalFn.mockResolvedValueOnce(0);

      await expect(service.verifyChallenge({ phone, otp: '000000' })).rejects.toThrow(
        'کد وارد شده نادرست است یا منقضی شده است.',
      );

      const [script] = evalFn.mock.calls[0] ?? [];
      expect(script).toContain('INCR');
      expect(script).toContain('EXPIRE');
    });

    it('throws OTP_VERIFY_LIMIT_EXCEEDED after 5 wrong attempts (eval returns -1)', async () => {
      evalFn.mockResolvedValueOnce(-1); // VERIFY_LIMIT_EXCEEDED

      await expect(service.verifyChallenge({ phone, otp: '000000' })).rejects.toThrow(
        'تعداد تلاش‌های تأیید کد از حد مجاز گذشته است. لطفاً کد جدید درخواست کنید.',
      );
      expect(evalFn).toHaveBeenCalledTimes(1);
    });

    it('resets verify counter on successful verification (consumes OTP, cannot replay)', async () => {
      // First verification succeeds
      evalFn.mockResolvedValueOnce(1);
      await service.verifyChallenge({ phone, otp });

      // Second attempt with same OTP fails (OTP consumed)
      evalFn.mockResolvedValueOnce(0);
      await expect(service.verifyChallenge({ phone, otp })).rejects.toThrow(
        'کد وارد شده نادرست است یا منقضی شده است.',
      );

      expect(evalFn).toHaveBeenCalledTimes(2);
    });

    it('propagates Redis errors', async () => {
      evalFn.mockRejectedValueOnce(new Error('Redis down'));
      await expect(service.verifyChallenge({ phone, otp })).rejects.toThrow('Redis down');
    });
  });

  describe('challengeSchema', () => {
    it.each(['09121234567', ' 0912 123 4567 ', '9121234567'])('accepts %s', (phone) => {
      const parsed = challengeSchema.parse({ phone });
      expect(parsed.phone).toBe(phone.trim().replace(/\s+/g, ''));
    });

    it('accepts +98 prefix without normalization', () => {
      const parsed = challengeSchema.parse({ phone: '+989121234567' });
      expect(parsed.phone).toBe('+989121234567');
    });

    it.each(['0912123456', '08121234567', '+19121234567', '0912abc4567', ''])(
      'rejects %s',
      (phone) => {
        expect(challengeSchema.safeParse({ phone }).success).toBe(false);
      },
    );
  });

  describe('verifySchema', () => {
    it.each(['09121234567', ' 0912 123 4567 ', '9121234567', '+989121234567'])(
      'accepts valid phone %s',
      (phone) => {
        const parsed = verifySchema.parse({ phone, otp: '123456' });
        expect(parsed.phone).toBe(phone.trim().replace(/\s+/g, ''));
      },
    );

    it('accepts valid 6-digit OTP', () => {
      const parsed = verifySchema.parse({ phone: '09121234567', otp: '000000' });
      expect(parsed.otp).toBe('000000');
    });

    it.each(['12345', '1234567', 'abcdef', '12345a'])('rejects invalid OTP %s', (otp) => {
      expect(verifySchema.safeParse({ phone: '09121234567', otp }).success).toBe(false);
    });
  });
});
