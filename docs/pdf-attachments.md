# PDF attachments for form submissions (CDOGS)

A form can optionally be configured so that, after its submission has been created in Siebel, a PDF of the
submission is generated with [CDOGS](https://github.com/bcgov/common-document-generation-service/wiki/Quick-Start)
and attached to the newly created record (e.g. a memo).

## Flow

1. The outbound worker sends the request to Siebel. On success, the request is removed from the DB and the
   success email is sent, as before.
2. If the submission's form has a `pdfAttachment` config, `PdfAttachmentService` then:
   1. reads the created record `Id` from the Siebel response (`items[0].Id`),
   2. fetches the submission data from CHEFS,
   3. renders the template with CDOGS (`POST /template/render`, `convertTo: pdf`),
   4. `PUT`s the PDF to the Siebel attachments endpoint, linked to the created record's `Id`.

## Best effort

Nothing in this flow can fail or retry the job; the record already exists in Siebel. If any step fails, the failure is
logged and an email is sent to `MAIL_ADMIN_TARGET_ADDRESS` containing the failed step, the reason, the created record
`Id`, the form/submission/confirmation ids, the submitting user, and the request body used to create the record, so the
attachment can be created manually.

Because the attachment is created for every successful request, a form configured for the `updated` event creates a new
attachment each time the submission is updated.

## Configuration

Environment variables (all optional unless a form has `pdfAttachment`):

| Variable                     | Description                                                               |
| ---------------------------- | ------------------------------------------------------------------------- |
| `CDOGS_BASE_URL`             | CDOGS API base, e.g. `https://cdogs.api.gov.bc.ca/api/v2`                 |
| `CDOGS_ACCESS_TOKEN_URL`     | Keycloak token endpoint for the client credentials grant. Leave unset for a CDOGS without authentication (local) |
| `CDOGS_CLIENT_ID`            | CDOGS client id                                                           |
| `CDOGS_CLIENT_SECRET`        | CDOGS client secret                                                       |
| `PDF_TEMPLATE_DIR`           | Directory templates are read from; defaults to `/templates` (the PVC mount) |
| `ATTACHMENTS_POST_ENDPOINT`  | Siebel attachment endpoint (appended to `SIEBEL_UPSTREAM_URL`)            |
| `ATTACHMENTS_POST_WORKSPACE` | Siebel workspace for the attachment request, if one is used               |

Per form, add `pdfAttachment` to the entry in `CHEFS_FORM_CONFIGS`:

```json
{
  "formId": "form id here",
  "events": ["created"],
  "upstreamUrl": "/data/Memo/Memo",
  "requiresApprovalForIngestion": false,
  "apiKey": "api key here",
  "httpMethod": "PUT",
  "pdfAttachment": {
    "templatePath": "memo.docx",
    "category": "Documentation",
    "formDescription": "Submitted form",
    "status": "Profiled"
  }
}
```

| Property            | Required | Default                           | Description                                                  |
| ------------------- | -------- | --------------------------------- | ------------------------------------------------------------ |
| `templatePath`      | yes      |                                   | CDOGS template file, relative to `PDF_TEMPLATE_DIR`. Paths that resolve outside it are rejected |
| `templateFileType`  | no       | extension of `templatePath`       | e.g. `docx`                                                  |
| `fileName`          | no       | `Form Submission <confirmationId>` | Attachment name, without extension                           |
| `category`          | no       | `Documentation`                   | Siebel attachment `Category`                                 |
| `formDescription`   | no       |                                   | Siebel attachment `Form Description`                         |
| `status`            | no       | `Profiled`                        | Siebel attachment `Status`                                   |
| `template`          | no       |                                   | Siebel attachment `Template`                                 |
| `parentIdFieldName` | no       | `Memo Id`                         | Siebel field linking the attachment to the created record    |

## Templates

Templates are not built into the image. They live on a PVC mounted read-only at `/templates` (`PDF_TEMPLATE_DIR`), and
are read on every render, so adding or replacing a template needs no redeploy.

One-time setup (per namespace):

1. `oc apply -f helm/first-time-use-only/templates-pvc.yaml`
2. Copy templates onto the PVC using a temporary pod that mounts `social-retry-templates-pvc` read-write (the app
   itself mounts it read-only), e.g. `oc cp memo.docx <temp-pod>:/templates/memo.docx`, then delete the pod.
3. Reference the file as `"templatePath": "memo.docx"` in the form's `pdfAttachment` config.

If the PVC isn't wanted, set `pdfTemplates.enabled: false` in `helm/values.yaml`.

Templates use [Carbone](https://carbone.io/documentation.html#building-a-template) syntax. The form's submission data (the CHEFS `submission.data`, keyed by form field key) is the root of `d`, so use
`{d.<fieldKey>}` (e.g. `{d.continueFormContainer.Reporter_Name}`). Extra details are under `d._meta`:

```json
{
  "_meta": {
    "formId": "",
    "submissionId": "",
    "confirmationId": "",
    "createdRecordId": "",
    "submittedBy": { "idir": "", "email": "", "firstName": "", "lastName": "" }
  }
}
```

For example, `{d._meta.confirmationId}`. The CHEFS confirmation id is also available as `{d.chefs.confirmationId}`.

## Local CDOGS

```sh
colima start   # or any Docker runtime
docker run -d --name cdogs-local --platform linux/amd64 -p 3001:3000 -e CACHE_DIR=/tmp/cdogs-cache \
  ghcr.io/bcgov/common-document-generation-service:latest
```

Then set `CDOGS_BASE_URL=http://localhost:3001/api/v2` and leave the other `CDOGS_*` variables unset. The image is
amd64-only, so it runs under emulation on Apple Silicon. API docs: http://localhost:3001/api/v2/docs.
