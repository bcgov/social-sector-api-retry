import { Test, TestingModule } from '@nestjs/testing';
import { OutboundQueueWorker } from './outbound-queue.worker';
import { getQueueToken } from '@nestjs/bullmq';
import { RequestPreparerService } from '../../external-api/request-preparer/request-preparer.service';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { HttpService } from '@nestjs/axios';
import { ConfigService } from '@nestjs/config';
import { TokenRefresherService } from '../../external-api/token-refresher/token-refresher.service';
import { Request } from '../../db/entities/request.entity';
import { getRepositoryToken } from '@nestjs/typeorm';
import { RequestDBService } from '../../db/request.service';
import { Job, Worker } from 'bullmq';
import { mock } from '@suites/doubles.jest';
import { AxiosError, AxiosRequestHeaders, AxiosResponse } from 'axios';
import { JwtModule } from '@nestjs/jwt';
import { DataSource } from 'typeorm';
import { OutboundQueueService } from './outbound-queue.service';
import { MailerService } from '../mailer/mailer.service';
import { PdfAttachmentService } from '../pdf-attachment/pdf-attachment.service';
import { DatabaseOutageService } from '../database-outage/database-outage.service';

// A plain data object avoids the deep mock returning truthy mocks for missing properties
const makeJob = (data: object) => {
  const job = mock<Job>({ id: 'jobId', name: 'siebel' });
  job.data = data;
  return job;
};

