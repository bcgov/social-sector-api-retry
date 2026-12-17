import { HttpService } from '@nestjs/axios';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Request } from '../../db/entities/request.entity';
import { firstValueFrom } from 'rxjs';
import { TokenRefresherService } from '../token-refresher/token-refresher.service';
import { AxiosRequestConfig, AxiosResponse } from 'axios';
import { Cache } from 'cache-manager';
import { extname } from 'node:path';
import { unsupportedChefsFormTypeError } from '../../common/constants/errors';
import { FormConfig } from '../../configuration/form-configs';

export interface FormDocumentTemplate {
  id: string;
  filename: string;
  /** The template file type, from the extension of its filename (e.g. docx) */
  fileType: string;
  /** The template file, base64 encoded, as expected by CDOGS */
  templateBase64: string;
}

const templateCacheKeyPrefix = 'chefsDocumentTemplate:';

/**
 * Converts the template as returned by CHEFS to the base64 string CDOGS expects. CHEFS returns it as a
 * serialized Node Buffer ({ type: 'Buffer', data: number[] }) whose bytes are the base64 text of the file.
 * A plain string (optionally a data URI) is also accepted.
 */
export function toBase64Template(template: unknown): string {
  let base64: string | undefined;
  if (typeof template === 'string') {
    base64 = template;
  } else if (
    typeof template === 'object' &&
    template !== null &&
    Array.isArray(template['data'])
  ) {
    base64 = Buffer.from(template['data']).toString('utf8');
  }
  base64 = base64?.replace(/^data:[^,]*;base64,/, '').trim();
  if (!base64) {
    throw new Error('CHEFS document template has no usable content');
  }
  return base64;
}

@Injectable()
export class RequestPreparerService {
  formConfigs: Record<string, FormConfig>;
  chefsGetSubmissionEndpoint: string;
  private readonly logger = new Logger(RequestPreparerService.name);

  constructor(
    private readonly httpService: HttpService,
    private readonly configService: ConfigService,
    private readonly tokenRefresherService: TokenRefresherService,
    @Inject(CACHE_MANAGER) private readonly cacheManager: Cache,
  ) {
    this.formConfigs =
      this.configService.get<Record<string, FormConfig>>('chefs.formConfigs');
    this.chefsGetSubmissionEndpoint = encodeURI(
      this.configService.get<string>('chefs.endpointUrls.baseUrl') +
        this.configService.get<string>('chefs.endpointUrls.getFormSubmission'),
    );
  }

  async sendOutboundSiebelRequest(
    req: Partial<Request>,
  ): Promise<AxiosResponse> {
    const token = await this.tokenRefresherService.refreshUpstreamBearerToken();
    if (token === undefined) {
      throw new Error('Upstream auth failed');
    }
    if (req.headers) {
      req.headers['Authorization'] = token;
      req.headers['Content-Type'] = req.contentType ?? 'application/json';
      req.headers['X-ICM-TrustedUsername'] = req.idir;
    } else {
      req.headers = {
        Authorization: token,
        'Content-Type': req.contentType ?? 'application/json',
        'X-ICM-TrustedUsername': req.idir,
      };
    }
    let data = undefined;
    /*
	 Note: Axios automatically converts data of the following content types from JSON
	 to what's needed upstream (ex: an encoded url). We're taking the plaintext data from the DB
	 and converting it into the correct format for axios here.
	 */
    if (req.body) {
      if (
        req.headers['Content-Type'] === 'application/json' ||
        req.headers['Content-Type'] === 'multipart/form-data'
      ) {
        data = JSON.parse(req.body); // this is so axios can serialize the data correctly for upstream
      } else if (
        req.headers['Content-Type'] === 'application/x-www-form-urlencoded'
      ) {
        data = req.body;
      } else {
        data = req.body;
      }
    }
    const axiosConfig = {
      method: req.httpMethod,
      url: req.outboundUrl,
      headers: req.headers,
      params: req.params ?? undefined,
      data: data ?? undefined,
    };
    let response;
    try {
      response = await firstValueFrom(this.httpService.request(axiosConfig));
    } catch (error) {
      throw error; // throw to catching function
    }
    return response;
  }

