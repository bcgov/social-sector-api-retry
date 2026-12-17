import { Test, TestingModule } from '@nestjs/testing';
import { RequestPreparerService } from './request-preparer.service';
import { Request } from '../../db/entities/request.entity';
import { ConfigService } from '@nestjs/config';
import { TokenRefresherService } from '../token-refresher/token-refresher.service';
import { HttpService } from '@nestjs/axios';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { getMockRes } from '@jest-mock/express';
import { of, throwError } from 'rxjs';
import {
  AxiosError,
  AxiosResponse,
  InternalAxiosRequestConfig,
  RawAxiosRequestHeaders,
} from 'axios';
import { unsupportedChefsFormTypeError } from '../../common/constants/errors';

describe('RequestPreparerService', () => {
  let service: RequestPreparerService;
  let httpService: HttpService;
  let tokenRefresherService: TokenRefresherService;
  let cacheManager: { get: jest.Mock; set: jest.Mock };
  const { mockClear } = getMockRes();

  const eventBody = {
    meta: {
      formId: 'formId',
      submissionId: 'submissionId',
    },
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        RequestPreparerService,
        TokenRefresherService,
        {
          provide: HttpService,
          useValue: {
            request: () => jest.fn(),
            get: () => jest.fn(),
          },
        },
        {
          provide: CACHE_MANAGER,
          useValue: {
            set: jest.fn(),
            get: jest.fn(() => 'Bearer token'),
          },
        },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string) => {
              const lookup = {
                ['chefs.formConfigs']: {
                  formId: {
                    formId: 'formId',
                    events: ['created'],
                    upstreamUrl: '/endpointhere',
                    requiresApprovalForIngestion: false,
                    apiKey: 'apiKey',
                    httpMethod: 'PUT',
                  },
                },
                ['chefs.endpointUrls.getFormSubmission']:
                  '/endpointhere/formSubmissionId',
                ['chefs.endpointUrls.getDocumentTemplates']:
                  '/forms/formId/documentTemplates',
                ['chefs.endpointUrls.getDocumentTemplate']:
                  '/forms/formId/documentTemplates/documentTemplateId',
                ['chefs.templateCacheTtlMs']: 300000,
                ['chefs.endpointUrls.baseUrl']: 'http://baseurl',
              };
              return lookup[key];
            }),
          },
        },
      ],
    }).compile();

    service = module.get<RequestPreparerService>(RequestPreparerService);
    httpService = module.get<HttpService>(HttpService);
    tokenRefresherService = module.get<TokenRefresherService>(
      TokenRefresherService,
    );
    cacheManager = module.get(CACHE_MANAGER);
    mockClear();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('sendOutboundSiebelRequest tests', () => {
    it.each([
      [undefined, undefined, undefined, { workspace: 'sample' }],
      [{ sampleHeader: 'header' }, undefined, undefined, undefined],
      [undefined, 'application/x-www-form-urlencoded', undefined, undefined],
      [
        { sampleHeader: 'header' },
        'application/x-www-form-urlencoded',
        undefined,
        undefined,
      ],
      [
        undefined,
        'application/x-www-form-urlencoded',
        '{ "property": [{ "value": "name" }] }',
        undefined,
      ],
      [
        { sampleHeader: 'header' },
        'application/x-www-form-urlencoded',
        '{ "property": [{ "value": "name" }] }',
        undefined,
      ],
      [
        { sampleHeader: 'header' },
        'application/xml',
        '{ "property": [{ "value": "name" }] }',
        undefined,
      ],
      [
        { sampleHeader: 'header' },
        'multipart/form-data',
        '{ "property": [{ "value": "name" }] }',
        undefined,
      ],
      [
        undefined,
        undefined,
        '{ "property": [{ "value": "name" }] }',
        undefined,
      ],
      [
        { sampleHeader: 'header' },
        undefined,
        '{ "property": [{ "value": "name" }] }',
        undefined,
      ],
    ])(
      'provides a response on sucessful http service call',
      async (headers, contentType, body, params) => {
        const spy = jest.spyOn(httpService, 'request').mockReturnValueOnce(
          of({
            data: {},
            headers: {} as RawAxiosRequestHeaders,
            status: 200,
            statusText: 'OK',
          } as AxiosResponse<any, any>),
        );
        const req = Object.assign(new Request(), {
          httpMethod: 'POST',
          outboundUrl: 'sampleUrl',
          headers: headers,
          params: params,
          body: body,
          contentType: contentType,
        });
        const result = await service.sendOutboundSiebelRequest(req);
        expect(spy).toHaveBeenCalledTimes(1);
        expect(result.data).toEqual({});
      },
    );

    it.each([[500]])(`Should fail on axios error`, async (status) => {
      const spy = jest.spyOn(httpService, 'request').mockImplementation(() => {
        throw new AxiosError(
          'Axios Error',
          status.toString(),
          {} as InternalAxiosRequestConfig,
          {},
          {
            data: {},
            status: status,
            statusText: '',
            headers: {} as RawAxiosRequestHeaders,
            config: {} as InternalAxiosRequestConfig,
          },
        );
      });
      const req = Object.assign(new Request(), {
        httpMethod: 'POST',
        outboundUrl: 'sampleUrl',
        headers: {},
        params: undefined,
        body: undefined,
        contentType: undefined,
      });

      await expect(
        service.sendOutboundSiebelRequest(req),
      ).rejects.toHaveProperty('status', status);
      expect(spy).toHaveBeenCalledTimes(1);
    });

    it('Should return error on bearer token undefined', async () => {
      const spy = jest
        .spyOn(tokenRefresherService, 'refreshUpstreamBearerToken')
        .mockResolvedValueOnce(undefined);
      const req = new Request();
      await expect(
        service.sendOutboundSiebelRequest(req),
      ).rejects.toHaveProperty('message', 'Upstream auth failed');
      expect(spy).toHaveBeenCalledTimes(1);
    });
  });

  describe('getFormSubmissionPayload tests', () => {
    it('provides a response on sucessful http service call', async () => {
      const spy = jest.spyOn(httpService, 'get').mockReturnValueOnce(
        of({
          data: {},
          headers: {} as RawAxiosRequestHeaders,
          status: 200,
          statusText: 'OK',
        } as AxiosResponse<any, any>),
      );
      const result = await service.getFormSubmissionPayload(eventBody);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith(
        'http://baseurl/endpointhere/submissionId',
        {
          auth: { username: 'formId', password: 'apiKey' },
        },
      );
      expect(result.data).toEqual({});
    });

    it('throws an error for a formId without a form config', async () => {
      const spy = jest.spyOn(httpService, 'get');
      await expect(
        service.getFormSubmissionPayload({
          meta: { formId: 'unknownFormId', submissionId: 'submissionId' },
        }),
      ).rejects.toHaveProperty('message', unsupportedChefsFormTypeError);
      expect(spy).toHaveBeenCalledTimes(0);
    });
  });
  describe('getFormDocumentTemplate tests', () => {
    const base64 = 'dGVtcGxhdGU=';
    // The shape CHEFS returns: a serialized Buffer whose bytes are the base64 text of the file
    const bufferJson = (text: string) => ({
      type: 'Buffer',
      data: Array.from(Buffer.from(text)),
    });
    const listEntry = (template?: unknown) => ({
      id: 'templateId',
      formId: 'formId',
      active: true,
      filename: 'My Template.DOCX',
      template,
    });

    beforeEach(() => {
      cacheManager.get.mockResolvedValue(undefined);
    });

    it('returns the template from the list response, converted to base64, and caches it', async () => {
      const getSpy = jest
        .spyOn(httpService, 'get')
        .mockReturnValueOnce(
          of({ data: [listEntry(bufferJson(base64))] } as AxiosResponse),
        );
      const expected = {
        id: 'templateId',
        filename: 'My Template.DOCX',
        fileType: 'docx',
        templateBase64: base64,
      };
      await expect(service.getFormDocumentTemplate('formId')).resolves.toEqual(
        expected,
      );
      expect(getSpy).toHaveBeenCalledTimes(1);
      expect(getSpy).toHaveBeenCalledWith(
        'http://baseurl/forms/formId/documentTemplates',
        { auth: { username: 'formId', password: 'apiKey' } },
      );
      expect(cacheManager.set).toHaveBeenCalledWith(
        'chefsDocumentTemplate:formId',
        { template: expected },
        300000,
      );
    });

    it('does not call CHEFS when the template is cached, including a cached lack of template', async () => {
      const getSpy = jest.spyOn(httpService, 'get');
      cacheManager.get.mockResolvedValueOnce({ template: null });
      await expect(
        service.getFormDocumentTemplate('formId'),
      ).resolves.toBeNull();
      const cached = { id: 'id', fileType: 'docx' };
      cacheManager.get.mockResolvedValueOnce({ template: cached });
      await expect(service.getFormDocumentTemplate('formId')).resolves.toBe(
        cached,
      );
      expect(getSpy).not.toHaveBeenCalled();
    });

    it('returns null and caches it when the form has no active template', async () => {
      jest
        .spyOn(httpService, 'get')
        .mockReturnValueOnce(
          of({ data: [{ ...listEntry(), active: false }] } as AxiosResponse),
        );
      await expect(
        service.getFormDocumentTemplate('formId'),
      ).resolves.toBeNull();
      expect(cacheManager.set).toHaveBeenCalledWith(
        'chefsDocumentTemplate:formId',
        { template: null },
        300000,
      );
    });

    it('reads the template individually if the list response does not include it', async () => {
      const getSpy = jest
        .spyOn(httpService, 'get')
        .mockReturnValueOnce(of({ data: [listEntry()] } as AxiosResponse))
        .mockReturnValueOnce(
          of({
            data: { template: `data:application/x;base64,${base64}` },
          } as AxiosResponse),
        );
      const result = await service.getFormDocumentTemplate('formId');
      expect(result.templateBase64).toBe(base64);
      expect(getSpy).toHaveBeenLastCalledWith(
        'http://baseurl/forms/formId/documentTemplates/templateId',
        { auth: { username: 'formId', password: 'apiKey' } },
      );
    });

    it('does not cache errors', async () => {
      jest
        .spyOn(httpService, 'get')
        .mockReturnValueOnce(throwError(() => new Error('CHEFS down')));
      await expect(service.getFormDocumentTemplate('formId')).rejects.toThrow(
        'CHEFS down',
      );
      expect(cacheManager.set).not.toHaveBeenCalled();
    });

    it('throws when the template has no usable content', async () => {
      jest.spyOn(httpService, 'get').mockReturnValueOnce(
        of({
          data: [listEntry({ type: 'Buffer', data: [] })],
        } as AxiosResponse),
      );
      await expect(service.getFormDocumentTemplate('formId')).rejects.toThrow(
        'no usable content',
      );
    });
  });
});
