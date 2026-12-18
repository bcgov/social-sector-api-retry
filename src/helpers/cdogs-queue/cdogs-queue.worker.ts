import {
  InjectQueue,
  OnWorkerEvent,
  Processor,
  WorkerHost,
} from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HttpStatusCode, isAxiosError } from 'axios';
import { Job, Queue, UnrecoverableError, Worker } from 'bullmq';
import {
  exportedTemplatePlaceholder,
  maxFileSizeBytes,
} from '../../common/constants/parameter-constants';
import { Request } from '../../db/entities/request.entity';
import { RequestDBService } from '../../db/request.service';
import { CdogsService } from '../../external-api/cdogs/cdogs.service';
import {
  FormDocumentTemplate,
  RequestPreparerService,
} from '../../external-api/request-preparer/request-preparer.service';
import { DatabaseOutageService } from '../database-outage/database-outage.service';
import { MailerService } from '../mailer/mailer.service';
import { OutboundQueueService } from '../outbound-queue/outbound-queue.service';
import { blockQueueIfChefsUnavailable } from '../utilities/chefs-errors';
import { isDatabaseConnectionError } from '../utilities/database-errors';
import { cdogsJobName } from './cdogs-queue.service';

/*
	Requests that need a PDF in their upstream body (see InboundQueueWorker) go through this queue before the outbound queue;
	requests that don't never enter it. A request is pending while its body still has the placeholder the PDF replaces. The
	worker reads the submission and the form's template (cached) from CHEFS, generates the PDF with CDOGS and stores it in the
	body. Generating the PDF and handing the request to the outbound queue are safe to repeat: once the body is updated the
	placeholder is gone, and outbound jobs are keyed by request id.

	When CHEFS is rate limiting or unavailable (connection error, 429, 502, 503 or 504), the queue is rate limited for the
	time CHEFS asks for (or chefsRetryWaitSeconds), in the same way as when CDOGS is unavailable (below).

	When CDOGS is unavailable (connection error, 429, 502, 503 or 504) the queue is rate limited for retryDelayMs using
	BullMQ's manual rate limit (queue.rateLimit + Worker.RateLimitError), which applies to all workers and pods, expires on
	its own, and returns the job to the queue without consuming an attempt. The worker needs a limiter option for BullMQ to
	honour the key; the values are deliberately high so that no throttling happens besides the manual limit.
	If the database cannot be reached the queue is blocked the same way and the admin is alerted once per outage
	(see DatabaseOutageService).
	Any other unexpected error fails the job normally. Once its attempts are exhausted the job is removed from the queue,
	the DB entry is preserved (it is not sent upstream) and the admin is alerted.
*/

@Processor('cdogs', { limiter: { max: 1_000_000, duration: 1000 } })
export class CdogsQueueWorker extends WorkerHost {
  queueDelay: number;
  private readonly unavailableStatuses: number[] = [
    HttpStatusCode.TooManyRequests,
    HttpStatusCode.BadGateway,
    HttpStatusCode.ServiceUnavailable,
    HttpStatusCode.GatewayTimeout,
  ];

  constructor(
    private readonly requestDBService: RequestDBService,
    private readonly cdogsService: CdogsService,
    private readonly requestPreparerService: RequestPreparerService,
    private readonly outboundQueueService: OutboundQueueService,
    @InjectQueue('cdogs') private readonly cdogsQueue: Queue,
    private readonly configService: ConfigService,
    private readonly mailerService: MailerService,
    private readonly databaseOutageService: DatabaseOutageService,
  ) {
    super();
    this.queueDelay = this.configService.get<number>(
      'cdogs.queueOptions.retryDelayMs',
    );
  }

  private readonly logger = new Logger(CdogsQueueWorker.name);

  async process(job: Job<any, any, string>): Promise<any> {
    switch (job.name) {
      case cdogsJobName:
        try {
          await this.processCdogs(job);
        } catch (error) {
          if (isDatabaseConnectionError(error)) {
            await this.databaseOutageService.blockQueue(this.cdogsQueue, error);
          }
          throw error;
        }
        return;
      default:
        throw new Error(`No processor defined for job with name: ${job.name}`);
    }
  }

  async processCdogs(job: Job<any, any, string>) {
    const request = await this.requestDBService.findOne(job.data.id);
    if (!request) {
      this.logger.log(
        `Request with id '${job.data.id}' no longer exists, nothing to generate`,
      );
      return;
    }
    // The placeholder is gone if a previous attempt already stored the PDF but failed to queue the request
    if (this.hasPlaceholder(request.body)) {
      await this.generateAndStorePdf(request);
    }
    // Only the id is needed by the outbound worker; the (large) body stays in the DB
    await this.outboundQueueService.addRequestToTypeQueue({
      id: request.id,
      upstreamType: request.upstreamType,
    });
    this.logger.log(
      `Generated PDF for request with id '${request.id}', added to the outbound queue`,
    );
  }

