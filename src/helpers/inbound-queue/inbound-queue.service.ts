import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { Timeout } from '@nestjs/schedule';
import { Queue } from 'bullmq';

import { MessageClass, MessageType } from '../../common/constants/enumerations';
import { JsMsg, JSONCodec } from 'nats.ws';
import { NatsService } from '../nats/nats.service';

@Injectable()
export class InboundQueueService {
  private readonly logger = new Logger(InboundQueueService.name);

  constructor(
    @InjectQueue('inbound') private readonly inboundQueue: Queue,
    private readonly natsService: NatsService,
  ) {}

  @Timeout('fetch', 5000)
  async fetch() {
    this.logger.log(`Fetching from stream...`);
    const iter = await this.natsService.pullConsumer.fetch({
      max_messages: this.natsService.maxMessages,
    });
    for await (const m of iter) {
      await this.addMessageToInboundQueue(m);
      m.ack();
    }
    setTimeout(this.fetch.bind(this), this.natsService.pollingWait);
  }

  async addMessageToInboundQueue(message: JsMsg) {
    const data = JSONCodec().decode(message.data) as object;
    const messageClass = data['meta']['class'];
    const messageType = data['meta']['type'];
    switch (messageClass) {
      case MessageClass.Submission:
        if (
          messageType === MessageType.Created ||
          messageType === MessageType.Updated
        ) {
          await this.addFormSubmissionEventToQueue(
            data,
            messageClass,
            messageType,
          );
          break;
        }
        this.logger.error(`Message type '${messageType}' not supported.`);
        break;
      default:
        this.logger.error(`Message class '${messageClass}' not supported.`);
    }
  }

  async addFormSubmissionEventToQueue(
    data: object,
    messageClass: string,
    messageType: string,
  ) {
    const submissionId = data['meta']['submissionId'];
    const formId = data['meta']['formId'];
    if (data['meta']['draft'] === true) {
      this.logger.log(
        `Submission with id ${submissionId} is a draft, ignoring...`,
      );
      return;
    }
    await this.inboundQueue.add(`${messageClass}-${messageType}`, data, {
      attempts: 5,
      jobId: submissionId + `-` + formId,
      removeOnComplete: true,
    });
  }

  async pauseInboundQueue() {
    await this.inboundQueue.pause();
  }

  async resumeInboundQueue() {
    await this.inboundQueue.resume();
  }
}
