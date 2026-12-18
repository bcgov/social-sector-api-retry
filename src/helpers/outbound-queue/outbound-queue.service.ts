import { InjectQueue } from '@nestjs/bullmq';
import { Injectable } from '@nestjs/common';
import { Queue } from 'bullmq';
import { Request } from '../../db/entities/request.entity';
import { ConfigService } from '@nestjs/config';
import { UpstreamType } from '../../common/constants/enumerations';

@Injectable()
export class OutboundQueueService {
  backoffDelay: number;
  maxAttempts: number;
  constructor(
    @InjectQueue('outbound') private readonly outboundQueue: Queue,
    private readonly configService: ConfigService,
  ) {
    this.backoffDelay = this.configService.get<number>(
      'siebel.queueOptions.backoffDelayMs',
    );
    this.maxAttempts = this.configService.get<number>(
      'siebel.queueOptions.maxAttempts',
    );
  }

  async addRequestToTypeQueue(req: Partial<Request>) {
    switch (req.upstreamType) {
      case UpstreamType.Siebel:
        await this.addSiebelRequest(req.id, req);
        return;
      default:
        throw new Error(`Invalid request type`);
    }
  }

  async addSiebelRequest(id: string, req: Partial<Request>) {
    await this.outboundQueue.add(UpstreamType.Siebel, req, {
      // Only unexpected errors use attempts; an unreachable Siebel rate limits the queue instead
      attempts: this.maxAttempts,
      backoff: { type: 'fixed', delay: this.backoffDelay },
      jobId: id,
      removeOnComplete: true,
      // a failed job would otherwise keep its jobId and make re-adding the same request a no-op
      removeOnFail: true,
    });
  }

  async pauseOutboundQueue() {
    await this.outboundQueue.pause();
  }

  async resumeOutboundQueue() {
    await this.outboundQueue.resume();
  }
}
