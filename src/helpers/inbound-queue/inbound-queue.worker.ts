import {
  InjectQueue,
  OnWorkerEvent,
  Processor,
  WorkerHost,
} from '@nestjs/bullmq';
import { BadRequestException, Logger } from '@nestjs/common';
import { Job, Queue, UnrecoverableError } from 'bullmq';
import {
  FormDocumentTemplate,
  RequestPreparerService,
} from '../../external-api/request-preparer/request-preparer.service';
import { RequestDBService } from '../../db/request.service';
import { isAxiosError } from 'axios';
import { ConfigService } from '@nestjs/config';
import {
  HttpMethod,
  MessageClass,
  MessageType,
  UpstreamType,
} from '../../common/constants/enumerations';
import { FormConfig } from '../../configuration/form-configs';
import { MailerService } from '../mailer/mailer.service';
import { dbUpdateError } from '../../common/constants/errors';
import {
  cdogsSettingsKey,
  CONTENT_TYPE,
  exportedTemplateAttachmentProperty,
  exportedTemplatePlaceholder,
  insertExportedTemplateProperty,
  isApprovedForIngestionKey,
  trustedIdirHeaderName,
  uniformResponseParamName,
} from '../../common/constants/parameter-constants';
import util from 'node:util';
import { isDatabaseConnectionError } from '../utilities/database-errors';
import { blockQueueIfChefsUnavailable } from '../utilities/chefs-errors';
import { DatabaseOutageService } from '../database-outage/database-outage.service';

@Processor('inbound', { limiter: { max: 1_000_000, duration: 1000 } })
export class InboundQueueWorker extends WorkerHost {
  formSubmissionJobName: string;
  formSubmissionUpdatedJobName: string;
  formConfigs: Record<string, FormConfig>;

  constructor(
    private readonly requestPreparerService: RequestPreparerService,
    private readonly requestDBService: RequestDBService,
    @InjectQueue('inbound') private readonly inboundQueue: Queue,
    private readonly configService: ConfigService,
    private readonly mailerService: MailerService,
    private readonly databaseOutageService: DatabaseOutageService,
  ) {
    super();
    this.formSubmissionJobName = `${MessageClass.Submission}-${MessageType.Created}`;
    this.formSubmissionUpdatedJobName = `${MessageClass.Submission}-${MessageType.Updated}`;
    this.formConfigs =
      this.configService.get<Record<string, FormConfig>>('chefs.formConfigs');
  }

  private readonly logger = new Logger(InboundQueueWorker.name);

