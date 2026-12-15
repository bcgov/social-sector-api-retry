# PDF generation for form submissions (CDOGS)

A form can optionally have a PDF of each submission generated with
[CDOGS](https://github.com/bcgov/common-document-generation-service/wiki/Quick-Start) and sent to Siebel inside the same
request that creates the record (for example as a base64 attachment field in the upstream body).

## Flow

```
NATS -> inbound queue -> [cdogs queue] -> outbound queue -> Siebel
```

1. The inbound worker fetches the submission from CHEFS. If the form has a **document template** in CHEFS and generation is not
   disabled, the components marked with `insertExportedTemplate` get a placeholder instead of a value in the upstream body.
2. A request whose body has the placeholder is added to the `cdogs` queue; any other request skips that queue entirely and
   goes straight to the outbound queue.
3. The `cdogs` worker reads the submission and the form's template from CHEFS, renders the PDF with CDOGS (always `convertTo: pdf`),
   replaces the placeholder with the PDF (base64) in the request body, and adds the request to the outbound queue.
4. The outbound worker sends the body to Siebel as usual.

The queues process one job at a time per worker, so a request is fully through CDOGS before it enters the outbound queue.

## Setting up a form

1. In CHEFS, add a **document template** to the form (CHEFS supports one per form). The template file type is taken from the
   extension of the template's filename (e.g. `.docx`). If the form has no template, nothing is generated.
2. Add the attachment fields to the upstream body with dynamic mappings (see `dynamic-mapping-considerations.md`) as normal. On the
   component that should receive the PDF (e.g. the one mapped to `Attachment Id`), add the property `insertExportedTemplate`. It needs
   no value; its existence marks the field. The PDF is inserted as a base64 string at that component's `jsonpath`.
   - The other fields of the attachment (file name, file extension, category, ...) are mapped with components that have the
     property `exportedTemplateAttachment` (no value needed), for example hidden components with a default value, using the same
     array in their `jsonpath`s (e.g. `Attachments[>FileName`).
   - The generated attachment is **appended as a new array element after any other elements** at that path, so a form that already
     maps other attachments into the same array keeps them untouched. If there are none, the generated attachment is the only element.
     Components for the generated attachment must therefore not be the same components that map the other attachments.
   - Marked components should be outside repeating groups (Edit Grids); one PDF is inserted per marked component.
   - A form with a template but no `insertExportedTemplate` component generates nothing.
   - If generation is not needed, components with either property are left out of the upstream body.
3. Optional: to turn generation off while testing, add a hidden component with the key `CDOGS_Settings` and the property
   `disableGeneration` set to `true` (CHEFS custom properties are strings). Remove it or set it to `false` to turn it back on.

Templates are fetched from CHEFS and cached in memory per pod for `CHEFS_TEMPLATE_CACHE_TTL_MS` (default 5 minutes), so a new,
replaced or removed template takes effect within that time. The form's API key (`CHEFS_FORM_CONFIGS`) must be allowed to read
document templates.

## Template data

Templates use [Carbone](https://carbone.io/documentation.html#building-a-template) syntax. The root of `d` is the submission data
keyed by **API property name**, so use `{d.<apiPropertyName>}` (nested containers are nested objects, e.g.
`{d.continueFormContainer.Reporter_Name}`). CDOGS only fills tags that match a property name.

Metadata is under keys prefixed with a double underscore, so it does not collide with form fields:

```json
{
  "__chefs": { "submissionId": "", "confirmationId": "", "formVersion": 1 },
  "__meta": {
    "formId": "",
    "submissionId": "",
    "confirmationId": "",
    "submittedBy": { "idir": "", "email": "", "firstName": "", "lastName": "" }
  }
}
```

For example, `{d.__chefs.confirmationId}` or `{d.__meta.submittedBy.idir}`. The generated report is named
`Form Submission <confirmationId>.pdf`.

## Errors

The `cdogs` queue behaves like the outbound queue:

- **CDOGS unavailable** (connection error, 429, 502, 503, 504): the queue is rate limited for `CDOGS_RETRY_DELAY_MS` for all workers
  and pods; the job returns to the queue without using an attempt.
- **CHEFS rate limiting or unavailable**: the queue is rate limited for the time CHEFS asks for (or 60 seconds).
- **Database unreachable**: the queue is rate limited and the admin is emailed once per outage.
- **Other errors** (for example CDOGS rejecting the template): the job is retried up to `CDOGS_MAX_ATTEMPTS` times, `CDOGS_BACKOFF_DELAY_MS`
  apart. A PDF over 5 MiB, or a form whose template was removed meanwhile, fails without retries.
- When a job fails permanently the admin (`MAIL_ADMIN_TARGET_ADDRESS`) is emailed. The request is **not** sent to Siebel; its DB entry
  is kept and it can be re-queued once the cause is fixed. The outbound worker also refuses to send a body that still has the placeholder.

## Configuration

| Variable | Description |
| --- | --- |
| `CDOGS_BASE_URL` | CDOGS API base, e.g. `https://cdogs.api.gov.bc.ca/api/v2` |
| `CDOGS_ACCESS_TOKEN_URL` | Keycloak token endpoint for the client credentials grant. Leave unset for a CDOGS without authentication (local) |
| `CDOGS_CLIENT_ID`, `CDOGS_CLIENT_SECRET` | CDOGS client credentials |
| `CDOGS_RETRY_DELAY_MS` | How long the queue is blocked when CDOGS is unavailable (default 300000) |
| `CDOGS_BACKOFF_DELAY_MS` | Delay between attempts after unexpected errors (default 30000) |
| `CDOGS_MAX_ATTEMPTS` | Attempts for unexpected errors (default 10) |
| `CHEFS_GET_DOCUMENT_TEMPLATES_ENDPOINT` | CHEFS endpoint listing a form's templates; `formId` is replaced (default `/forms/formId/documentTemplates`) |
| `CHEFS_GET_DOCUMENT_TEMPLATE_ENDPOINT` | CHEFS endpoint for one template; `formId` and `documentTemplateId` are replaced. Only used if the list response has no template (default `/forms/formId/documentTemplates/documentTemplateId`) |
| `CHEFS_TEMPLATE_CACHE_TTL_MS` | How long a form's template (or lack of one) is cached in memory (default 300000) |

## Local CDOGS

```sh
colima start   # or any Docker runtime
docker run -d --name cdogs-local --platform linux/amd64 -p 3001:3000 -e CACHE_DIR=/tmp/cdogs-cache \
  ghcr.io/bcgov/common-document-generation-service:latest
```

Then set `CDOGS_BASE_URL=http://localhost:3001/api/v2` and leave the other `CDOGS_*` credentials unset. The image is
amd64-only, so it runs under emulation on Apple Silicon. API docs: http://localhost:3001/api/v2/docs.
