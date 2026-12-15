import { Test, TestingModule } from '@nestjs/testing';
import { NatsService } from './nats.service';
import configuration from '../../configuration/configuration';
import { ConfigModule } from '@nestjs/config';
import * as NatsWS from 'nats.ws';
import { mock } from '@suites/doubles.jest';

describe('NatsService', () => {
  let service: NatsService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ load: [configuration] })],
      providers: [NatsService],
    }).compile();

    service = module.get<NatsService>(NatsService);
    jest.clearAllMocks();
    jest.useFakeTimers();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('startConnect tests', () => {
    const mockConnection = (consumers: object, get = jest.fn()) => {
      const natsConnection = mock<NatsWS.NatsConnection>({
        jetstream: () => {
          return mock<NatsWS.JetStreamClient>({
            consumers: { get },
            jetstreamManager: async () => {
              return mock<NatsWS.JetStreamManager>({ consumers });
            },
          });
        },
        drain: jest.fn(),
      });
      jest.spyOn(NatsWS, 'connect').mockResolvedValueOnce(natsConnection);
    };

    it('creates the durable consumer and gets it by durable name', async () => {
      const add = jest.fn();
      const get = jest.fn();
      mockConnection(
        { info: jest.fn().mockRejectedValue(new Error('not found')), add },
        get,
      );
      await service.startConnect();
      expect(add).toHaveBeenCalledWith(
        service['streamName'],
        expect.objectContaining({
          ack_policy: 'explicit',
          durable_name: service['durableName'],
          filter_subjects: service.filterSubjects,
        }),
      );
      expect(get).toHaveBeenCalledWith(
        service['streamName'],
        service['durableName'],
      );
      expect(process.exitCode).toBe(undefined);
    });

    it('updates filter subjects when the durable consumer already exists', async () => {
      const add = jest.fn();
      const update = jest.fn();
      mockConnection({ info: jest.fn().mockResolvedValue({}), add, update });
      await service.startConnect();
      expect(add).not.toHaveBeenCalled();
      expect(update).toHaveBeenCalledWith(
        service['streamName'],
        service['durableName'],
        { filter_subjects: service.filterSubjects },
      );
      expect(process.exitCode).toBe(undefined);
    });

    it('should set exit code to 1 on error', async () => {
      const connectSpy = jest
        .spyOn(NatsWS, 'connect')
        .mockRejectedValueOnce(new Error('Connection failed'));
      await service.startConnect();
      expect(connectSpy).toHaveBeenCalledTimes(1);
      expect(process.exitCode).toBe(1);
      process.exitCode = undefined;
    });
  });
});
