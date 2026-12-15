import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AxiosResponse, isAxiosError } from 'axios';
import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { Request } from '../../db/entities/request.entity';
import { CdogsService } from '../../external-api/cdogs/cdogs.service';
import { RequestPreparerService } from '../../external-api/request-preparer/request-preparer.service';
import {
  FormConfig,
  PdfAttachmentConfig,
} from '../../configuration/form-configs';
import { MailerService } from '../mailer/mailer.service';
import { HttpMethod } from '../../common/constants/enumerations';
import {
  attachmentFileFieldName,
  CONTENT_TYPE,
  maxFileSizeBytes,
  memoAttachmentParentFieldName,
  uniformResponseParamName,
} from '../../common/constants/parameter-constants';

/**
 * Creates a PDF of a form submission (via CDOGS) and attaches it to the record created for that
 * submission in Siebel. This is strictly best effort: createFormPdfAttachment never throws.
 * Failures are logged and sent to the admin email with the details needed to create the
 * attachment manually.
 */
@Injectable()
export class PdfAttachmentService {
  formConfigs: Record<string, FormConfig>;
  private readonly logger = new Logger(PdfAttachmentService.name);

  constructor(
    private readonly configService: ConfigService,
    private readonly cdogsService: CdogsService,
    private readonly requestPreparerService: RequestPreparerService,
    private readonly mailerService: MailerService,
  ) {
    this.formConfigs =
      this.configService.get<Record<string, FormConfig>>('chefs.formConfigs');
  }

  /**
   * @param request the request that was successfully sent upstream
   * @param upstreamResponse the response of the upstream request that created the record
   */
  async createFormPdfAttachment(
    request: Request,
    upstreamResponse: UpstreamResponse | undefined,
  ): Promise<void> {
    const details: FailureDetails = {
      requestId: request?.id,
      idir: request?.idir,
      email: request?.email,
      createdRecordUrl: request?.outboundUrl,
      createdRecordBody: request?.body,
      createdRecordResponse: upstreamResponse?.data,
      createdRecordResponseStatus: upstreamResponse?.status,
      createdRecordResponseHeaders: upstreamResponse?.headers,
    };
    let stage = 'reading form configuration';
    try {
      const webhookData = this.parseWebhookBody(request?.webhookBody);
      details.formId = webhookData?.['meta']?.['formId'];
      details.formSubmissionId = webhookData?.['meta']?.['submissionId'];
      const pdfConfig = this.formConfigs?.[details.formId]?.pdfAttachment;
      if (!pdfConfig) {
        return;
      }

      stage = 'reading the created record id from the upstream response';
      details.createdRecordId = this.extractCreatedId(upstreamResponse?.data);
      if (!details.createdRecordId) {
        throw new Error('Upstream response did not contain the created Id');
      }

      // TODO: Remove console logs before any prod release
      console.log(`PDF attachment: memo Id: ${details.createdRecordId}`);

      stage = 'fetching the form submission from CHEFS';
      const submission = await this.requestPreparerService
        .getFormSubmissionPayload(webhookData)
        .then((response) => response.data);
      details.confirmationId = submission?.['submission']?.['confirmationId'];

      stage = 'generating the PDF with CDOGS';
      const fileName =
        pdfConfig.fileName ?? `Form Submission ${details.confirmationId}`;
      details.fileName = fileName;
      const pdf = await this.generatePdf(
        pdfConfig,
        fileName,
        request,
        details,
        submission['submission']['submission']['data'],
      );
      if (pdf.length > maxFileSizeBytes) {
        throw new Error(
          `Generated PDF is ${pdf.length} bytes, which exceeds the ${maxFileSizeBytes} byte limit`,
        );
      }

      stage = 'creating the attachment in Siebel';
      const attachmentResponse = await this.postAttachment(
        pdfConfig,
        fileName,
        pdf,
        request,
        details,
      );
      console.log(
        `PDF attachment: memo Id: ${details.createdRecordId}, attachment Id: ${this.extractCreatedId(attachmentResponse?.data)}`,
      );
      console.log('PDF attachment: Siebel response data:');
      console.log(attachmentResponse?.data);
      this.logger.log({
        msg: `Created PDF attachment for record with id '${details.createdRecordId}'`,
        ...this.logContext(details),
      });
    } catch (error) {
      await this.reportFailure(stage, error, details);
    }
  }

  private parseWebhookBody(
    webhookBody: string | undefined,
  ): object | undefined {
    if (!webhookBody) {
      return undefined;
    }
    try {
      return JSON.parse(webhookBody);
    } catch {
      return undefined;
    }
  }

  /** Siebel returns the created record as { items: [{ Id }] } when uniformresponse is used */
  private extractCreatedId(responseData: unknown): string | undefined {
    const id = responseData?.['items']?.[0]?.['Id'] ?? responseData?.['Id'];
    return typeof id === 'string' && id !== '' ? id : undefined;
  }

  private resolveTemplatePath(pdfConfig: PdfAttachmentConfig): string {
    const templateDir = resolve(
      this.configService.get<string>('cdogs.templateDir'),
    );
    const templatePath = resolve(templateDir, pdfConfig.templatePath);
    if (!templatePath.startsWith(templateDir + sep)) {
      throw new Error(
        `Template path '${pdfConfig.templatePath}' is outside the template directory`,
      );
    }
    return templatePath;
  }