  private async generateAndStorePdf(request: Request) {
    const webhookData = this.parseWebhookBody(request.webhookBody);
    const formId = webhookData?.['meta']?.['formId'];
    let template: FormDocumentTemplate | null;
    let submission: object;
    try {
      template =
        await this.requestPreparerService.getFormDocumentTemplate(formId);
      submission = template
        ? (
            await this.requestPreparerService.getFormSubmissionPayload(
              webhookData,
            )
          ).data
        : undefined;
    } catch (error) {
      await blockQueueIfChefsUnavailable(error, this.cdogsQueue, this.logger);
      throw error; // uses an attempt
    }
    if (!template) {
      throw new UnrecoverableError(
        `Form '${formId}' no longer has a document template to generate the PDF with`,
      );
    }

    let pdf: Buffer;
    try {
      pdf = await this.generatePdf(request, template, submission);
    } catch (error) {
      if (isAxiosError(error)) {
        // error.status is not always set; fall back to error.response.status
        const axiosStatus = error.status ?? error.response?.status;
        if (!axiosStatus || this.unavailableStatuses.includes(axiosStatus)) {
          this.logger.error(
            `CDOGS request failed (${axiosStatus ?? error.message}): ${error.message}`,
          );
          await this.blockQueue();
        }
      }
      throw error; // uses an attempt
    }
    if (pdf.length > maxFileSizeBytes) {
      throw new UnrecoverableError(
        `Generated PDF is ${pdf.length} bytes, which exceeds the ${maxFileSizeBytes} byte limit`,
      );
    }
    const body = this.insertPdfIntoBody(request.body, pdf.toString('base64'));
    await this.requestDBService.updateBody(request.id, body);
  }

  private hasPlaceholder(body: string | undefined): boolean {
    return body?.includes(JSON.stringify(exportedTemplatePlaceholder)) ?? false;
  }

  /**
   * Renders the template with the submission data. The root of the data is the submission's API property names,
   * so templates use {d.<apiPropertyName>}; metadata is under double underscore keys (so it is unlikely to
   * collide with a form field), e.g. {d.__chefs.confirmationId} or {d.__meta.submittedBy.idir}.
   * @param request the request the PDF is for
   * @param template the form's document template
   * @param chefsSubmission the CHEFS response for the submission (submission and form version)
   */
  async generatePdf(
    request: Request,
    template: FormDocumentTemplate,
    chefsSubmission: object,
  ): Promise<Buffer> {
    const webhookMeta = this.parseWebhookBody(request.webhookBody)?.['meta'];
    const confirmationId = chefsSubmission?.['submission']?.['confirmationId'];
    return await this.cdogsService.renderPdf({
      templateContent: template.templateBase64,
      templateFileType: template.fileType,
      reportName: `Form Submission ${confirmationId ?? request.id}.pdf`,
      data: {
        ...chefsSubmission?.['submission']?.['submission']?.['data'],
        __chefs: {
          submissionId: webhookMeta?.['submissionId'],
          confirmationId,
          formVersion: chefsSubmission?.['version']?.['version'],
        },
        __meta: {
          formId: webhookMeta?.['formId'],
          submissionId: webhookMeta?.['submissionId'],
          confirmationId,
          submittedBy: {
            idir: request.idir,
            email: request.email,
            firstName: request.firstName,
            lastName: request.lastName,
          },
        },
      },
    });
  }

  private parseWebhookBody(webhookBody: string | undefined): object {
    try {
      return JSON.parse(webhookBody);
    } catch {
      return undefined;
    }
  }

  // The body is JSON, and the placeholder is a string value in it
  private insertPdfIntoBody(body: string, pdfBase64: string): string {
    return body.replaceAll(JSON.stringify(exportedTemplatePlaceholder), () =>
      JSON.stringify(pdfBase64),
    );
  }

  // Rate limits the queue for all workers and returns the current job to the queue without consuming an attempt
  private async blockQueue(): Promise<never> {
    this.logger.error(`Blocking queue for ${this.queueDelay} milliseconds.`);
    await this.cdogsQueue.rateLimit(this.queueDelay);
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
        `CDOGS job with id '${job.id}' failed on attempt ${attemptsMade} of ${maxAttempts} and will be retried. Failure reason: ${error?.message}`,
        error?.stack,
      );
      return;
    }
    this.logger.error(
      `CDOGS job with id '${job.id}' permanently failed after ${attemptsMade} attempt(s) and will not be retried automatically. The DB entry is preserved and the request was not sent upstream. Failure reason: ${error?.message}`,
      error?.stack,
    );
    // Best-effort notification only: sendAdminAlert never throws
    await this.mailerService.sendAdminAlert(
      `Retry Mechanism Alert: CDOGS job permanently failed`,
      `CDOGS job with request id '${job.id}' permanently failed after ${attemptsMade} attempt(s) and will not be retried automatically.\n` +
        `The request was not sent upstream. It is still in the DB and can be re-queued once the cause is fixed.\n` +
        `Failure reason: ${error?.message}`,
    );
  }
}