  async process(job: Job<any, any, string>): Promise<any> {
    switch (job.name) {
      case this.formSubmissionJobName:
      case this.formSubmissionUpdatedJobName:
        try {
          await this.processFormSubmission(job);
        } catch (error) {
          if (isDatabaseConnectionError(error)) {
            await this.databaseOutageService.blockQueue(
              this.inboundQueue,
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

  formatSiebelUpstream(
    upstreamBody: object,
    submissionData: any,
    formId: string,
  ) {
    const headers = {
      Accept: CONTENT_TYPE,
      'Content-Type': CONTENT_TYPE,
      'Accept-Encoding': '*',
      [trustedIdirHeaderName]: submissionData.userDataRetryApi.username,
    };
    const params = {
      [uniformResponseParamName]: 'y',
    };
    const formConfig = this.formConfigs[formId];
    const workspace = formConfig?.workspace;
    if (workspace !== undefined) {
      params['workspace'] = workspace;
    }

    const url = encodeURI(
      this.configService.get<string>('authorizedUrls.siebel') +
        formConfig?.upstreamUrl,
    );
    const method = formConfig?.httpMethod;

    const updateObject = {
      email: submissionData.userDataRetryApi.email,
      idir: submissionData.userDataRetryApi.username,
      firstName: submissionData.userDataRetryApi.firstName,
      lastName: submissionData.userDataRetryApi.lastName,
      upstreamType: UpstreamType.Siebel,
      outboundUrl: url,
      httpMethod: method ?? HttpMethod.Put,
      contentType: CONTENT_TYPE,
      headers,
      params,
      body: JSON.stringify(upstreamBody),
    };
    return updateObject;
  }

  // Note: This function assumes that Siebel field names do not contain '.'
  convertFormKeytoPath(key: string) {
    return key.split('.');
  }

  // Note: This function assumes that Siebel field names do not contain '>'
  convertJsonpathToPath(property: string) {
    return property.split('>');
  }

  /**
   * Component "type" values that represent a genuine repeating/array structure in the submission
   * data (e.g. form.io's Edit Grid). Fields nested inside one of these cannot have a "." in their
   * own key (CHEFS reserves dots in a key for building nested submission paths), so the array
   * component's own key is automatically prepended to its descendants' keys instead - see
   * grabDynamicFieldMappingsRecursive.
   */
  static readonly arrayComponentTypes = ['editgrid', 'datagrid'];

  /**
   * Recursively grab mappings from the property "jsonpath", where the key is the how it appears in submission data
   * (seperated by '.') and the value is how it should appear in the output (seperated by '>')
   * @param components the root components object in the version schema
   * @param schemaMap reference to an empty object, which will become your mapping
   * @param pathPrefix the submission path prefix (ending in '.') inherited from an ancestor array
   * component (e.g. an Edit Grid), or an empty string if not currently inside one. This is
   * prepended to each component's own key, since fields nested inside an array component cannot
   * include a "." in their own key
   * @param exportedTemplateMap reference to an empty object, which will become the mapping of components
   * with an "insertExportedTemplate" property (where the generated PDF is inserted), instead of
   * adding them to schemaMap
   * @param exportedTemplateAttachmentMap same, for components with an "exportedTemplateAttachment"
   * property (the other fields of the attachment holding the generated PDF)
   */
  grabDynamicFieldMappingsRecursive(
    components: Array<object> | undefined | null,
    schemaMap: object,
    pathPrefix = '',
    exportedTemplateMap: object = {},
    exportedTemplateAttachmentMap: object = {},
  ) {
    for (const component of components) {
      const fullKey = `${pathPrefix}${component['key']}`;
      if (component['properties'] && component['properties']['jsonpath']) {
        // Only the existence of the property matters, not its value
        if (insertExportedTemplateProperty in component['properties']) {
          exportedTemplateMap[fullKey] = component['properties']['jsonpath'];
        } else if (
          exportedTemplateAttachmentProperty in component['properties']
        ) {
          exportedTemplateAttachmentMap[fullKey] =
            component['properties']['jsonpath'];
        } else {
          schemaMap[fullKey] = component['properties']['jsonpath'];
        }
      }
      // If this component is itself a repeating/array component, its own (fully-qualified) key
      // becomes the path prefix for all of its descendants
      const childPrefix = InboundQueueWorker.arrayComponentTypes.includes(
        component['type'],
      )
        ? `${fullKey}.`
        : pathPrefix;
      if (
        typeof component['components'] === 'object' &&
        component['components'] != null
      ) {
        this.grabDynamicFieldMappingsRecursive(
          component['components'],
          schemaMap,
          childPrefix,
          exportedTemplateMap,
          exportedTemplateAttachmentMap,
        );
      } else if (
        typeof component['columns'] === 'object' &&
        component['columns'] != null
      ) {
        this.grabDynamicFieldMappingsRecursive(
          component['columns'],
          schemaMap,
          childPrefix,
          exportedTemplateMap,
          exportedTemplateAttachmentMap,
        );
      }
    }
  }

  /**
   * Recursively looks for the component with key "Base_Paths"
   * @param components the root components object in the version schema
   * @returns the properties of the "Base_Paths" component, or undefined if not found
   */
  grabJsonBasePathRecursive(
    components: Array<object> | undefined | null,
  ): object | undefined {
    for (const component of components) {
      if (component['key'] == 'Base_Paths' && component['properties']) {
        const basePathMap = structuredClone(component['properties']) as object;
        return basePathMap;
      }
      if (
        typeof component['components'] === 'object' &&
        component['components'] != null
      ) {
        this.grabJsonBasePathRecursive(component['components']);
      } else if (
        typeof component['columns'] === 'object' &&
        component['columns'] != null
      ) {
        this.grabJsonBasePathRecursive(component['columns']);
      }
    }
  }

  /**
   * Recursively looks for a component with the given key that has properties
   * @param components the root components object in the version schema
   * @param key the key of the component to look for
   * @returns a copy of the properties of the first matching component, or undefined if not found
   */
  grabComponentPropertiesRecursive(
    components: Array<object> | undefined | null,
    key: string,
  ): object | undefined {
    for (const component of components ?? []) {
      if (component['key'] == key && component['properties']) {
        return structuredClone(component['properties']) as object;
      }
      const children = component['components'] ?? component['columns'];
      if (typeof children === 'object' && children != null) {
        const found = this.grabComponentPropertiesRecursive(children, key);
        if (found) {
          return found;
        }
      }
    }
    return undefined;
  }

  /**
   * Whether CDOGS generation was turned off for the form with the "disableGeneration" property of the
   * hidden CDOGS_Settings component. CHEFS custom properties are strings, so "true" disables it.
   * @param components the root components object in the version schema
   */
  isCdogsGenerationDisabled(
    components: Array<object> | undefined | null,
  ): boolean {
    const settings = this.grabComponentPropertiesRecursive(
      components,
      cdogsSettingsKey,
    );
    return String(settings?.['disableGeneration']).toLowerCase() === 'true';
  }

  /**
   * Replaces base path markers, denoted by $ at the start of a json path, with their respective
   * base paths as defined by the the base path map.
   * @param schemaMap the map created by the grabDynamicFieldMappingsRecursive function
   * @param basePathMap the map created by the grabJsonBasePathRecursive function
   */
  formatSchemaMapWithBasePaths(schemaMap: object, basePathMap: object) {
    for (const [key, value] of Object.entries(schemaMap)) {
      if (typeof value === 'object' && value !== null) {
        this.formatSchemaMapWithBasePaths(value, basePathMap);
      }
      if (typeof value === 'string' && value.startsWith('$')) {
        const basePath = value.substring(1, value.indexOf('>'));
        schemaMap[key] = (schemaMap[key] as string).replace(
          '$' + basePath,
          basePathMap[basePath],
        );
      }
    }
  }

  /**
   * Recursively searches submission data for a property with the given key, looking inside
   * nested objects and repeating groups (arrays) until it is found, similar to how
   * grabJsonBasePathRecursive searches the schema tree for the "Base_Paths" component.
   * @param datum the submission data (or a nested part of it) to search
   * @param key the property key to search for
   * @returns the value found at the given key, or undefined if it is not present anywhere in datum
   */
  grabFieldValueRecursive(datum: unknown, key: string): unknown {
    if (datum === null || typeof datum !== 'object') {
      return undefined;
    }
    if (!Array.isArray(datum) && key in datum) {
      return datum[key];
    }
    for (const value of Array.isArray(datum) ? datum : Object.values(datum)) {
      const found = this.grabFieldValueRecursive(value, key);
      if (found !== undefined) {
        return found;
      }
    }
    return undefined;
  }

  /**
   * Checks whether a form submission is approved for ingestion. Forms whose config does not set
   * requiresApprovalForIngestion are always approved. Otherwise, the submission data is searched
   * recursively for an "isApprovedForIngestion" field (a checkbox or non-empty textbox in
   * form.io), which must be truthy for the submission to be approved.
   * @param formId the id of the form the submission belongs to
   * @param submissionData the submission data to search
   * @returns true if the submission is approved for ingestion
   */
  checkApprovedForIngestion(formId: string, submissionData: object): boolean {
    if (!this.formConfigs[formId]?.requiresApprovalForIngestion) {
      return true;
    }
    return Boolean(
      this.grabFieldValueRecursive(submissionData, isApprovedForIngestionKey),
    );
  }

  /**
   * Recursively resolves the remaining pathArray (starting at index) against datum, correlating
   * through any genuine repeating-group (array) boundaries encountered along the way, including
   * nested ones (a repeating group within a repeating group).
   * @param datum the value currently being navigated - an object, array, or scalar
   * @param pathArray the full path being resolved
   * @param index the next segment of pathArray to consume
   * @returns the resolved value (or undefined if not found), and arrayDepth: how many genuine
   * repeating-group (array) boundaries were crossed while resolving the remaining path. Plain
   * object property access after entering an array does not add to arrayDepth (e.g. a nested
   * object within a grid row); only a further array actually being iterated over does. A value
   * that happens to itself be an array, but with no remaining path segments left to resolve, is a
   * terminal/leaf value (e.g. a multi-select field) and does not count towards arrayDepth either
   */
  resolveObjectPath(
    datum: unknown,
    pathArray: Array<string>,
    index: number,
  ): { value: unknown; arrayDepth: number } {
    if (index >= pathArray.length) {
      return { value: datum, arrayDepth: 0 };
    }
    if (datum === undefined || datum === null) {
      return { value: undefined, arrayDepth: 0 };
    }
    if (Array.isArray(datum)) {
      // genuine repeating group: correlate the remaining path across every row
      let hasValue = false;
      let childDepth = 0;
      const values = datum.map((row) => {
        const resolved =
          row === undefined || row === null
            ? { value: undefined, arrayDepth: 0 }
            : this.resolveObjectPath(
                row[pathArray[index]],
                pathArray,
                index + 1,
              );
        if (resolved.value !== undefined) {
          hasValue = true;
          childDepth = Math.max(childDepth, resolved.arrayDepth);
        }
        return resolved.value;
      });
      return {
        value: hasValue ? values : undefined,
        arrayDepth: 1 + childDepth,
      };
    }
    // plain object property access does not add array depth
    return this.resolveObjectPath(
      datum[pathArray[index]],
      pathArray,
      index + 1,
    );
  }

  /**
   * Finds if any value(s) match the path in the given object. Works for paths with objects and arrays.
   * @param obj the input object
   * @param pathArray an array denoting the path, with [ at the end of each string denoting an array path
   * @returns an object containing the value(s) found at the path specified (or undefined if not
   * found), and arrayDepth: the number of genuine repeating-group levels represented in the value
   * - see resolveObjectPath
   */
  checkObjectPathWithArray(
    obj,
    pathArray,
  ): { value: unknown; arrayDepth: number } {
    return this.resolveObjectPath(obj, pathArray, 0);
  }

  /**
   * Maps part of the output object based on ther input submission, and a single given submission and output path.
   * @param submission the data as submitted
   * @param outputObject the current output object for the mapping
   * @param submissionPath the submission path as string, with parts separated by "."
   * @param outputPath the output path as string, with parts separated by ">" and arrays denoted by "["
   * @returns the outputObject, with the mapping adding for all applicable items if they exist in the submission
   */
  mapSubmissionUsingSchemaRecursive(
    submission: object,
    outputObject: object,
    submissionPath,
    outputPath,
  ): object {
    // Get submission path as array
    const submissionPathArray = this.convertFormKeytoPath(submissionPath);

    // Check if submission path exists
    const { value: submissionInfo, arrayDepth } = this.checkObjectPathWithArray(
      submission,
      submissionPathArray,
    );

    if (submissionInfo !== undefined) {
      // Get output path as array
      const outputPathArray = this.convertJsonpathToPath(outputPath);
      // Map the object recursively
      return this.mapSubmissionInnerObjectRecursive(
        submissionInfo,
        outputObject,
        outputPathArray,
        arrayDepth,
      );
    }
    return outputObject;
  }

  /**
   * Maps part of the output object based on ther input submission, and a single given submission and output path.
   * @param submissionInfo the data as submitted
   * @param outputObject the current output object for the mapping
   * @param outputPathArray the output path as an array
   * @param arrayDepth the number of remaining genuine repeating-group levels represented in
   * submissionInfo (as computed from the schema tree by grabDynamicFieldMappingsRecursive). While
   * this is greater than 0, an array-typed submissionInfo is spread across one output array
   * element per row; once it reaches 0, an array-typed submissionInfo is instead embedded as-is
   * (e.g. a multi-select field's value)
   * @returns the output object
   */
  mapSubmissionInnerObjectRecursive(
    submissionInfo,
    outputObject,
    outputPathArray,
    arrayDepth = 0,
  ) {
    // Create internal structure, if it doesn't exist
    let referenceObject = outputObject;
    for (let i = 0; i < outputPathArray.length; i = i + 1) {
      let output = outputPathArray[i];
      // Determine if previous item is an array
      if (Array.isArray(referenceObject)) {
        // Create inner objects for next property
        if (Array.isArray(submissionInfo)) {
          if (referenceObject.length === 0) {
            // create inner objects
            if (arrayDepth > 0) {
              // genuine repeating group: one output element per submission row
              for (const item of submissionInfo) {
                referenceObject.push(
                  this.mapSubmissionInnerObjectRecursive(
                    item,
                    {},
                    outputPathArray.slice(i),
                    arrayDepth - 1,
                  ),
                );
              }
            } else {
              // value is simply array-typed (e.g. a multi-select): embed it as-is
              referenceObject.push(
                this.mapSubmissionInnerObjectRecursive(
                  submissionInfo,
                  {},
                  outputPathArray.slice(i),
                  arrayDepth,
                ),
              );
            }
          } else if (
            referenceObject.length === 1 &&
            submissionInfo.length !== 1
          ) {
            // this array position was already established as a single shared wrapper by a
            // different, unrelated field (e.g. one with no genuine repeating group of its own);
            // merge into that single element instead of trying to correlate by row index, and
            // keep the arrayDepth budget for a later bracket that represents this field's own
            // repeating group
            this.mapSubmissionInnerObjectRecursive(
              submissionInfo,
              referenceObject[0],
              outputPathArray.slice(i),
              arrayDepth,
            );
          } else if (arrayDepth > 0) {
            // inner objects already created, correlate by row index
            const rowCount = Math.min(
              referenceObject.length,
              submissionInfo.length,
            );
            for (let j = 0; j < rowCount; j = j + 1) {
              this.mapSubmissionInnerObjectRecursive(
                submissionInfo[j],
                referenceObject[j],
                outputPathArray.slice(i),
                arrayDepth - 1,
              );
            }
          } else {
            // another array-typed value sharing the same already-created single element
            this.mapSubmissionInnerObjectRecursive(
              submissionInfo,
              referenceObject[0],
              outputPathArray.slice(i),
              arrayDepth,
            );
          }
        } else {
          if (referenceObject.length === 0) {
            // create inner object
            referenceObject.push(
              this.mapSubmissionInnerObjectRecursive(
                submissionInfo,
                {},
                outputPathArray.slice(i),
                arrayDepth,
              ),
            );
          } else {
            // inner object already created
            for (const item of referenceObject) {
              this.mapSubmissionInnerObjectRecursive(
                submissionInfo,
                item,
                outputPathArray.slice(i),
                arrayDepth,
              );
            }
          }
        }
        break;
      }

      // Determine if next item is array or object
      else if (this.isArrayOrObject(output) === 'object') {
        if (i === outputPathArray.length - 1) {
          referenceObject[output] = submissionInfo;
        } else if (!referenceObject[output]) {
          referenceObject[output] = {};
        }
      } else {
        output = output.substring(0, output.length - 1); // remove array indicator from name
        if (i === outputPathArray.length - 1) {
          referenceObject[output] = submissionInfo;
        } else if (!referenceObject[output]) {
          referenceObject[output] = [];
        }
      }

      // Go to next level for next iteration
      referenceObject = referenceObject[output];
    }

    return outputObject;
  }

  isArrayOrObject(path: string) {
    return path.endsWith('[') ? 'array' : 'object';
  }

  /**
   * @param body the CHEFS submission response
   * @param insertExportedTemplate whether a PDF will be generated for the submission. If so, the
   * placeholder for it is mapped to the output path of each component with an "insertExportedTemplate"
   * property, together with the components with an "exportedTemplateAttachment" property, as a new
   * array element appended after any existing ones. Otherwise, those components are left out of the
   * upstream body
   */
  formatDynamicForUpstream(body: object, insertExportedTemplate = false) {
    const submissionData = body['submission']['submission']['data'];
    const fieldSchema = body['version']['schema']['components'];
    const formId = body['version']['formId'];
    const schemaMap = {};
    const exportedTemplateMap = {};
    const exportedTemplateAttachmentMap = {};
    // Grab base paths, if applicable
    const basePathMap = this.grabJsonBasePathRecursive(fieldSchema);
    // Grab submission data -> output key name mapping
    this.grabDynamicFieldMappingsRecursive(
      fieldSchema,
      schemaMap,
      '',
      exportedTemplateMap,
      exportedTemplateAttachmentMap,
    );
    if (basePathMap && Object.keys(basePathMap).length !== 0) {
      // Add base paths into output path keys, if applicable
      this.formatSchemaMapWithBasePaths(schemaMap, basePathMap);
      this.formatSchemaMapWithBasePaths(exportedTemplateMap, basePathMap);
      this.formatSchemaMapWithBasePaths(
        exportedTemplateAttachmentMap,
        basePathMap,
      );
    }
    let upstreamBody = {};
    for (const [submissionPath, outputPath] of Object.entries(schemaMap)) {
      // For each input -> output mapping, map all applicable parts of submission data
      upstreamBody = this.mapSubmissionUsingSchemaRecursive(
        submissionData,
        upstreamBody,
        submissionPath,
        outputPath,
      );
    }
    if (insertExportedTemplate && Object.keys(exportedTemplateMap).length > 0) {
      // Map the attachment holding the generated PDF separately, so that it does not merge into
      // attachments already in the body
      let generatedBody = {};
      for (const [submissionPath, outputPath] of Object.entries(
        exportedTemplateAttachmentMap,
      )) {
        generatedBody = this.mapSubmissionUsingSchemaRecursive(
          submissionData,
          generatedBody,
          submissionPath,
          outputPath,
        );
      }
      for (const outputPath of Object.values(exportedTemplateMap)) {
        generatedBody = this.mapSubmissionInnerObjectRecursive(
          exportedTemplatePlaceholder,
          generatedBody,
          this.convertJsonpathToPath(outputPath as string),
        ) as object;
      }
      this.appendGeneratedAttachment(upstreamBody, generatedBody);
    }
    console.log(util.inspect(upstreamBody, true, 10));
    // Format the request as required for outbound worker and siebel
    return this.formatSiebelUpstream(upstreamBody, submissionData, formId);
  }

  /**
   * Adds the generated attachment to the upstream body. Arrays in it are appended to the arrays at the same
   * path in the body (created if there are none), so existing elements, such as other attachments, are
   * left alone, and the generated attachment is the only element if there were none. Anything else is
   * merged in
   * @param target the upstream body
   * @param generated what was mapped from the components for the generated attachment
   */
  appendGeneratedAttachment(target: object, generated: object) {
    for (const [key, value] of Object.entries(generated)) {
      if (Array.isArray(value)) {
        if (!Array.isArray(target[key])) {
          target[key] = [];
        }
        target[key].push(...value);
      } else if (typeof value === 'object' && value !== null) {
        if (typeof target[key] !== 'object' || target[key] === null) {
          target[key] = {};
        }
        this.appendGeneratedAttachment(target[key], value);
      } else {
        target[key] = value;
      }
    }
  }

  async processFormSubmission(job: Job<any, any, string>) {
    const data = job.data;

    // Get CHEFS form data from upstream before persisting anything, so that submissions that
    // are rejected (unsupported form, or not yet approved for ingestion) never get an entry in
    // the DB
    let response;
    try {
      response =
        await this.requestPreparerService.getFormSubmissionPayload(data);
    } catch (error) {
      if (isAxiosError(error)) {
        await blockQueueIfChefsUnavailable(
          error,
          this.inboundQueue,
          this.logger,
        );
        throw error; // return to queue
      } else {
        // Complete job if form is not currently accepted; nothing was persisted
        this.logger.error(error, undefined, {
          formSubmissionId: job.id,
          formId: data['meta']?.['formId'],
        });
        return;
      }
    }

    const formId = data['meta']?.['formId'];
    const submissionData = response.data['submission']['submission']['data'];
    if (!this.checkApprovedForIngestion(formId, submissionData)) {
      // Complete job if form submission is not yet approved for ingestion; nothing was persisted
      this.logger.log(
        `Form submission with id '${job.id}' is not approved for ingestion, skipping...`,
      );
      return;
    }

    // Get the form's document template (cached) before persisting anything, for the same reason
    const template = await this.getDocumentTemplateToGenerate(
      formId,
      response.data?.['version']?.['schema']?.['components'],
    );

    // Check if data has already been added to DB. If not, add it
    let requestData = await this.requestDBService.findOneByFormSubmissionId(
      job.id,
    );
    if (requestData == null) {
      requestData = await this.requestDBService.createWebhookEntry(
        job.id,
        data,
      );
    }

    // Add to outbound queue
    let updateObject;
    try {
      updateObject = this.formatDynamicForUpstream(
        response.data,
        Boolean(template),
      );
    } catch (error) {
      // Complete job and delete DB entry if form is not formatted correctly
      this.logger.error(`Formatting error`);
      this.logger.error(error);
      await this.requestDBService.remove(requestData.id);
      return;
    }
    let result;
    try {
      result = await this.requestDBService.updateAndAddToQueue(
        updateObject,
        requestData.id,
      );
    } catch (error) {
      this.logger.error(error);
      if (isDatabaseConnectionError(error)) {
        throw error; // handled in process(), which blocks the queue
      }
      throw new BadRequestException([dbUpdateError]);
    }

    // Notify user that webhook submission was received
    await this.mailerService.sendWebhookSubmissionSuccess(
      result.email,
      response.data['submission']['confirmationId'],
    );
    this.logger.log(`Grabbed form data for request with id '${result.id}'`);
  }

  /**
   * Gets the form's CDOGS template if a PDF is to be generated for its submissions: there is a template
   * in CHEFS and generation was not disabled in the form
   * @returns the template, or null if no PDF is to be generated
   */
  private async getDocumentTemplateToGenerate(
    formId: string,
    components: Array<object> | undefined,
  ): Promise<FormDocumentTemplate | null> {
    if (this.isCdogsGenerationDisabled(components)) {
      return null;
    }
    try {
      return await this.requestPreparerService.getFormDocumentTemplate(formId);
    } catch (error) {
      await blockQueueIfChefsUnavailable(error, this.inboundQueue, this.logger);
      throw error; // uses an attempt
    }
  }

  /**
   * Alerts when an inbound job fails, so a permanently failed job (one that has exhausted its
   * retries, or stalled - e.g. due to a server crash mid-processing - more times than BullMQ's
   * maxStalledCount) doesn't fail silently. This is the only signal available for such jobs,
   * since BullMQ will not retry them further on its own. A job that stalled too many times is
   * reported to the worker as an UnrecoverableError, which skips retries even if attemptsMade is
   * below the configured limit, so that case is also treated as permanent here.
   * @param job the job that failed
   * @param error the error that caused the latest attempt to fail
   */
  @OnWorkerEvent('failed')
  async onFailed(job: Job<any, any, string>, error: Error) {
    const attemptsMade = job.attemptsMade;
    const maxAttempts = job.opts?.attempts ?? 1;
    const isPermanentFailure =
      attemptsMade >= maxAttempts || error instanceof UnrecoverableError;
    const context = {
      formSubmissionId: job.id,
      formId: job.data?.['meta']?.['formId'],
      attemptsMade,
      maxAttempts,
    };
    if (isPermanentFailure) {
      this.logger.error(
        `Inbound job with id '${job.id}' permanently failed after ${attemptsMade} attempt(s) and will not be retried automatically. If a DB entry was already created for this submission, it may require manual investigation/cleanup. Failure reason: ${error?.message}`,
        error?.stack,
        context,
      );
      // Best-effort notification only: sendAdminAlert never throws, so this is attempted once
      // and is not retried if it fails.
      await this.mailerService.sendAdminAlert(
        `Retry Mechanism Alert: Inbound job permanently failed`,
        `Inbound job with id '${job.id}' (form id '${context.formId}') permanently failed after ${attemptsMade} attempt(s) and will not be retried automatically.\n` +
          `If a DB entry was already created for this submission, it may require manual investigation/cleanup.\n` +
          `Failure reason: ${error?.message}`,
      );
    } else {
      this.logger.error(
        `Inbound job with id '${job.id}' failed on attempt ${attemptsMade} of ${maxAttempts} and will be retried. Failure reason: ${error?.message}`,
        error?.stack,
        context,
      );
    }
  }
}
