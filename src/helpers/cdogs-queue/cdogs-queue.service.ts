import { InjectQueue } from '@nestjs/bullmq';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Queue } from 'bullmq';

export const cdogsJobName = 'cdogs';

@Injectable()
export class CdogsQueueService {
  backoffDelay: number;
  maxAttempts: number;

  constructor(
    @InjectQueue('cdogs') private readonly cdogsQueue: Queue,
    private readonly configService: ConfigService,
  ) {
    this.backoffDelay = this.configService.get<number>(
      'cdogs.queueOptions.backoffDelayMs',
    );
    this.maxAttempts = this.configService.get<number>(
      'cdogs.queueOptions.maxAttempts',
    );
  }

  /**
   * Adds a request whose upstream body needs a generated PDF. Only the id is queued; the template and
   * submission data stay in the DB (the template can be large).
   */
  async addRequestToCdogsQueue(id: string) {
    await this.cdogsQueue.add(
      cdogsJobName,
      { id },
      {
        // Only unexpected errors use attempts; an unavailable CDOGS rate limits the queue instead
        attempts: this.maxAttempts,
        backoff: { type: 'fixed', delay: this.backoffDelay },
        jobId: id,
        removeOnComplete: true,
        // a failed job would otherwise keep its jobId and make re-adding the same request a no-op
        removeOnFail: true,
      },
    );
  }
}
