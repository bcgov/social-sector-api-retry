import {
  Injectable,
  Logger,
  OnApplicationShutdown,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AckPolicy, NatsConnection, nkeyAuthenticator } from 'nats';
// eslint-disable-next-line @typescript-eslint/no-require-imports
globalThis.WebSocket = require('websocket').w3cwebsocket;
import { connect, Consumer, JetStreamClient, JetStreamManager } from 'nats.ws';

@Injectable()
export class NatsService implements OnModuleInit, OnApplicationShutdown {
  private natsConnection: NatsConnection;
  private jetstream: JetStreamClient;
  private jetstreamManager: JetStreamManager;
  pullConsumer: Consumer;
  private readonly host;
  private readonly nkeySeed;
  private readonly streamName;
  private readonly durableName;
  filterSubjects;
  maxMessages;
  sourceFilter;
  reconnectTimeWait;
  maxReconnectAttempts;
  pollingWait;

  private readonly logger = new Logger(NatsService.name);

  constructor(private readonly configService: ConfigService) {
    const nkeySeedValue = this.configService.get<string>('nats.nkeySeedValue');
    this.host = this.configService.get<string>('nats.host');
    this.nkeySeed = new TextEncoder().encode(nkeySeedValue);
    this.streamName = this.configService.get<string>('nats.streamName');
    this.sourceFilter = this.configService.get<string>('nats.sourceFilter');
    this.durableName = this.configService.get<string>('nats.durableName');
    this.filterSubjects = this.configService.get<Array<string>>(
      'nats.filterSubjects',
    );
    this.maxMessages = this.configService.get<number>('nats.maxMessages');
    this.reconnectTimeWait = this.configService.get<number>(
      'nats.reconnectTimeWait',
    );
    this.maxReconnectAttempts = this.configService.get<number>(
      'nats.maxReconnectAttempts',
    );
    this.pollingWait = this.configService.get<number>('nats.pollingWait');
  }

  async onModuleInit() {
    await this.startConnect();
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  async onApplicationShutdown(signal?: string) {
    await this.natsConnection.drain(); // drains the connection safely on shutdown
  }

  async startConnect(): Promise<void> {
    try {
      this.logger.log('Attempting NATS connection...');
      this.natsConnection = await connect({
        servers: [this.host],
        reconnectTimeWait: this.reconnectTimeWait,
        authenticator: nkeyAuthenticator(this.nkeySeed),
        maxReconnectAttempts: this.maxReconnectAttempts,
      });
      this.logger.log('Accessing Jetstream...');
      this.jetstream = this.natsConnection.jetstream();
      this.logger.log('Getting Jetstream Manager...');
      this.jetstreamManager = await this.jetstream.jetstreamManager();
      await this.ensureDurableConsumer();
      this.logger.log(
        `Getting consumer: stream = ${this.streamName}, durable name = ${this.durableName}...`,
      );
      // Passing the durable name (a string) returns the existing durable consumer, whose
      // acknowledged position is kept by the server across restarts. Passing an options
      // object would instead create an ephemeral ordered consumer that replays the whole
      // stream every time the pod starts.
      this.pullConsumer = await this.jetstream.consumers.get(
        this.streamName,
        this.durableName,
      );
    } catch (error) {
      this.logger.fatal(`NATS connection failed`);
      this.logger.fatal(error);
      process.exitCode = 1;
    }
  }

  // Creates the durable consumer, or updates its filter subjects if it already exists
  // (e.g. it was created earlier without them, or the configured forms changed)
  private async ensureDurableConsumer(): Promise<void> {
    const consumers = this.jetstreamManager.consumers;
    const existing = await consumers
      .info(this.streamName, this.durableName)
      .catch(() => null);
    if (existing) {
      await consumers.update(this.streamName, this.durableName, {
        filter_subjects: this.filterSubjects,
      });
      return;
    }
    await consumers.add(this.streamName, {
      ack_policy: AckPolicy.Explicit,
      durable_name: this.durableName,
      filter_subjects: this.filterSubjects,
    });
  }
}
