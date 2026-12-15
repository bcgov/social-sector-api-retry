import { HttpModule } from '@nestjs/axios';
import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Request } from '../../db/entities/request.entity';
import { RequestDBService } from '../../db/request.service';
import { ExternalApiModule } from '../../external-api/external-api.module';
import { CdogsService } from '../../external-api/cdogs/cdogs.service';
import { DatabaseOutageService } from '../database-outage/database-outage.service';
import { MailerService } from '../mailer/mailer.service';
import { OutboundQueueModule } from '../outbound-queue/outbound-queue.module';
import { CdogsQueueModule } from './cdogs-queue.module';
import { CdogsQueueWorker } from './cdogs-queue.worker';

@Module({
  imports: [
    CdogsQueueModule,
    OutboundQueueModule,
    TypeOrmModule.forFeature([Request]),
    HttpModule,
    ExternalApiModule,
  ],
  providers: [
    CdogsQueueWorker,
    RequestDBService,
    CdogsService,
    ConfigService,
    MailerService,
    DatabaseOutageService,
  ],
})
export class CdogsQueueWorkerModule {}
