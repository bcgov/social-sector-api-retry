import { Test, TestingModule } from '@nestjs/testing';
import { RequestDBService } from './request.service';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { Request } from './entities/request.entity';
import { OutboundQueueService } from '../helpers/outbound-queue/outbound-queue.service';
import { CdogsQueueService } from '../helpers/cdogs-queue/cdogs-queue.service';
import { exportedTemplatePlaceholder } from '../common/constants/parameter-constants';

describe('RequestDBService', () => {
  let service: RequestDBService;
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  let repository: Repository<Request>;
  const mockQueue: any = {
    add: jest.fn(),
    process: jest.fn(),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        RequestDBService,
        { provide: getRepositoryToken(Request), useValue: {} },
        { provide: DataSource, useValue: {} },
        { provide: OutboundQueueService, useValue: {} },
        {
          provide: CdogsQueueService,
          useValue: { addRequestToCdogsQueue: jest.fn() },
        },
      ],
    })
      .overrideProvider('BullQueue_outbound')
      .useValue(mockQueue)
      .compile();

    service = module.get<RequestDBService>(RequestDBService);
    repository = module.get<Repository<Request>>(getRepositoryToken(Request));
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });
  describe('updateAndAddToQueue', () => {
    const repo = {
      create: jest.fn((dto) => dto),
      update: jest.fn(),
      findOneBy: jest.fn(),
    };
    const queryRunner = {
      connect: jest.fn(),
      startTransaction: jest.fn(),
      commitTransaction: jest.fn(),
      rollbackTransaction: jest.fn(),
      release: jest.fn(),
    };
    const outboundQueueService = { addRequestToTypeQueue: jest.fn() };
    const cdogsQueueService = { addRequestToCdogsQueue: jest.fn() };
    let queueService: RequestDBService;

    beforeEach(async () => {
      jest.clearAllMocks();
      const module: TestingModule = await Test.createTestingModule({
        providers: [
          RequestDBService,
          { provide: getRepositoryToken(Request), useValue: repo },
          {
            provide: DataSource,
            useValue: { createQueryRunner: () => queryRunner },
          },
          { provide: OutboundQueueService, useValue: outboundQueueService },
          { provide: CdogsQueueService, useValue: cdogsQueueService },
        ],
      }).compile();
      queueService = module.get(RequestDBService);
    });

    it('adds a request whose body has the PDF placeholder to the cdogs queue only', async () => {
      const request = {
        id: 'requestId',
        body: JSON.stringify({ File: exportedTemplatePlaceholder }),
      };
      repo.findOneBy.mockResolvedValue(request);
      await queueService.updateAndAddToQueue({} as any, 'requestId');
      expect(cdogsQueueService.addRequestToCdogsQueue).toHaveBeenCalledWith(
        'requestId',
      );
      expect(outboundQueueService.addRequestToTypeQueue).not.toHaveBeenCalled();
    });

    it('adds any other request to the outbound queue only', async () => {
      const request = { id: 'requestId', body: JSON.stringify({ a: 'b' }) };
      repo.findOneBy.mockResolvedValue(request);
      await queueService.updateAndAddToQueue({} as any, 'requestId');
      expect(outboundQueueService.addRequestToTypeQueue).toHaveBeenCalledWith(
        request,
      );
      expect(cdogsQueueService.addRequestToCdogsQueue).not.toHaveBeenCalled();
    });
  });
});
