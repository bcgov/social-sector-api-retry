import { Test } from '@nestjs/testing';
import { Worker } from 'bullmq';
import { DatabaseOutageService } from './database-outage.service';
import { MailerService } from '../mailer/mailer.service';

describe('DatabaseOutageService', () => {
  let service: DatabaseOutageService;
  const mailer = { sendAdminAlert: jest.fn() };
  const client = { set: jest.fn(), expire: jest.fn() };
  const queue: any = {
    name: 'outbound',
    client: Promise.resolve(client),
    rateLimit: jest.fn(),
  };

  beforeEach(async () => {
    const module = await Test.createTestingModule({
      providers: [
        DatabaseOutageService,
        { provide: MailerService, useValue: mailer },
      ],
    }).compile();
    service = module.get(DatabaseOutageService);
  });

  afterEach(() => jest.clearAllMocks());

  const block = () =>
    expect(service.blockQueue(queue, new Error('down'))).rejects.toHaveProperty(
      'name',
      Worker.RateLimitError().name,
    );

  it('should alert and rate limit on the first error of an outage', async () => {
    client.set.mockResolvedValueOnce('OK');
    await block();
    expect(mailer.sendAdminAlert).toHaveBeenCalledTimes(1);
    expect(queue.rateLimit).toHaveBeenCalledWith(300000);
    expect(client.expire).not.toHaveBeenCalled();
  });

  it('should rate limit without alerting again while the outage continues', async () => {
    client.set.mockResolvedValueOnce(null);
    await block();
    expect(mailer.sendAdminAlert).not.toHaveBeenCalled();
    expect(client.expire).toHaveBeenCalledTimes(1);
    expect(queue.rateLimit).toHaveBeenCalledWith(300000);
  });

  it('should alert if the outage state cannot be read', async () => {
    client.set.mockRejectedValueOnce(new Error('redis'));
    await block();
    expect(mailer.sendAdminAlert).toHaveBeenCalledTimes(1);
  });
});
