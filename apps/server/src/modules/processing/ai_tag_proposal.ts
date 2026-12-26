import type {StructuredAnnotations} from '../entries/structured_annotations.js';
import type {CurrentInformationEntry} from '../entries/index.js';

export type AiTagProposalProviderErrorCode =
  | 'ai_operations_paused'
  | 'ai_batch_budget_paused'
  | 'ai_price_window_closed'
  | 'ai_provider_timeout'
  | 'ai_provider_unavailable'
  | 'ai_provider_rejected'
  | 'ai_provider_invalid_response';

export class AiTagProposalProviderError extends Error {
  public readonly code: AiTagProposalProviderErrorCode;

  public constructor(
    code: AiTagProposalProviderErrorCode,
    public readonly detail?: string,
  ) {
    super('The AI tag proposal provider operation failed.');
    this.name = 'AiTagProposalProviderError';
    this.code = code;
  }
}

export interface AiTagProposalProviderResult {
  readonly annotations: StructuredAnnotations;
  readonly summary: string;
}

export interface AiTagProposalProviderPort {
  readonly providerKey:
    'openai-responses-v1' | 'deepseek-responses-v1' | 'external-agent-v1';
  readonly model: string;
  readonly promptVersion: string;

  proposeTags(
    entry: Readonly<CurrentInformationEntry>,
    retryDetail?: string,
  ): Promise<Readonly<AiTagProposalProviderResult>>;

  /** One request; each identity retains its own success or validation failure. */
  proposeTagsBatch?(
    entries: readonly Readonly<CurrentInformationEntry>[],
  ): Promise<
    readonly Readonly<{
      entryId: string;
      expectedRevision: number;
      result?: Readonly<AiTagProposalProviderResult>;
      errorCode?: 'ai_provider_invalid_response';
      errorDetail?: string;
    }>[]
  >;
}
