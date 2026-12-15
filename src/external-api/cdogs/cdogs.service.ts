import { HttpService } from '@nestjs/axios';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { isAxiosError } from 'axios';
import { Cache } from 'cache-manager';
import { firstValueFrom } from 'rxjs';
import {
  fiveSecondsMs,
  secondsToMsConversionFactor,
} from '../token-refresher/token-refresher-constants';

export interface CdogsRenderOptions {
  /** Template file content, base64 encoded */
  templateContent: string;
  /** Template file type, e.g. docx */
  templateFileType: string;
  /** Data made available to the template as 'd' */
  data: object;
  /** Name of the generated report, including extension */
  reportName: string;
}

/**
 * Client for the Common Document Generation Service (CDOGS).
 * See https://github.com/bcgov/common-document-generation-service/wiki/Quick-Start
 */
@Injectable()
export class CdogsService {
  private readonly tokenCacheKey = 'cdogsOauthToken';

  constructor(
    @Inject(CACHE_MANAGER) private readonly cacheManager: Cache,
    private readonly httpService: HttpService,
    private readonly configService: ConfigService,
  ) {}

  /**
   * Gets a CDOGS bearer token using client credentials, cached until shortly before it expires.
   * Returns undefined when no token URL is configured, for a CDOGS instance running without
   * authentication (e.g. locally).
   * @throws if a token cannot be obtained
   */
  async getBearerToken(): Promise<string | undefined> {
    if (!this.configService.get<string>('cdogs.accessTokenUrl')) {
      return undefined;
    }
    const cached = await this.cacheManager.get(this.tokenCacheKey);
    if (typeof cached === 'string') {
      return cached;
    }
    const response = await firstValueFrom(
      this.httpService.post(
        this.configService.get<string>('cdogs.accessTokenUrl'),
        {
          grant_type: 'client_credentials',
          client_id: this.configService.get<string>('cdogs.clientId'),
          client_secret: this.configService.get<string>('cdogs.clientSecret'),
        },
        {
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Accept: 'application/json',
          },
        },
      ),
    );
    const accessToken = response.data?.['access_token'];
    const expirySeconds = response.data?.['expires_in'];
    if (typeof accessToken !== 'string' || typeof expirySeconds !== 'number') {
      throw new Error('CDOGS token response data is invalid');
    }
    const token = `Bearer ${accessToken}`;
    await this.cacheManager.set(
      this.tokenCacheKey,
      token,
      expirySeconds * secondsToMsConversionFactor - fiveSecondsMs,
    );
    return token;
  }

  /**
   * Renders a template with the given data into a PDF.
   * @returns the PDF file contents
   * @throws if CDOGS is unavailable or rejects the request
   */
  async renderPdf(options: CdogsRenderOptions): Promise<Buffer> {
    const token = await this.getBearerToken();
    try {
      const response = await firstValueFrom(
        this.httpService.post(
          `${this.configService.get<string>('cdogs.baseUrl')}/template/render`,
          {
            data: options.data,
            options: {
              convertTo: 'pdf',
              overwrite: true,
              reportName: options.reportName,
            },
            template: {
              encodingType: 'base64',
              fileType: options.templateFileType,
              content: options.templateContent,
            },
          },
          {
            headers: token ? { Authorization: token } : {},
            responseType: 'arraybuffer',
          },
        ),
      );
      return Buffer.from(response.data);
    } catch (error) {
      if (isAxiosError(error) && error.response?.data) {
        // Error bodies are returned as raw bytes because of responseType. The AxiosError itself is
        // kept (with the decoded body in its message) so callers can still check its status
        const details = Buffer.from(error.response.data).toString('utf8');
        error.message = `CDOGS render failed with status ${error.response.status}: ${details}`;
      }
      throw error;
    }
  }
}
