import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerModule, ThrottlerModuleOptions } from '@nestjs/throttler';

import { AppConfigModule } from '../config/app-config.module.js';
import { AppConfigService } from '../config/app-config.service.js';
import { RedisThrottlerStorageModule } from './redis-throttler-storage.module.js';
import { AppThrottlerGuard } from './throttler-guard.js';
import { RedisThrottlerStorage } from './throttler-storage-redis.js';

@Module({
  imports: [
    AppConfigModule,
    RedisThrottlerStorageModule,
    ThrottlerModule.forRootAsync({
      imports: [AppConfigModule, RedisThrottlerStorageModule],
      inject: [AppConfigService, RedisThrottlerStorage],
      useFactory: (
        config: AppConfigService,
        storage: RedisThrottlerStorage,
      ): ThrottlerModuleOptions => ({
        // Custom Redis storage - reuses our existing ioredis client
        storage,
        // Single named throttler (opt-in: only routes with @Throttle({ default: ... }) are limited)
        throttlers: [
          {
            name: 'default',
            ttl: config.get('THROTTLE_TTL') * 1000, // Convert seconds to milliseconds
            limit: config.get('THROTTLE_LIMIT'),
            blockDuration: config.get('THROTTLE_BLOCK_DURATION') * 1000,
          },
        ],
      }),
    }),
  ],
  providers: [
    // Bind our custom ThrottlerGuard globally - it only limits routes with @Throttle()
    {
      provide: APP_GUARD,
      useClass: AppThrottlerGuard,
    },
  ],
  exports: [ThrottlerModule, RedisThrottlerStorageModule],
})
export class ThrottlerConfigModule {}
