import { Module } from '@nestjs/common';

import { RedisModule } from '../redis/redis.module.js';
import { RedisThrottlerStorage } from './throttler-storage-redis.js';

// Separate module providing RedisThrottlerStorage so it can be injected
// into ThrottlerModule.forRootAsync (which runs during imports, before
// ThrottlerConfigModule's own providers are available).
@Module({
  imports: [RedisModule],
  providers: [RedisThrottlerStorage],
  exports: [RedisThrottlerStorage],
})
export class RedisThrottlerStorageModule {}

// Re-export for convenience
export { RedisThrottlerStorage } from './throttler-storage-redis.js';
