import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CdogsQueueService } from './cdogs-queue.service';

/** Registers the cdogs queue and the service used to add requests to it. The worker is in CdogsQueueWorkerModule. */
@Module({
  imports: [BullModule.registerQueue({ name: 'cdogs' })],
  providers: [CdogsQueueService, ConfigService],
  exports: [BullModule, CdogsQueueService],
})
export class CdogsQueueModule {}
