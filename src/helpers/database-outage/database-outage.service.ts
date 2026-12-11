import { Injectable, Logger } from '@nestjs/common';
import { Queue, Worker } from 'bullmq';
import { MailerService } from '../mailer/mailer.service';
import { databaseRetryWaitSeconds } from '../../common/constants/parameter-constants';

const outageKey = 'social-retry:database-outage';
// BullMQ's client type omits NX and EXPIRE, but the client in use is ioredis, which supports them
interface OutageRedisClient {
  set(
    key: string,
    value: string,
    mode: 'EX',
    seconds: number,
    flag: 'NX',
  ): Promise<'OK' | null>;
  expire(key: string, seconds: number): Promise<number>;
}

// Refreshed by every blocked retry, so it only expires once the database has been reachable for a while
const outageKeyTtlSeconds = databaseRetryWaitSeconds * 2;

@Injectable()
export class DatabaseOutageService {
  private readonly logger = new Logger(DatabaseOutageService.name);

  constructor(private readonly mailerService: MailerService) {}

  /**
   * Blocks the queue (for all workers) while the database is unreachable and returns the
   * current job to the queue without consuming an attempt. The admin is alerted once per outage,
   * shared across queues, not on every blocked retry.
   */
  async blockQueue(queue: Queue, error: { message?: string }): Promise<never> {
    this.logger.error(
      `Database connection error on queue '${queue.name}': ${error.message}. Blocking queue for ${databaseRetryWaitSeconds} seconds.`,
    );
    if (await this.isNewOutage(queue)) {
      await this.mailerService.sendAdminAlert(
        `Retry Mechanism Alert: Database connection error`,
        `The retry mechanism could not reach the database (first seen on the '${queue.name}' queue). ` +
          `Affected queues are blocked and retry every ${databaseRetryWaitSeconds} seconds; no further alerts are sent until the database has been reachable again.\n` +
          `Failure reason: ${error.message}`,
      );
    }
    await queue.rateLimit(databaseRetryWaitSeconds * 1000);
    throw Worker.RateLimitError();
  }

  // True if no outage was already in progress; marks (or extends) the outage either way
  private async isNewOutage(queue: Queue): Promise<boolean> {
    try {
      const client = (await queue.client) as unknown as OutageRedisClient;
      const created = await client.set(
        outageKey,
        queue.name,
        'EX',
        outageKeyTtlSeconds,
        'NX',
      );
      if (created === 'OK') {
        return true;
      }
      await client.expire(outageKey, outageKeyTtlSeconds);
      return false;
    } catch (error) {
      // Better a repeated alert than none if the outage state can't be read
      this.logger.error(`Failed to check database outage state: ${error}`);
      return true;
    }
  }
}
