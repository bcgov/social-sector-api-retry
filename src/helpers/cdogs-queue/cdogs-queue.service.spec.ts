import { Test, TestingModule } from '@nestjs/testing';
import { getQueueToken } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import { CdogsQueueService } from './cdogs-queue.service';

describe('CdogsQueueService', () => {
  let service: CdogsQueueService;
  const mockQueue: any = { add: jest.fn() };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CdogsQueueService,
        { provide: getQueueToken('cdogs'), useValue: mockQueue },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn(
              (key: string) =>
                ({
                  'cdogs.queueOptions.backoffDelayMs': 1000,
                  'cdogs.queueOptions.maxAttempts': 4,
                })[key],
            ),
          },
        },
      ],
    }).compile();
    service = module.get(CdogsQueueService);
    jest.clearAllMocks();
  });

  it('queues only the request id, keyed by it, with retries for unexpected errors', async () => {
    await service.addRequestToCdogsQueue('requestId');
    expect(mockQueue.add).toHaveBeenCalledWith(
      'cdogs',
      { id: 'requestId' },
      {
        attempts: 4,
        backoff: { type: 'fixed', delay: 1000 },
        jobId: 'requestId',
        removeOnComplete: true,
        removeOnFail: true,
      },
    );
  });
});
