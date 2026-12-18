const CONTENT_TYPE = 'application/json';
const urlMax = 32767; // max for a 16-bit signed integer, most urls are much shorter
const maxFileSizeBytes = 5242880; // 5MiB
const emailMax = 300;
const idirMax = 100;
const nameMax = 150;
const chefsRetryWaitSeconds = 60;
const databaseRetryWaitSeconds = 300;
const upstreamDateFormatNoTime = 'MM/dd/yyyy';
const uniformResponseParamName = 'uniformresponse';
const trustedIdirHeaderName = 'X-ICM-TrustedUsername';
const isApprovedForIngestionKey = 'isApprovedForIngestion';
// Hidden CHEFS component whose properties configure CDOGS generation for the form
const cdogsSettingsKey = 'CDOGS_Settings';
// Component property: if present, the generated PDF is inserted at the component's jsonpath
const insertExportedTemplateProperty = 'insertExportedTemplate';
// Component property: if present, the component is part of the attachment holding the generated PDF, and is
// mapped like any other field, but into a new array element appended after the existing ones
const exportedTemplateAttachmentProperty = 'exportedTemplateAttachment';
// Placeholder mapped into the upstream body at ingestion, replaced by the PDF (base64) in the CDOGS queue
const exportedTemplatePlaceholder = '__CDOGS_EXPORTED_TEMPLATE__';

export {
  CONTENT_TYPE,
  urlMax,
  maxFileSizeBytes,
  emailMax,
  idirMax,
  nameMax,
  chefsRetryWaitSeconds,
  databaseRetryWaitSeconds,
  upstreamDateFormatNoTime,
  uniformResponseParamName,
  trustedIdirHeaderName,
  isApprovedForIngestionKey,
  cdogsSettingsKey,
  insertExportedTemplateProperty,
  exportedTemplateAttachmentProperty,
  exportedTemplatePlaceholder,
};