  getFormConfig(formId: string): FormConfig {
    const formConfig = this.formConfigs?.[formId];
    if (formConfig === undefined) {
      throw new Error(unsupportedChefsFormTypeError);
    }
    return formConfig;
  }

  async getFormSubmissionPayload(data: object): Promise<AxiosResponse> {
    const formId = data['meta']['formId'];
    const formSubmissionId = data['meta']['submissionId'];
    const formConfig = this.getFormConfig(formId);
    const url = this.chefsGetSubmissionEndpoint.replace(
      'formSubmissionId',
      formSubmissionId,
    );
    const axiosConfig: AxiosRequestConfig = {
      auth: {
        username: formId,
        password: formConfig.apiKey,
      },
    };

    let response;
    try {
      response = await firstValueFrom(this.httpService.get(url, axiosConfig));
    } catch (error) {
      throw error; // throw to catching function
    }
    return response;
  }

  /**
   * Gets the document template (for CDOGS generation) of a form from CHEFS, or null if the form has none.
   * Results, including "no template", are cached in memory for a short time so templates can be tested
   * and updated in CHEFS without a redeploy. Errors are not cached.
   * @throws if the form is not supported, or CHEFS cannot be reached or returns an unusable template
   */
  async getFormDocumentTemplate(
    formId: string,
  ): Promise<FormDocumentTemplate | null> {
    const cacheKey = `${templateCacheKeyPrefix}${formId}`;
    const cached = await this.cacheManager.get<{
      template: FormDocumentTemplate | null;
    }>(cacheKey);
    if (cached) {
      return cached.template;
    }
    const template = await this.fetchFormDocumentTemplate(formId);
    await this.cacheManager.set(
      cacheKey,
      { template },
      this.configService.get<number>('chefs.templateCacheTtlMs'),
    );
    return template;
  }

  private async fetchFormDocumentTemplate(
    formId: string,
  ): Promise<FormDocumentTemplate | null> {
    const formConfig = this.getFormConfig(formId);
    const axiosConfig: AxiosRequestConfig = {
      auth: { username: formId, password: formConfig.apiKey },
    };
    const baseUrl = this.configService.get<string>(
      'chefs.endpointUrls.baseUrl',
    );
    const templatesUrl = encodeURI(
      baseUrl +
        this.configService
          .get<string>('chefs.endpointUrls.getDocumentTemplates')
          .replace('formId', formId),
    );
    const listResponse = await firstValueFrom(
      this.httpService.get(templatesUrl, axiosConfig),
    );
    // At most one active template per form is supported by CHEFS
    const entry = (
      Array.isArray(listResponse.data) ? listResponse.data : []
    ).find((item) => item?.active !== false);
    if (!entry) {
      return null;
    }
    let template = entry.template;
    if (template === undefined || template === null) {
      // The list is documented as not including the template file; fetch it individually if so
      const templateUrl = encodeURI(
        baseUrl +
          this.configService
            .get<string>('chefs.endpointUrls.getDocumentTemplate')
            .replace('formId', formId)
            .replace('documentTemplateId', entry.id),
      );
      const response = await firstValueFrom(
        this.httpService.get(templateUrl, axiosConfig),
      );
      template = response.data?.template;
    }
    const fileType = extname(entry.filename ?? '')
      .slice(1)
      .toLowerCase();
    if (!fileType) {
      throw new Error(
        `CHEFS document template '${entry.id}' has no file extension in its filename '${entry.filename}'`,
      );
    }
    return {
      id: entry.id,
      filename: entry.filename,
      fileType,
      templateBase64: toBase64Template(template),
    };
  }
}