  private async generatePdf(
    pdfConfig: PdfAttachmentConfig,
    fileName: string,
    request: Request,
    details: FailureDetails,
    submissionData: object,
  ): Promise<Buffer> {
    const template = await readFile(this.resolveTemplatePath(pdfConfig));
    return await this.cdogsService.renderPdf({
      templateContent: template.toString('base64'),
      templateFileType:
        pdfConfig.templateFileType ?? extname(pdfConfig.templatePath).slice(1),
      reportName: `${fileName}.pdf`,
      // The form's own fields are at the root of d, so templates use {d.<fieldKey>}
      data: {
        ...submissionData,
        // Used by templates as {d.chefs.confirmationId}; fields from the submission take precedence
        chefs: {
          confirmationId: details.confirmationId,
          ...(submissionData?.['chefs'] ?? {}),
        },
        _meta: {
          formId: details.formId,
          submissionId: details.formSubmissionId,
          confirmationId: details.confirmationId,
          createdRecordId: details.createdRecordId,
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

  private async postAttachment(
    pdfConfig: PdfAttachmentConfig,
    fileName: string,
    pdf: Buffer,
    request: Request,
    details: FailureDetails,
  ): Promise<AxiosResponse> {
    const endpoint = this.configService.get<string>(
      'siebel.attachments.endpoint',
    );
    if (!endpoint) {
      throw new Error('ATTACHMENTS_POST_ENDPOINT is not configured');
    }
    const params = { [uniformResponseParamName]: 'y' };
    const workspace = this.configService.get<string>(
      'siebel.attachments.workspace',
    );
    if (workspace !== undefined) {
      params['workspace'] = workspace;
    }
    const body = {
      Id: '',
      FileExt: 'pdf',
      FileName: fileName,
      Category: pdfConfig.category ?? 'Documentation',
      Status: pdfConfig.status ?? 'Profiled',
      [pdfConfig.parentIdFieldName ?? memoAttachmentParentFieldName]:
        details.createdRecordId,
      [attachmentFileFieldName]: pdf.toString('base64'),
    };
    if (pdfConfig.formDescription !== undefined) {
      body['Form Description'] = pdfConfig.formDescription;
    }
    if (pdfConfig.template !== undefined) {
      body['Template'] = pdfConfig.template;
    }
    return await this.requestPreparerService.sendOutboundSiebelRequest({
      idir: request.idir,
      httpMethod: HttpMethod.Put,
      outboundUrl: encodeURI(
        this.configService.get<string>('authorizedUrls.siebel') + endpoint,
      ),
      contentType: CONTENT_TYPE,
      params,
      body: JSON.stringify(body),
    });
  }

  private logContext(details: FailureDetails) {
    return {
      requestId: details.requestId,
      formId: details.formId,
      formSubmissionId: details.formSubmissionId,
      confirmationId: details.confirmationId,
      createdRecordId: details.createdRecordId,
    };
  }

  private describeError(error: unknown): string {
    if (isAxiosError(error)) {
      const status = error.status ?? error.response?.status;
      const data =
        error.response?.data === undefined
          ? ''
          : `, response: ${JSON.stringify(error.response.data)}`;
      return `${error.message}${status ? ` (status ${status})` : ''}${data}`;
    }
    return error instanceof Error ? error.message : String(error);
  }

  private async reportFailure(
    stage: string,
    error: unknown,
    details: FailureDetails,
  ): Promise<void> {
    const reason = this.describeError(error);
    this.logger.error({
      msg: `PDF attachment failed while ${stage}. The created record is unaffected, but the attachment must be created manually.`,
      reason,
      stack: error instanceof Error ? error.stack : undefined,
      ...details,
    });
    await this.mailerService.sendAdminAlert(
      `Retry Mechanism Alert: PDF attachment failed for created record ${details.createdRecordId ?? '(unknown id)'}`,
      `The record below was created successfully, but its PDF attachment was not created while ${stage}.\n` +
        `The attachment needs to be created manually.\n\n` +
        `Failure reason: ${reason}\n\n` +
        `Created record Id: ${details.createdRecordId ?? 'unknown'}\n` +
        `Created record endpoint: ${details.createdRecordUrl}\n` +
        `Attachment file name: ${details.fileName ?? 'not determined'}\n` +
        `Request id: ${details.requestId}\n` +
        `Form id: ${details.formId}\n` +
        `Form submission id: ${details.formSubmissionId}\n` +
        `Confirmation id: ${details.confirmationId ?? 'unknown'}\n` +
        `Submitted by: ${details.idir} (${details.email})\n\n` +
        `Request body sent to create the record:\n${details.createdRecordBody}\n\n` +
        `Upstream response status: ${details.createdRecordResponseStatus}\n` +
        `Upstream response headers: ${JSON.stringify(details.createdRecordResponseHeaders)}\n` +
        `Upstream response body: ${JSON.stringify(details.createdRecordResponse)}`,
    );
  }
}

type UpstreamResponse = Pick<AxiosResponse, 'data' | 'status'> &
  Partial<Pick<AxiosResponse, 'headers'>>;

interface FailureDetails {
  requestId?: string;
  formId?: string;
  formSubmissionId?: string;
  confirmationId?: string;
  idir?: string;
  email?: string;
  fileName?: string;
  createdRecordId?: string;
  createdRecordUrl?: string;
  createdRecordBody?: string;
  createdRecordResponse?: unknown;
  createdRecordResponseStatus?: number;
  createdRecordResponseHeaders?: unknown;
}