describe('OutboundQueueWorker', () => {
  let outboundQueueWorker: OutboundQueueWorker;
  let requestDBService: RequestDBService;
  let requestPreparerService: RequestPreparerService;
  let pdfAttachmentService: PdfAttachmentService;
  let mailerService: MailerService;
  let queue;

  const mockQueue: any = {
    add: jest.fn(),
    process: jest.fn(),
    pause: jest.fn(),
    resume: jest.fn(),
    rateLimit: jest.fn(),
    client: Promise.resolve({
      set: jest.fn().mockResolvedValue('OK'),
      expire: jest.fn(),
    }),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        DatabaseOutageService,
        OutboundQueueWorker,
        OutboundQueueService,
        RequestPreparerService,
        {
          provide: getQueueToken('outbound'),
          useValue: mockQueue,
        },
        TokenRefresherService,
        {
          provide: HttpService,
          useValue: {
            request: () => jest.fn(),
          },
        },
        {
          provide: CACHE_MANAGER,
          useValue: {
            set: () => jest.fn(),
            get: () => 'Bearer token',
          },
        },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string) => {
              const lookup = {
                [`siebel.queueOptions.retryDelayMs`]: 2000,
              };
              return lookup[key];
            }),
          },
        },
        RequestDBService,
        { provide: getRepositoryToken(Request), useValue: {} },
        { provide: DataSource, useValue: {} },
        {
          provide: MailerService,
          useValue: {
            sendSuccess: jest.fn(),
            sendFail: jest.fn(),
            sendAdminAlert: jest.fn(),
          },
        },
        {
          provide: PdfAttachmentService,
          useValue: { createFormPdfAttachment: jest.fn() },
        },
      ],
      imports: [JwtModule.register({ global: true })],
    }).compile();

    outboundQueueWorker = module.get<OutboundQueueWorker>(OutboundQueueWorker);
    requestDBService = module.get<RequestDBService>(RequestDBService);
    requestPreparerService = module.get<RequestPreparerService>(
      RequestPreparerService,
    );
    pdfAttachmentService =
      module.get<PdfAttachmentService>(PdfAttachmentService);
    mailerService = module.get<MailerService>(MailerService);
    queue = module.get(getQueueToken('outbound'));
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.clearAllMocks();
  });

  it('should be defined', () => {
    expect(outboundQueueWorker).toBeDefined();
  });

  describe('process tests', () => {
    it('should process a siebel type job', async () => {
      const job = mock<Job>({ id: 'jobId', name: 'siebel' });
      const processSiebelSpy = jest
        .spyOn(outboundQueueWorker, 'processSiebel')
        .mockResolvedValueOnce(undefined);
      await outboundQueueWorker.process(job as unknown as Job);
      expect(processSiebelSpy).toHaveBeenCalledTimes(1);
    });

    it('should block the queue and alert the admin on a database connection error', async () => {
      const job = mock<Job>({ id: 'jobId', name: 'siebel' });
      jest.spyOn(outboundQueueWorker, 'processSiebel').mockRejectedValueOnce(
        Object.assign(new Error('connect ECONNREFUSED'), {
          code: 'ECONNREFUSED',
        }),
      );
      const rateLimitSpy = jest.spyOn(queue, 'rateLimit');
      await expect(
        outboundQueueWorker.process(job as unknown as Job),
      ).rejects.toHaveProperty('name', Worker.RateLimitError().name);
      expect(rateLimitSpy).toHaveBeenCalledWith(300000);
      expect(mailerService.sendAdminAlert).toHaveBeenCalledTimes(1);
    });

    it('should not block the queue on other errors', async () => {
      const job = mock<Job>({ id: 'jobId', name: 'siebel' });
      jest
        .spyOn(outboundQueueWorker, 'processSiebel')
        .mockRejectedValueOnce(new Error('bad data'));
      const rateLimitSpy = jest.spyOn(queue, 'rateLimit');
      await expect(
        outboundQueueWorker.process(job as unknown as Job),
      ).rejects.toHaveProperty('message', 'bad data');
      expect(rateLimitSpy).not.toHaveBeenCalled();
      expect(mailerService.sendAdminAlert).not.toHaveBeenCalled();
    });

    it('should throw error on invalid job type', async () => {
      const job = mock<Job>({ id: 'jobId', name: 'invalidJob' });
      const errorMessage = `No processor defined for job with name: ${job.name}`;
      await expect(
        outboundQueueWorker.process(job as unknown as Job),
      ).rejects.toHaveProperty('message', errorMessage);
    });
  });

  describe('processSiebelTests', () => {
    it('should complete a job on upstream 200', async () => {
      const job = makeJob({ id: 'dbId' });
      const req = Object.assign(new Request(), {
        httpMethod: 'POST',
        outboundUrl: 'sampleUrl',
      });
      const dbFindSpy = jest
        .spyOn(requestDBService, 'findOne')
        .mockResolvedValueOnce(req);
      const dbRemoveSpy = jest
        .spyOn(requestDBService, 'remove')
        .mockResolvedValueOnce(undefined);
      const requestSpy = jest
        .spyOn(requestPreparerService, 'sendOutboundSiebelRequest')
        .mockResolvedValueOnce({
          status: 200,
        } as AxiosResponse);
      await outboundQueueWorker.processSiebel(job as unknown as Job);
      expect(dbFindSpy).toHaveBeenCalledTimes(1);
      expect(dbFindSpy).toHaveBeenCalledWith(job.data.id);
      expect(dbRemoveSpy).toHaveBeenCalledTimes(1);
      expect(dbRemoveSpy).toHaveBeenCalledWith(job.data.id);
      expect(requestSpy).toHaveBeenCalledTimes(1);
      expect(requestSpy).toHaveBeenCalledWith(req);
      expect(pdfAttachmentService.createFormPdfAttachment).toHaveBeenCalledWith(
        req,
        { status: 200 },
      );
    });

    it('should not attempt a PDF attachment when the upstream request fails', async () => {
      const job = makeJob({ id: 'dbId' });
      jest
        .spyOn(requestDBService, 'findOne')
        .mockResolvedValueOnce(Object.assign(new Request(), {}));
      jest
        .spyOn(requestPreparerService, 'sendOutboundSiebelRequest')
        .mockResolvedValueOnce({ status: 400 } as AxiosResponse);
      await outboundQueueWorker.processSiebel(job as unknown as Job);
      expect(
        pdfAttachmentService.createFormPdfAttachment,
      ).not.toHaveBeenCalled();
    });

    it('should record the upstream result before removing the request and emailing', async () => {
      const job = makeJob({ id: 'dbId' });
      const req = Object.assign(new Request(), { id: 'dbId', email: 'a@b.c' });
      jest.spyOn(requestDBService, 'findOne').mockResolvedValueOnce(req);
      jest
        .spyOn(requestPreparerService, 'sendOutboundSiebelRequest')
        .mockResolvedValueOnce({
          status: 200,
          data: { Id: '1' },
        } as AxiosResponse);
      const order: string[] = [];
      (job.updateData as jest.Mock).mockImplementation(async () => {
        order.push('record');
      });
      jest.spyOn(requestDBService, 'remove').mockImplementation(async () => {
        order.push('remove');
      });
      (mailerService.sendSuccess as jest.Mock).mockImplementation(async () => {
        order.push('email');
      });
      await outboundQueueWorker.processSiebel(job as unknown as Job);
      expect(job.updateData).toHaveBeenCalledWith({
        id: 'dbId',
        siebelResult: { status: 200, data: { Id: '1' } },
      });
      expect(order).toEqual(['record', 'remove', 'email']);
    });

    it('should not resend to Siebel on a retry after the upstream request succeeded', async () => {
      const job = makeJob({
        id: 'dbId',
        siebelResult: { status: 200, data: { Id: '1' } },
      });
      const req = Object.assign(new Request(), { id: 'dbId', email: 'a@b.c' });
      jest.spyOn(requestDBService, 'findOne').mockResolvedValueOnce(req);
      const requestSpy = jest.spyOn(
        requestPreparerService,
        'sendOutboundSiebelRequest',
      );
      const dbRemoveSpy = jest
        .spyOn(requestDBService, 'remove')
        .mockResolvedValueOnce(undefined);
      await outboundQueueWorker.processSiebel(job as unknown as Job);
      expect(requestSpy).not.toHaveBeenCalled();
      expect(job.updateData).not.toHaveBeenCalled();
      expect(dbRemoveSpy).toHaveBeenCalledWith('dbId');
      expect(mailerService.sendSuccess).toHaveBeenCalledWith('a@b.c', 'dbId', {
        Id: '1',
      });
    });

    it('should complete without resending if the request was already sent and removed', async () => {
      const job = makeJob({
        id: 'dbId',
        siebelResult: { status: 200, data: {} },
      });
      jest.spyOn(requestDBService, 'findOne').mockResolvedValueOnce(null);
      const requestSpy = jest.spyOn(
        requestPreparerService,
        'sendOutboundSiebelRequest',
      );
      await outboundQueueWorker.processSiebel(job as unknown as Job);
      expect(requestSpy).not.toHaveBeenCalled();
      expect(mailerService.sendSuccess).not.toHaveBeenCalled();
    });

    it('should process job on upstream status that is not 502, 503 or 504', async () => {
      const job = makeJob({ id: 'dbId' });
      const req = Object.assign(new Request(), {
        httpMethod: 'POST',
        outboundUrl: 'sampleUrl',
      });
      const dbFindSpy = jest
        .spyOn(requestDBService, 'findOne')
        .mockResolvedValueOnce(req);
      const requestSpy = jest
        .spyOn(requestPreparerService, 'sendOutboundSiebelRequest')
        .mockImplementationOnce(async () => {
          throw new AxiosError('Bad Request', '400', undefined, undefined, {
            status: 400,
            statusText: 'Bad Request',
            data: {},
            headers: {},
            config: { headers: {} as AxiosRequestHeaders },
          });
        });
      await outboundQueueWorker.processSiebel(job as unknown as Job);
      expect(dbFindSpy).toHaveBeenCalledTimes(1);
      expect(dbFindSpy).toHaveBeenCalledWith(job.data.id);
      expect(requestSpy).toHaveBeenCalledTimes(1);
      expect(requestSpy).toHaveBeenCalledWith(req);
    });

    it.each([[502], [503], [504], [null]])(
      'should rate limit the queue on 502, 503, 504 or connection error',
      async (status) => {
        const job = makeJob({ id: 'dbId' });
        const req = Object.assign(new Request(), {
          httpMethod: 'POST',
          outboundUrl: 'sampleUrl',
        });
        const dbFindSpy = jest
          .spyOn(requestDBService, 'findOne')
          .mockResolvedValueOnce(req);
        const requestSpy = jest
          .spyOn(requestPreparerService, 'sendOutboundSiebelRequest')
          .mockImplementationOnce(async () => {
            throw new AxiosError(
              'Failed',
              Number.isInteger(status) ? `${status}` : '',
              undefined,
              undefined,
              {
                status: status,
                statusText: 'Failed',
                data: {},
                headers: {},
                config: { headers: {} as AxiosRequestHeaders },
              },
            );
          });
        const rateLimitSpy = jest.spyOn(queue, 'rateLimit');
        await expect(
          outboundQueueWorker.processSiebel(job as unknown as Job),
        ).rejects.toHaveProperty('name', Worker.RateLimitError().name);
        expect(rateLimitSpy).toHaveBeenCalledTimes(1);
        expect(rateLimitSpy).toHaveBeenCalledWith(2000);
        expect(dbFindSpy).toHaveBeenCalledTimes(1);
        expect(dbFindSpy).toHaveBeenCalledWith(job.data.id);
        expect(requestSpy).toHaveBeenCalledTimes(1);
        expect(requestSpy).toHaveBeenCalledWith(req);
      },
    );

    it('should fail the job without blocking the queue on a non-upstream error', async () => {
      const job = makeJob({ id: 'dbId' });
      const req = Object.assign(new Request(), {
        httpMethod: 'POST',
        outboundUrl: 'sampleUrl',
      });
      const dbFindSpy = jest
        .spyOn(requestDBService, 'findOne')
        .mockResolvedValueOnce(req);
      const requestSpy = jest
        .spyOn(requestPreparerService, 'sendOutboundSiebelRequest')
        .mockImplementationOnce(async () => {
          throw new Error('Upstream auth failed');
        });
      const rateLimitSpy = jest.spyOn(queue, 'rateLimit');
      await expect(
        outboundQueueWorker.processSiebel(job as unknown as Job),
      ).rejects.toHaveProperty('message', 'Upstream auth failed');
      expect(rateLimitSpy).not.toHaveBeenCalled();
      expect(dbFindSpy).toHaveBeenCalledTimes(1);
      expect(dbFindSpy).toHaveBeenCalledWith(job.data.id);
      expect(requestSpy).toHaveBeenCalledTimes(1);
      expect(requestSpy).toHaveBeenCalledWith(req);
    });
  });

  describe('onFailed tests', () => {
    it('should not alert the admin while attempts remain', async () => {
      const job = mock<Job>({ id: 'reqId' });
      job.attemptsMade = 2;
      job.opts = { attempts: 10 };
      await outboundQueueWorker.onFailed(
        job as unknown as Job,
        new Error('transient'),
      );
      expect(mailerService.sendAdminAlert).not.toHaveBeenCalled();
    });

    it('should alert the admin once attempts are exhausted', async () => {
      const job = mock<Job>({ id: 'reqId' });
      job.attemptsMade = 10;
      job.opts = { attempts: 10 };
      await outboundQueueWorker.onFailed(
        job as unknown as Job,
        new Error('bad data'),
      );
      expect(mailerService.sendAdminAlert).toHaveBeenCalledTimes(1);
      expect(mailerService.sendAdminAlert).toHaveBeenCalledWith(
        expect.stringContaining('permanently failed'),
        expect.stringContaining('reqId'),
      );
    });
  });
});
