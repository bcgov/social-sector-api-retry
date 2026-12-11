import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { writeFile, rm, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PdfAttachmentService } from './pdf-attachment.service';
import { CdogsService } from '../../external-api/cdogs/cdogs.service';
import { RequestPreparerService } from '../../external-api/request-preparer/request-preparer.service';
import { MailerService } from '../mailer/mailer.service';
import { Request } from '../../db/entities/request.entity';

describe('PdfAttachmentService', () => {
  let service: PdfAttachmentService;
  let cdogs: { renderPdf: jest.Mock };
  let preparer: {
    getFormSubmissionPayload: jest.Mock;
    sendOutboundSiebelRequest: jest.Mock;
  };
  let mailer: { sendAdminAlert: jest.Mock };
  let tmpDir: string;
  let configValues: Record<string, unknown>;

  const formId = 'form-1';
  const request = Object.assign(new Request(), {
    id: 'request-1',
    idir: 'JDOE',
    email: 'jdoe@example.com',
    firstName: 'Jane',
    lastName: 'Doe',
    outboundUrl: 'https://siebel/data/Memo/Memo',
    body: '{"Description":"hello"}',
    webhookBody: JSON.stringify({
      meta: { formId, submissionId: 'submission-1' },
    }),
  });
  const upstreamResponse = {
    data: { items: [{ Id: '1-MEMO' }] },
    status: 200,
    headers: { 'x-test': 'header' },
  };

  beforeAll(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'pdf-attachment-'));
    await writeFile(join(tmpDir, 'memo.docx'), 'template bytes');
  });

  afterAll(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    cdogs = { renderPdf: jest.fn().mockResolvedValue(Buffer.from('%PDF')) };
    preparer = {
      getFormSubmissionPayload: jest.fn().mockResolvedValue({
        data: {
          submission: {
            confirmationId: 'ABC123',
            submission: { data: { field: 'value' } },
          },
        },
      }),
      sendOutboundSiebelRequest: jest.fn().mockResolvedValue({ status: 200 }),
    };
    mailer = { sendAdminAlert: jest.fn() };
    configValues = {
      'chefs.formConfigs': {
        [formId]: { formId, pdfAttachment: { templatePath: 'memo.docx' } },
        'form-without-pdf': { formId: 'form-without-pdf' },
      },
      'cdogs.templateDir': tmpDir,
      'authorizedUrls.siebel': 'https://siebel',
      'siebel.attachments.endpoint': '/data/Attachment/Attachment',
      'siebel.attachments.workspace': 'ws',
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PdfAttachmentService,
        { provide: CdogsService, useValue: cdogs },
        { provide: RequestPreparerService, useValue: preparer },
        { provide: MailerService, useValue: mailer },
        {
          provide: ConfigService,
          useValue: { get: jest.fn((key: string) => configValues[key]) },
        },
      ],
    }).compile();
    service = module.get(PdfAttachmentService);
  });

  it('should render the submission and attach the pdf to the created record', async () => {
    await service.createFormPdfAttachment(request, upstreamResponse);

    const renderArgs = cdogs.renderPdf.mock.calls[0][0];
    expect(renderArgs.templateContent).toBe(
      Buffer.from('template bytes').toString('base64'),
    );
    expect(renderArgs.templateFileType).toBe('docx');
    expect(renderArgs.reportName).toBe('Form Submission ABC123.pdf');
    expect(renderArgs.data).toMatchObject({
      field: 'value',
      chefs: { confirmationId: 'ABC123' },
      _meta: { createdRecordId: '1-MEMO', confirmationId: 'ABC123' },
    });

    const attachmentRequest =
      preparer.sendOutboundSiebelRequest.mock.calls[0][0];
    expect(attachmentRequest).toMatchObject({
      idir: 'JDOE',
      httpMethod: 'PUT',
      outboundUrl: 'https://siebel/data/Attachment/Attachment',
      params: { uniformresponse: 'y', workspace: 'ws' },
    });
    expect(JSON.parse(attachmentRequest.body)).toEqual({
      Id: '',
      FileExt: 'pdf',
      FileName: 'Form Submission ABC123',
      Category: 'Documentation',
      Status: 'Profiled',
      'Memo Id': '1-MEMO',
      'Attachment Id': Buffer.from('%PDF').toString('base64'),
    });
    expect(mailer.sendAdminAlert).not.toHaveBeenCalled();
  });

  it('should do nothing for forms without a pdfAttachment config', async () => {
    const other = Object.assign(new Request(), {
      webhookBody: JSON.stringify({ meta: { formId: 'form-without-pdf' } }),
    });
    await service.createFormPdfAttachment(other, upstreamResponse);
    await service.createFormPdfAttachment(new Request(), upstreamResponse);
    expect(preparer.getFormSubmissionPayload).not.toHaveBeenCalled();
    expect(mailer.sendAdminAlert).not.toHaveBeenCalled();
  });

  it.each([
    [
      'CDOGS fails',
      () => cdogs.renderPdf.mockRejectedValueOnce(new Error('cdogs down')),
      'cdogs down',
    ],
    [
      'the Siebel attachment upload fails',
      () =>
        preparer.sendOutboundSiebelRequest.mockRejectedValueOnce(
          new Error('siebel down'),
        ),
      'siebel down',
    ],
    [
      'the form submission cannot be fetched',
      () =>
        preparer.getFormSubmissionPayload.mockRejectedValueOnce(
          new Error('chefs down'),
        ),
      'chefs down',
    ],
  ])(
    'should not throw and should alert the admin with record details when %s',
    async (_name, arrange, reason) => {
      arrange();
      await expect(
        service.createFormPdfAttachment(request, upstreamResponse),
      ).resolves.toBeUndefined();
      expect(mailer.sendAdminAlert).toHaveBeenCalledTimes(1);
      const [subject, text] = mailer.sendAdminAlert.mock.calls[0];
      expect(subject).toContain('1-MEMO');
      expect(text).toContain(reason);
      expect(text).toContain('Created record Id: 1-MEMO');
      expect(text).toContain('request-1');
      expect(text).toContain('submission-1');
      expect(text).toContain('{"Description":"hello"}');
    },
  );

  it('should alert and not render when the template path escapes the template directory', async () => {
    (configValues['chefs.formConfigs'] as object)[
      formId
    ].pdfAttachment.templatePath = '../outside.docx';
    service.formConfigs = configValues['chefs.formConfigs'] as never;
    await service.createFormPdfAttachment(request, upstreamResponse);
    expect(cdogs.renderPdf).not.toHaveBeenCalled();
    expect(mailer.sendAdminAlert.mock.calls[0][1]).toContain(
      'outside the template directory',
    );
  });

  it('should alert when the upstream response has no created id', async () => {
    await service.createFormPdfAttachment(request, {
      ...upstreamResponse,
      data: '',
    });
    expect(cdogs.renderPdf).not.toHaveBeenCalled();
    expect(mailer.sendAdminAlert).toHaveBeenCalledTimes(1);
    expect(mailer.sendAdminAlert.mock.calls[0][1]).toContain(
      'did not contain the created Id',
    );
    expect(mailer.sendAdminAlert.mock.calls[0][1]).toContain(
      'Upstream response status: 200',
    );
    expect(mailer.sendAdminAlert.mock.calls[0][1]).toContain('x-test');
  });

  it('should alert when the attachment endpoint is not configured', async () => {
    configValues['siebel.attachments.endpoint'] = undefined;
    await service.createFormPdfAttachment(request, upstreamResponse);
    expect(preparer.sendOutboundSiebelRequest).not.toHaveBeenCalled();
    expect(mailer.sendAdminAlert.mock.calls[0][1]).toContain(
      'ATTACHMENTS_POST_ENDPOINT is not configured',
    );
  });
});
