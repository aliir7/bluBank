import { Injectable, Logger } from '@nestjs/common';
import { ThrottlerStorage } from '@nestjs/throttler';
import { Redis } from 'ioredis';

import { InjectRedis } from '../redis/redis.constants.js';

// One atomic step, so a crash can never leave a counter without an expiry. While the block key
// exists the request is not counted. The request over the limit moves its count to the block key
// and drops the counter, so a new window starts when the block ends. Times are in milliseconds.
//
// `ttl < 0` means the key has no expiry: it was just created, or something else wrote it. It must
// stay `< 0`: PTTL is 0 for a key in its last millisecond, and arming that key would carry the old
// count into a new window. `or 0` keeps a non-number in the block key from cutting the reply short,
// since a Lua table ends at its first nil, so the request stays blocked.
const INCREMENT_SCRIPT = `
local blockTtl = redis.call('PTTL', KEYS[2])
if blockTtl > 0 then
  return { tonumber(redis.call('GET', KEYS[2])) or 0, blockTtl, 1, blockTtl }
end
local hits = redis.call('INCR', KEYS[1])
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
if hits > tonumber(ARGV[2]) then
  redis.call('SET', KEYS[2], hits, 'PX', ARGV[3])
  redis.call('DEL', KEYS[1])
  return { hits, tonumber(ARGV[3]), 1, tonumber(ARGV[3]) }
end
return { hits, ttl, 0, 0 }
`;

type IncrementReply = [
  totalHits: number,
  timeToExpireMs: number,
  isBlocked: 0 | 1,
  timeToBlockExpireMs: number,
];

// Keeps the counters in the shared Redis, so every backend instance sees one count (ADR-010).
// REDIS_KEY_PREFIX is added by ioredis. There is deliberately no in-memory fallback: a Redis error
// reaches the exception filter as a 500, like every other Redis-dependent feature (ADR-007).
@Injectable()
export class RedisThrottlerStorage implements ThrottlerStorage {
  private readonly logger = new Logger(RedisThrottlerStorage.name);

  constructor(@InjectRedis() private readonly redis: Redis) {}

  async increment(
    key: string,
    ttl: number,
    limit: number,
    blockDuration: number,
    throttlerName: string,
  ): ReturnType<ThrottlerStorage['increment']> {
    const [totalHits, timeToExpireMs, isBlocked, timeToBlockExpireMs] = await this.runScript(
      `${key}:${throttlerName}`,
      ttl,
      limit,
      blockDuration,
    );
    // ThrottlerGuard sends these two in headers, which are in whole seconds.
    return {
      totalHits,
      timeToExpire: Math.ceil(timeToExpireMs / 1000),
      isBlocked: isBlocked === 1,
      timeToBlockExpire: Math.ceil(timeToBlockExpireMs / 1000),
    };
  }

  // The {hash tag} puts both keys in one Redis Cluster slot, as a script's keys must be. The
  // throttler's name is in it so that two throttlers never share a count, whatever generateKey does.
  private async runScript(
    tag: string,
    ttl: number,
    limit: number,
    blockDuration: number,
  ): Promise<IncrementReply> {
    try {
      return (await this.redis.eval(
        INCREMENT_SCRIPT,
        2,
        `throttle:{${tag}}:hits`,
        `throttle:{${tag}}:block`,
        ttl,
        limit,
        blockDuration,
      )) as IncrementReply;
    } catch (error) {
      this.logger.error(`rate limit check failed, Redis command rejected: ${String(error)}`);
      throw error;
    }
  }
}
