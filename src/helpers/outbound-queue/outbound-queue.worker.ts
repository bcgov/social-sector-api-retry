import {
  InjectQueue,
  OnWorkerEvent,
  Processor,
  WorkerHost,
} from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job, Queue, UnrecoverableError, Worker } from 'bullmq';
import { RequestPreparerService } from '../../external-api/request-preparer/request-preparer.service';
import { RequestDBService } from '../../db/request.service';
import { HttpStatusCode, isAxiosError } from 'axios';
import { ConfigService } from '@nestjs/config';
import { UpstreamType } from '../../common/constants/enumerations';
import { MailerService } from '../mailer/mailer.service';
import { PdfAttachmentService } from '../pdf-attachment/pdf-attachment.service';
import { isDatabaseConnectionError } from '../utilities/database-errors';
import { DatabaseOutageService } from '../database-outage/database-outage.service';

/*
	When Siebel is unreachable (connection error, 502, 503 or 504) the queue is rate limited for
	retryDelayMs using BullMQ's manual rate limit (queue.rateLimit + Worker.RateLimitError). The limit is a Redis key with
	a TTL, so it applies to all workers and pods, expires on its own (nothing is left paused if a pod dies), and the job
	that hit it is returned to the queue without consuming an attempt.
	The worker needs a limiter option for BullMQ to honour the key; the values are deliberately high so that no
	throttling happens besides the manual limit.
	If the database cannot be reached the queue is blocked the same way and the admin is alerted once per outage
	(see DatabaseOutageService).
	Any other unexpected error fails the job normally. Once its attempts are exhausted the job is removed from the queue,
	the DB entry is preserved and the admin is alerted.
*/

@Processor('outbound', { limiter: { max: 1_000_000, duration: 1000 } })
export class OutboundQueueWorker extends WorkerHost {
  queueDelay: number;
  private readonly unavailableStatuses: number[] = [
    HttpStatusCode.BadGateway,
    HttpStatusCode.ServiceUnavailable,
    HttpStatusCode.GatewayTimeout,
  ];

  constructor(
    private readonly requestPreparerService: RequestPreparerService,
    private readonly requestDBservice: RequestDBService,
    @InjectQueue('outbound') private readonly outboundQueue: Queue,
    private readonly configService: ConfigService,
    private readonly mailerService: MailerService,
    private readonly databaseOutageService: DatabaseOutageService,
    private readonly pdfAttachmentService: PdfAttachmentService,
  ) {
    super();
    this.queueDelay = this.configService.get<number>(
      'siebel.queueOptions.retryDelayMs',
    );
  }

  private readonly logger = new Logger(OutboundQueueWorker.name);
  async process(job: Job<any, any, string>): Promise<any> {
    switch (job.name) {
      case UpstreamType.Siebel:
        try {
          await this.processSiebel(job);
        } catch (error) {
          if (isDatabaseConnectionError(error)) {
            await this.databaseOutageService.blockQueue(
              this.outboundQueue,
              error,
            );
          }
          throw error;
        }
        return;
      default:
        throw new Error(`No processor defined for job with name: ${job.name}`);
    }
  }

