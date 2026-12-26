import {z} from 'zod';
import {
  reportEditSchema,
  reportRequestSchema,
  reportListSchema,
} from './report_contract.js';
import type {ReportPipeline} from './report_pipeline.js';
import type {ReportService} from './report_service.js';
import type {ExecutionAuthority} from './execution_authority.js';
import {OperationError} from './operation_error.js';

const selected = z
  .object({
    reportId: z.uuid(),
    publishedVersion: z.number().int().positive().optional(),
  })
  .strict();
const versioned = {
  reportId: z.uuid(),
  expectedVersion: z.number().int().positive(),
};
export const reportReadCommandSchemas = {
  report_preview: reportRequestSchema,
  reports_list: reportListSchema,
  report_read: selected,
  report_export: selected,
};
export const reportOwnerCommandSchemas = {
  report_create: z
    .object({
      requestKey: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/u),
      request: reportRequestSchema,
    })
    .strict(),
  report_generate: z.object(versioned).strict(),
  report_cancel: z.object(versioned).strict(),
  report_edit: z.object({...versioned, edit: reportEditSchema}).strict(),
};
export const REPORT_OPERATIONS = Object.freeze([
  ...Object.keys(reportReadCommandSchemas),
  ...Object.keys(reportOwnerCommandSchemas),
]);
export class ReportCommands {
  public constructor(
    private readonly authority: ExecutionAuthority,
    private readonly reports: ReportService,
    private readonly pipeline?: ReportPipeline,
  ) {}
  private publications() {
    if (!this.pipeline)
      throw new OperationError('rejected', 'research_unavailable');
    return this.pipeline;
  }
  public async execute(name: string, input: unknown) {
    switch (name) {
      case 'report_preview':
        return this.reports.preview(
          this.authority,
          parse(reportReadCommandSchemas.report_preview, input),
        );
      case 'reports_list': {
        const q = parse(reportReadCommandSchemas.reports_list, input);
        if (q.view === 'published')
          return this.publications().publications(this.authority, q);
        if (q.unreadOnly)
          throw new OperationError('invalid_input', 'invalid_report_input');
        return this.reports.list(this.authority, q.prioritizeActive, q);
      }
      case 'report_read':
      case 'report_export': {
        const {reportId, publishedVersion} = parse(selected, input);
        if (publishedVersion !== undefined)
          return this.publications().publication(
            this.authority,
            reportId,
            publishedVersion,
            name === 'report_export',
          );
        return name === 'report_read'
          ? this.reports.read(this.authority, reportId)
          : this.reports.export(this.authority, reportId);
      }
      case 'report_create': {
        const r = parse(reportOwnerCommandSchemas.report_create, input);
        return this.reports.create(this.authority, r.requestKey, r.request);
      }
      case 'report_generate': {
        const r = parse(reportOwnerCommandSchemas.report_generate, input);
        return this.reports.generate(
          this.authority,
          r.reportId,
          r.expectedVersion,
        );
      }
      case 'report_cancel': {
        const r = parse(reportOwnerCommandSchemas.report_cancel, input);
        return this.reports.cancel(
          this.authority,
          r.reportId,
          r.expectedVersion,
        );
      }
      case 'report_edit': {
        const r = parse(reportOwnerCommandSchemas.report_edit, input);
        return this.reports.edit(
          this.authority,
          r.reportId,
          r.expectedVersion,
          r.edit,
        );
      }
      default:
        throw new OperationError('invalid_input', 'unknown_report_operation');
    }
  }
}
function parse<T extends z.ZodType>(schema: T, input: unknown): z.output<T> {
  const r = schema.safeParse(input);
  if (!r.success)
    throw new OperationError('invalid_input', 'invalid_report_input');
  return r.data;
}
