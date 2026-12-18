import { Test, TestingModule } from '@nestjs/testing';
import { HttpService } from '@nestjs/axios';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { ConfigService } from '@nestjs/config';
import { AxiosError, AxiosRequestHeaders, isAxiosError } from 'axios';
import { of, throwError } from 'rxjs';
import { CdogsService } from './cdogs.service';

describe('CdogsService', () => {
  let service: CdogsService;
  let cache: { get: jest.Mock; set: jest.Mock };
  let http: { post: jest.Mock };

  const renderOptions = {
    templateContent: 'dGVtcGxhdGU=',
    templateFileType: 'docx',
    data: { name: 'value' },
    reportName: 'report.pdf',
  };

  beforeEach(async () => {
    cache = { get: jest.fn(), set: jest.fn() };
    http = { post: jest.fn() };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CdogsService,
        { provide: CACHE_MANAGER, useValue: cache },
        { provide: HttpService, useValue: http },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn(
              (key: string) =>
                ({
                  'cdogs.baseUrl': 'https://cdogs/api/v2',
                  'cdogs.accessTokenUrl': 'https://sso/token',
                  'cdogs.clientId': 'id',
                  'cdogs.clientSecret': 'secret',
                })[key],
            ),
          },
        },
      ],
    }).compile();
    service = module.get(CdogsService);
  });

  it('should fetch and cache a token when none is cached', async () => {
    http.post.mockReturnValueOnce(
      of({ data: { access_token: 'abc', expires_in: 300 } }),
    );
    await expect(service.getBearerToken()).resolves.toBe('Bearer abc');
    expect(http.post.mock.calls[0][0]).toBe('https://sso/token');
    expect(cache.set).toHaveBeenCalledWith(
      'cdogsOauthToken',
      'Bearer abc',
      295000,
    );
  });

  it('should skip authentication when no token url is configured', async () => {
    http.post.mockReturnValueOnce(of({ data: new Uint8Array([1]) }));
    (service as any).configService.get = jest.fn((key: string) =>
      key === 'cdogs.baseUrl' ? 'http://localhost:3001/api/v2' : undefined,
    );
    await service.renderPdf(renderOptions);
    expect(http.post).toHaveBeenCalledTimes(1);
    expect(http.post.mock.calls[0][2].headers).toEqual({});
  });

  it('should reuse a cached token', async () => {
    cache.get.mockResolvedValueOnce('Bearer cached');
    await expect(service.getBearerToken()).resolves.toBe('Bearer cached');
    expect(http.post).not.toHaveBeenCalled();
  });

  it('should render a pdf from an inline template', async () => {
    cache.get.mockResolvedValueOnce('Bearer cached');
    http.post.mockReturnValueOnce(of({ data: new Uint8Array([1, 2, 3]) }));
    const pdf = await service.renderPdf(renderOptions);
    expect(pdf).toEqual(Buffer.from([1, 2, 3]));
    const [url, body, config] = http.post.mock.calls[0];
    expect(url).toBe('https://cdogs/api/v2/template/render');
    expect(body).toEqual({
      data: { name: 'value' },
      options: { convertTo: 'pdf', overwrite: true, reportName: 'report.pdf' },
      template: {
        encodingType: 'base64',
        fileType: 'docx',
        content: 'dGVtcGxhdGU=',
      },
    });
    expect(config.headers.Authorization).toBe('Bearer cached');
  });

  it('should surface the CDOGS error body when rendering fails', async () => {
    cache.get.mockResolvedValueOnce('Bearer cached');
    http.post.mockReturnValueOnce(
      throwError(
        () =>
          new AxiosError('Bad Request', '400', undefined, undefined, {
            status: 400,
            statusText: 'Bad Request',
            data: Buffer.from('template invalid'),
            headers: {},
            config: { headers: {} as AxiosRequestHeaders },
          }),
      ),
    );
    const error = await service.renderPdf(renderOptions).catch((e) => e);
    expect(error.message).toBe(
      'CDOGS render failed with status 400: template invalid',
    );
    // still an AxiosError, so callers can check the status
    expect(isAxiosError(error)).toBe(true);
    expect(error.response.status).toBe(400);
  });
});
