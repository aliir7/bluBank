import { ExecutionContext, HttpStatus, Injectable } from '@nestjs/common';
import { ThrottlerGuard, ThrottlerLimitDetail } from '@nestjs/throttler';
import { THROTTLER_LIMIT, THROTTLER_TTL } from '@nestjs/throttler/dist/throttler.constants.js';

import { AppException } from '../common/exceptions/app-exception.js';

// The only throttler registered in ThrottlerConfigModule. A @Throttle() under any other name is ignored.
const THROTTLER_NAME = 'default';

// Rate limiting is opt-in: only a route or controller with @Throttle({ default: ... }) is limited.
// ThrottlerGuard leaves the X-RateLimit-* headers out of a rejected request, so a 429 adds them,
// and the failure is reported as an AppException to reach clients with a stable code.
@Injectable()
export class AppThrottlerGuard extends ThrottlerGuard {
  protected override shouldSkip(context: ExecutionContext): Promise<boolean> {
    const targets = [context.getHandler(), context.getClass()];
    const isThrottled = [THROTTLER_LIMIT, THROTTLER_TTL].some(
      (key) => this.reflector.getAllAndOverride(key + THROTTLER_NAME, targets) !== undefined,
    );
    return Promise.resolve(!isThrottled);
  }

  protected override throwThrottlingException(
    context: ExecutionContext,
    detail: ThrottlerLimitDetail,
  ): Promise<void> {
    const { res } = this.getRequestResponse(context);
    this.setResponseHeader(res, `${this.headerPrefix}-Limit`, detail.limit);
    this.setResponseHeader(res, `${this.headerPrefix}-Remaining`, 0);
    this.setResponseHeader(res, `${this.headerPrefix}-Reset`, detail.timeToExpire);
    throw new AppException(
      'RATE_LIMITED',
      HttpStatus.TOO_MANY_REQUESTS,
      'تعداد درخواست‌ها بیش از حد مجاز است. لطفاً کمی بعد دوباره تلاش کنید',
    );
  }
}
