import { Test, TestingModule } from '@nestjs/testing';
import { getQueueToken } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import { AxiosError, AxiosRequestHeaders } from 'axios';
import { Job, UnrecoverableError, Worker } from 'bullmq';
import { CdogsQueueWorker } from './cdogs-queue.worker';
import { RequestDBService } from '../../db/request.service';
import { Request } from '../../db/entities/request.entity';
import { CdogsService } from '../../external-api/cdogs/cdogs.service';
import { RequestPreparerService } from '../../external-api/request-preparer/request-preparer.service';
import { OutboundQueueService } from '../outbound-queue/outbound-queue.service';
import { MailerService } from '../mailer/mailer.service';
import { DatabaseOutageService } from '../database-outage/database-outage.service';
import {
  chefsRetryWaitSeconds,
  exportedTemplatePlaceholder,
  maxFileSizeBytes,
} from '../../common/constants/parameter-constants';

const axiosError = (status?: number) =>
  new AxiosError(
    'failed',
    undefined,
    undefined,
    undefined,
    status
      ? {
          status,
          statusText: 'error',
          data: {},
          headers: {},
          config: { headers: {} as AxiosRequestHeaders },
        }
      : undefined,
  );

describe('CdogsQueueWorker', () => {
  let worker: CdogsQueueWorker;
  const retryDelayMs = 2000;
  const template = {
    id: 'templateId',
    filename: 'template.docx',
    fileType: 'docx',
    templateBase64: 'dGVtcGxhdGU=',
  };
  const chefsResponse = {
    submission: {
      confirmationId: 'ABC123',
      submission: { data: { field: 'value', 'Nested.field': 'nested' } },
    },
    version: { version: 3 },
  };
  const pendingRequest = () =>
    Object.assign(new Request(), {
      id: 'requestId',
      upstreamType: 'siebel',
      idir: 'idir',
      email: 'email',
      firstName: 'First',
      lastName: 'Last',
      webhookBody: JSON.stringify({
        meta: { formId: 'formId', submissionId: 'submissionId' },
      }),
      body: JSON.stringify({
        Name: 'name',
        File: exportedTemplatePlaceholder,
      }),
    });
  const makeJob = (data: object = { id: 'requestId' }) => {
    const job = { id: 'requestId', name: 'cdogs', data } as unknown as Job;
    return job;
  };

  const mockQueue: any = { rateLimit: jest.fn(), add: jest.fn() };
  const requestDBService = {
    findOne: jest.fn(),
    updateBody: jest.fn(),
  };
  const cdogsService = { renderPdf: jest.fn() };
  const requestPreparerService = {
    getFormDocumentTemplate: jest.fn(),
    getFormSubmissionPayload: jest.fn(),
  };
  const outboundQueueService = { addRequestToTypeQueue: jest.fn() };
  const mailerService = { sendAdminAlert: jest.fn() };
  const databaseOutageService = { blockQueue: jest.fn() };

  beforeEach(async () => {
    jest.resetAllMocks();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CdogsQueueWorker,
        { provide: getQueueToken('cdogs'), useValue: mockQueue },
        { provide: RequestDBService, useValue: requestDBService },
        { provide: CdogsService, useValue: cdogsService },
        { provide: RequestPreparerService, useValue: requestPreparerService },
        { provide: OutboundQueueService, useValue: outboundQueueService },
        { provide: MailerService, useValue: mailerService },
        { provide: DatabaseOutageService, useValue: databaseOutageService },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string) =>
              key === 'cdogs.queueOptions.retryDelayMs'
                ? retryDelayMs
                : undefined,
            ),
          },
        },
      ],
    }).compile();
    worker = module.get(CdogsQueueWorker);
    requestPreparerService.getFormDocumentTemplate.mockResolvedValue(template);
    requestPreparerService.getFormSubmissionPayload.mockResolvedValue({
      data: chefsResponse,
    });
    cdogsService.renderPdf.mockResolvedValue(Buffer.from('pdf'));
  });

  it('generates the PDF, inserts it in the body and adds the request to the outbound queue', async () => {
    const request = pendingRequest();
    requestDBService.findOne.mockResolvedValue(request);
    await worker.process(makeJob());
    expect(cdogsService.renderPdf).toHaveBeenCalledWith({
      templateContent: template.templateBase64,
      templateFileType: 'docx',
      reportName: 'Form Submission ABC123.pdf',
      data: {
        field: 'value',
        'Nested.field': 'nested',
        __chefs: {
          submissionId: 'submissionId',
          confirmationId: 'ABC123',
          formVersion: 3,
        },
        __meta: {
          formId: 'formId',
          submissionId: 'submissionId',
          confirmationId: 'ABC123',
          submittedBy: {
            idir: 'idir',
            email: 'email',
            firstName: 'First',
            lastName: 'Last',
          },
        },
      },
    });
    expect(requestDBService.updateBody).toHaveBeenCalledWith(
      'requestId',
      JSON.stringify({
        Name: 'name',
        File: Buffer.from('pdf').toString('base64'),
      }),
    );
    expect(outboundQueueService.addRequestToTypeQueue).toHaveBeenCalledWith({
      id: 'requestId',
      upstreamType: 'siebel',
    });
  });

  it('only adds the request to the outbound queue when the PDF was already inserted', async () => {
    requestDBService.findOne.mockResolvedValue(
      Object.assign(pendingRequest(), { body: '{"File":"base64"}' }),
    );
    await worker.process(makeJob());
    expect(cdogsService.renderPdf).not.toHaveBeenCalled();
    expect(requestDBService.updateBody).not.toHaveBeenCalled();
    expect(outboundQueueService.addRequestToTypeQueue).toHaveBeenCalledTimes(1);
  });

  it('does nothing if the request no longer exists', async () => {
    requestDBService.findOne.mockResolvedValue(null);
    await worker.process(makeJob());
    expect(outboundQueueService.addRequestToTypeQueue).not.toHaveBeenCalled();
  });

  it.each([[429], [502], [503], [504], [undefined]])(
    'rate limits the queue for the CDOGS delay when CDOGS is unavailable (status %s)',
    async (status) => {
      requestDBService.findOne.mockResolvedValue(pendingRequest());
      cdogsService.renderPdf.mockRejectedValue(axiosError(status));
      await expect(worker.process(makeJob())).rejects.toHaveProperty(
        'name',
        Worker.RateLimitError().name,
      );
      expect(mockQueue.rateLimit).toHaveBeenCalledWith(retryDelayMs);
      expect(outboundQueueService.addRequestToTypeQueue).not.toHaveBeenCalled();
    },
  );

  it('rate limits the queue for the CHEFS delay when CHEFS is unavailable', async () => {
    requestDBService.findOne.mockResolvedValue(pendingRequest());
    requestPreparerService.getFormSubmissionPayload.mockRejectedValue(
      axiosError(503),
    );
    await expect(worker.process(makeJob())).rejects.toHaveProperty(
      'name',
      Worker.RateLimitError().name,
    );
    expect(mockQueue.rateLimit).toHaveBeenCalledWith(
      chefsRetryWaitSeconds * 1000,
    );
    expect(cdogsService.renderPdf).not.toHaveBeenCalled();
  });

  it('fails the attempt without rate limiting when CDOGS rejects the template', async () => {
    requestDBService.findOne.mockResolvedValue(pendingRequest());
    const error = axiosError(400);
    cdogsService.renderPdf.mockRejectedValue(error);
    await expect(worker.process(makeJob())).rejects.toBe(error);
    expect(mockQueue.rateLimit).not.toHaveBeenCalled();
    expect(outboundQueueService.addRequestToTypeQueue).not.toHaveBeenCalled();
  });

  it('fails permanently if the PDF is too large', async () => {
    requestDBService.findOne.mockResolvedValue(pendingRequest());
    cdogsService.renderPdf.mockResolvedValue(
      Buffer.alloc(maxFileSizeBytes + 1),
    );
    await expect(worker.process(makeJob())).rejects.toBeInstanceOf(
      UnrecoverableError,
    );
    expect(requestDBService.updateBody).not.toHaveBeenCalled();
  });

  it('fails permanently if the form no longer has a template', async () => {
    requestDBService.findOne.mockResolvedValue(pendingRequest());
    requestPreparerService.getFormDocumentTemplate.mockResolvedValue(null);
    await expect(worker.process(makeJob())).rejects.toBeInstanceOf(
      UnrecoverableError,
    );
    expect(cdogsService.renderPdf).not.toHaveBeenCalled();
  });

  it('blocks the queue and alerts the admin on a database connection error', async () => {
    const error = Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
    requestDBService.findOne.mockRejectedValue(error);
    databaseOutageService.blockQueue.mockRejectedValue(Worker.RateLimitError());
    await expect(worker.process(makeJob())).rejects.toHaveProperty(
      'name',
      Worker.RateLimitError().name,
    );
    expect(databaseOutageService.blockQueue).toHaveBeenCalledWith(
      mockQueue,
      error,
    );
  });

  it('throws on an invalid job type', async () => {
    await expect(
      worker.process({ name: 'other' } as unknown as Job),
    ).rejects.toHaveProperty(
      'message',
      'No processor defined for job with name: other',
    );
  });

  describe('onFailed', () => {
    it('does not alert the admin while attempts remain', async () => {
      await worker.onFailed(
        { id: 'requestId', attemptsMade: 1, opts: { attempts: 3 } } as Job,
        new Error('bad'),
      );
      expect(mailerService.sendAdminAlert).not.toHaveBeenCalled();
    });

    it.each([
      ['attempts are exhausted', new Error('bad')],
      ['the error is unrecoverable', new UnrecoverableError('bad')],
    ])('alerts the admin once %s', async (_description, error) => {
      await worker.onFailed(
        { id: 'requestId', attemptsMade: 3, opts: { attempts: 3 } } as Job,
        error,
      );
      expect(mailerService.sendAdminAlert).toHaveBeenCalledTimes(1);
    });
  });
});