  async processSiebel(job: Job<any, any, string>) {
    // Fetch request information
    const requestData = await this.requestDBservice.findOne(job.data.id);
    // Set once Siebel has accepted the request, so a retry never sends it again
    const siebelResult: { status: number; data: string | object } | undefined =
      job.data.siebelResult;
    if (siebelResult && !requestData) {
      this.logger.log(
        `Upstream request with id '${job.data.id}' was already sent and removed, nothing to do`,
      );
      return;
    }
    let statusCode = siebelResult?.status,
      responseData = siebelResult?.data,
      errorMessage = ``;
    if (siebelResult) {
      this.logger.log(
        `Upstream request with id '${job.data.id}' was already sent, skipping to completion`,
      );
    } else {
      // Try upstream request
      let response;
      try {
        response =
          await this.requestPreparerService.sendOutboundSiebelRequest(
            requestData,
          );
      } catch (error) {
        if (isAxiosError(error)) {
          // error.status is not always set; fall back to error.response.status
          const axiosStatus = error.status ?? error.response?.status;
          if (!axiosStatus) {
            this.logger.error(
              `Upstream request failed to connect with message: ${error.message}`,
            );
            // network / connection error
            await this.blockQueue();
          } else if (this.unavailableStatuses.includes(axiosStatus)) {
            this.logger.error(
              `Upstream request status ${axiosStatus}, failed with message: ${error.message}`,
            );
            // bad gateway, service unavailable or gateway timeout
            await this.blockQueue();
          }
          statusCode = axiosStatus;
          errorMessage = error.message;
          this.logger.error({
            msg: error.message,
            errorDetails: error.response?.data,
            stack: error.stack,
            cause: error.cause,
          });
        } else {
          // Not an upstream availability problem (e.g. bad data or form setup); uses an attempt
          this.logger.error(error);
          throw error;
        }
      }
      if (!statusCode) {
        statusCode = response.status;
        responseData = response.data;
      }
      // TODO: Remove before any prod release
      console.log(`Status: ${response?.status}`);
      console.log('Response data:');
      console.log(response?.data);
    }
    // Else, email result and succeed job (regardless of email success)
    if (statusCode >= 300) {
      await this.mailerService.sendFail(
        requestData.email,
        requestData.id,
        statusCode.toString(),
        errorMessage,
      );
      this.logger.log(
        `Upstream request with id '${job.data.id}' had error with status ${statusCode.toString()}, preserving DB entry`,
      );
    } else {
      if (!siebelResult) {
        await this.recordSiebelSuccess(job, statusCode, responseData);
      }
      // Remove before emailing: if removal fails the retry skips the upstream request and
      // repeats only the removal, and the success email is sent exactly once
      await this.requestDBservice.remove(job.data.id);
      await this.mailerService.sendSuccess(
        requestData.email,
        requestData.id,
        responseData ?? 'unknown',
      );
      this.logger.log(`Completed upstream request with id '${job.data.id}'`);
      // Best effort and never throws, so it can't fail or retry a job whose record already exists upstream.
      // Done after the DB entry is removed so a slow or failing attachment can't cause a duplicate record.
      await this.pdfAttachmentService.createFormPdfAttachment(requestData, {
        status: statusCode,
        data: responseData,
      });
    }
  }

  // Persists the upstream result on the job so retries after this point don't resend the request
  private async recordSiebelSuccess(
    job: Job<any, any, string>,
    status: number,
    data: string | object,
  ) {
    try {
      await job.updateData({ ...job.data, siebelResult: { status, data } });
    } catch (error) {
      this.logger.error(
        `Failed to record the upstream result for request '${job.data.id}'; a retry may resend it: ${error}`,
      );
    }
  }

  // Rate limits the queue for all workers and returns the current job to the queue without consuming an attempt
  private async blockQueue(): Promise<never> {
    this.logger.error(`Blocking queue for ${this.queueDelay} milliseconds.`);
    await this.outboundQueue.rateLimit(this.queueDelay);
    throw Worker.RateLimitError();
  }

  @OnWorkerEvent('failed')
  async onFailed(job: Job<any, any, string>, error: Error) {
    const attemptsMade = job.attemptsMade;
    const maxAttempts = job.opts?.attempts ?? 1;
    const isPermanentFailure =
      attemptsMade >= maxAttempts || error instanceof UnrecoverableError;
    if (!isPermanentFailure) {
      this.logger.error(
        `Outbound job with id '${job.id}' failed on attempt ${attemptsMade} of ${maxAttempts} and will be retried. Failure reason: ${error?.message}`,
        error?.stack,
      );
      return;
    }
    this.logger.error(
      `Outbound job with id '${job.id}' permanently failed after ${attemptsMade} attempt(s) and will not be retried automatically. The DB entry is preserved. Failure reason: ${error?.message}`,
      error?.stack,
    );
    // Best-effort notification only: sendAdminAlert never throws
    await this.mailerService.sendAdminAlert(
      `Retry Mechanism Alert: Outbound job permanently failed`,
      `Outbound job with request id '${job.id}' permanently failed after ${attemptsMade} attempt(s) and will not be retried automatically.\n` +
        `The request is still in the DB and can be re-queued once the cause is fixed.\n` +
        `Failure reason: ${error?.message}`,
    );
  }
}
