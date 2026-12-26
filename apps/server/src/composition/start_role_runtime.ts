import {loadAnnotationVocabulary} from '../application/annotation_vocabulary.js';
import {modelUsageScope} from '../platform/ai/model_usage_scope.js';
import {SystemAssistant} from '../application/system_assistant.js';
import {createAssistantCommandTools} from '../application/assistant_tools.js';
import {createAssistantApiTools} from '../transport/assistant_api_tools.js';
import {LocalAssistantSessionStore} from '../storage/assistant_session_store.js';
import {ResponsesAssistantProvider} from '../platform/ai/responses_assistant_provider.js';
import {decodeEntrySearchBody} from '../modules/entries/information_entry_search_request.js';
import {ResearchService} from '../application/research_service.js';
import {ReportPipeline} from '../application/report_pipeline.js';
import {PostgresResearchRepository} from '../platform/database/postgresql/postgres_research_repository.js';
import {DeepSeekSearchProvider} from '../platform/ai/deepseek_search_provider.js';
import {AiWorkQueue} from '../application/ai_work_queue.js';
import {
  matchesAnnotationFilter,
  annotationRecallAliases,
} from '../modules/entries/structured_annotations.js';
import {TopicService} from '../application/topic_service.js';
import {PostgresTopicRepository} from '../platform/database/postgresql/postgres_topic_repository.js';
import {ResponsesTopicProvider} from '../platform/ai/responses_topic_provider.js';
import {AnnotationService} from '../application/annotation_service.js';
import {SourceHistoryService} from '../application/source_history_service.js';
import {resolveHistoryTask} from '../application/source_history_processing.js';
import {SourceHistoryCheckpoint} from '../storage/source_history_checkpoint.js';
import {
  hasIndexBudget,
  historyIndexDocuments,
} from '../modules/subscriptions/source_history.js';
import {SourceDescriptionService} from '../application/source_description_service.js';
import {SourceSplitService} from '../application/source_split_service.js';
import {SourceDescriptionReader} from '../platform/sources/source_description_reader.js';
import {supplementWebBody} from '../platform/sources/policy_attachment.js';
import {PublicSourceHistoryReader} from '../platform/sources/source_history_reader.js';
import {McpSourceConnector} from '../platform/sources/mcp_source_connector.js';
import {importSourceConnectorDocuments} from '../modules/subscriptions/source_connector.js';
import {
  DEFAULT_SOURCE_RECEIVING,
  type Reception,
} from '../modules/subscriptions/source_receiving.js';
import {SourceQualityService} from '../application/source_quality_service.js';
import {PostgresDocumentPublicationRepository} from '../platform/database/postgresql/postgres_document_publication_repository.js';
import {
  DocumentPublicationService,
  publishedEntryRepository,
} from '../application/document_publication.js';
import {InboxPreviewService} from '../application/inbox_preview_service.js';
import {ReportService} from '../application/report_service.js';
import {PostgresReportRepository} from '../platform/database/postgresql/postgres_report_repository.js';
import {ResponsesReportProvider} from '../platform/ai/responses_report_provider.js';
import {DocumentIntakeService} from '../application/document_intake_service.js';
import {OperationError} from '../application/operation_error.js';
import {PostgresDocumentIntakeRepository} from '../platform/database/postgresql/postgres_document_intake_repository.js';
import {ResponsesDocumentIntelligenceProvider} from '../platform/ai/responses_document_intelligence_provider.js';
import {AgentCaptureService} from '../application/agent_capture_service.js';
import {IngestionService} from '../application/ingestion_service.js';
import {AiPriceService} from '../application/ai_price_service.js';
import {DEFAULT_EMBEDDING_SETTINGS} from '../modules/processing/ai_price_policy.js';
import {
  updateReviewPreferences,
  patchReviewPreferences,
} from '../storage/review_preferences_store.js';
import {
  AliyunInformationEntryEmbeddingProvider,
  ALIYUN_EMBEDDING_PROVIDER,
  ALIYUN_EMBEDDING_MODEL,
} from '../platform/ai/aliyun_information_entry_embedding_provider.js';
import {priceAwareFetch} from '../platform/ai/price_aware_fetch.js';
import {LocalModelUsageJournal} from '../platform/ai/model_usage_journal.js';
import {TagFailureStore} from '../platform/ai/tag_failure_store.js';
import {
  INGESTION_ACTOR_ID,
  ingestionTaskKey,
  type IngestionOrigin,
} from '../application/ingestion_contract.js';
import {
  PostgresIngestionRepository,
  recordIngestionCapture,
} from '../platform/database/postgresql/postgres_ingestion_repository.js';
import {PostgresEvidenceRepository} from '../platform/database/postgresql/postgres_evidence_repository.js';
import {BackgroundScheduler} from '../lifecycle/background_scheduler.js';
import {AgentTaskActions} from '../application/agent_task_actions.js';
import {AgentTaskService} from '../application/agent_task_service.js';
import {AgentCommands} from '../application/agent_commands.js';
import {DocumentUseCases} from '../application/document_use_cases.js';
import {EntryUseCases} from '../application/entry_use_cases.js';
import {RelationUseCases} from '../application/relation_use_cases.js';
import {
  ExecutionAuthority,
  DELEGATED_READ_OPERATIONS,
  type AgentWriteOperation,
} from '../application/execution_authority.js';
import {PostgresAgentTaskRepository} from '../platform/database/postgresql/postgres_agent_task_repository.js';
import {EntryTranslationService} from '../modules/entries/information_entry_translation.js';
import {ResponsesEntryTranslationProvider} from '../platform/ai/responses_entry_translation_provider.js';
import {EntryMarkdownExportService} from '../modules/entries/information_entry_markdown_export_service.js';
import type {RuntimeConfig} from '../config/runtime_config.js';
import {
  InformationEntryQuerySynthesisService,
  InformationEntryRetrievalService,
} from '../modules/entries/index.js';
import {
  AiAssociationProposalService,
  AiSplitProposalService,
  AiTagProposalService,
} from '../modules/processing/index.js';
import {
  connectorTitle,
  SourceConnectorRegistry,
  SourceSubscriptionService,
  type GitSourceSubscriptionReaderPort,
  type SourceConnectorPort,
} from '../modules/subscriptions/index.js';
import {
  ResponsesEntryAssociationProvider,
  ResponsesEntrySplitProvider,
  ResponsesEntryTagProvider,
  ANSWER_MAXIMUM_OUTPUT_TOKENS,
  ResponsesInformationEntryQuerySynthesisProvider,
  OpenAiInformationEntryEmbeddingProvider,
} from '../platform/ai/index.js';
import {
  GithubGitSourceSubscriptionReader,
  JsonApiSourceConnector,
  RssAtomSourceConnector,
  WebSourceConnector,
} from '../platform/sources/index.js';
import {
  createRuntimeDatabase,
  type DatabasePoolFactory,
} from '../database/database_readiness.js';
import {
  ReadinessGate,
  OperationalHealthService,
} from '../health/operational_health.js';
import {NodeTimerScheduler, SystemDeadline} from '../lifecycle/deadline.js';
import {
  SourceSubscriptionScheduler,
  type SourceSubscriptionSchedulerDependencies,
} from '../lifecycle/source_subscription_scheduler.js';
import {
  ProcessExitDecision,
  ProcessSignalSource,
  ShutdownCoordinator,
  type ExitDecision,
  type SignalSource,
} from '../lifecycle/shutdown_coordinator.js';
import {
  closeResourcesInReverse,
  startOwnedResources,
  toError,
  type ResourceStarter,
  type RuntimeResource,
} from '../lifecycle/runtime_resource.js';
import type {RuntimeLogger} from '../logging/structured_logger.js';
import {createLocalStorageServices} from '../platform/storage/local_storage_services.js';
import {
  createPostgresRepositories,
  type PostgresRepositorySet,
} from '../platform/database/postgresql/index.js';
import {
  createPgBossOptions,
  PgBossRuntime,
  roleUsesPgBoss,
  SystemPgBossFactory,
  type PgBossFactory,
} from '../queue/pg_boss_runtime.js';
import type {
  StorageServices,
  StorageServicesFactory,
} from '../storage/storage_services.js';
import {
  NestHealthListenerFactory,
  type HealthListenerFactory,
} from '../transport/nest_health_listener.js';
import {M1cApiService} from '../transport/m1c_api_service.js';
import {M1cWorkspaceTransfer} from '../workspace_transfer/m1c_workspace_transfer.js';

export interface StartedRoleRuntime {
  readonly workspaceId: string;
  readonly resources: readonly RuntimeResource[];
  readonly storage: Readonly<StorageServices>;
  readonly repositories: Readonly<PostgresRepositorySet>;
  readonly shutdown: ShutdownCoordinator;
  disposeSignalHandlers(): void;
}

export interface RoleRuntimeDependencies {
  readonly databasePoolFactory?: DatabasePoolFactory;
  readonly pgBossFactory?: PgBossFactory;
  readonly healthListenerFactory?: HealthListenerFactory;
  readonly signalSource?: SignalSource;
  readonly exitDecision?: ExitDecision;
  readonly storageServicesFactory?: StorageServicesFactory;
  readonly sourceSubscriptionReader?: GitSourceSubscriptionReaderPort;
  /** Trusted adapters supplied by the installed host; never loaded from prefs. */
  readonly sourceConnectors?: readonly SourceConnectorPort[];
  readonly sourceSubscriptionSchedulerStarter?: (
    dependencies: Readonly<SourceSubscriptionSchedulerDependencies>,
  ) => Promise<RuntimeResource>;
}

export async function startRoleRuntime(
  config: Readonly<RuntimeConfig>,
  logger: RuntimeLogger,
  dependencies: Readonly<RoleRuntimeDependencies> = {},
): Promise<StartedRoleRuntime> {
  const storage = await (
    dependencies.storageServicesFactory ?? createLocalStorageServices
  )(config.dataRoot);
  const deadline = new SystemDeadline(new NodeTimerScheduler());
  const database = createRuntimeDatabase(
    config,
    deadline,
    dependencies.databasePoolFactory,
  );
  const gate = new ReadinessGate();
  const repositories = createPostgresRepositories(database.pool);
  const health = new OperationalHealthService({
    role: config.role,
    gate,
    database: database.readiness,
  });
  const starters: ResourceStarter[] = [() => Promise.resolve(database)];

  if (roleUsesPgBoss(config.role)) {
    const factory = dependencies.pgBossFactory ?? new SystemPgBossFactory();
    starters.push(() =>
      PgBossRuntime.start({
        factory,
        config: createPgBossOptions(config, database.pool),
        shutdownTimeoutMs: config.shutdownTimeoutMs,
      }),
    );
  }

  const listenerFactory =
    dependencies.healthListenerFactory ?? new NestHealthListenerFactory();
  const address = listenerAddress(config);
  const embeddingSettings = async () =>
    (await storage.reviewPreferences.load(config.workspaceId)).aiPricePolicy
      ?.embedding ?? DEFAULT_EMBEDDING_SETTINGS;
  const embeddingJournal = new LocalModelUsageJournal(
    config.dataRoot + '/exports',
    config.workspaceId,
    undefined,
    {
      readBudget: async () => {
        const settings = await embeddingSettings();
        return {
          format: 'struinfo.ai-batch-budget.v1',
          workspaceId: config.workspaceId,
          batchId: 'embedding',
          model: ALIYUN_EMBEDDING_MODEL,
          limitCny: settings.limitCny,
          paused: !settings.enabled,
          offPeakOnly: false,
          inputCnyPerMillion: 0.5,
          cachedInputCnyPerMillion: 0.5,
          outputCnyPerMillion: 0,
        };
      },
      pause: async () => {
        await updateReviewPreferences(
          storage.reviewPreferences,
          config.workspaceId,
          (current) => {
            const policy = current.aiPricePolicy ?? {
              revision: 0,
              enabled: false,
            };
            return {
              next: patchReviewPreferences(current, {
                aiPricePolicy: {
                  ...policy,
                  revision: policy.revision + 1,
                  embedding: {
                    ...(policy.embedding ?? DEFAULT_EMBEDDING_SETTINGS),
                    enabled: false,
                  },
                },
              }),
              result: undefined,
            };
          },
        );
      },
    },
  );
  // Workspace lifetime limits. A change to a limit never changes the ledger key.
  const spendingJournal = (purpose: 'answer' | 'report') => {
    const field = purpose === 'answer' ? 'answerLimitCny' : 'reportLimitCny';
    const model = config.aiProposalProvider?.model ?? 'unconfigured';
    const priced =
      config.aiProposalProvider?.providerKey === 'deepseek-responses-v1' &&
      model === 'deepseek-flash';
    return new LocalModelUsageJournal(
      config.dataRoot + '/exports',
      config.workspaceId,
      undefined,
      {
        purpose,
        readBudget: async () => {
          const policy = (
            await storage.reviewPreferences.load(config.workspaceId)
          ).aiPricePolicy;
          const limitCny = policy?.[field] ?? 0;
          return {
            format: 'struinfo.ai-batch-budget.v1',
            workspaceId: config.workspaceId,
            batchId: purpose,
            model,
            limitCny,
            paused: !priced || !limitCny,
            offPeakOnly: false,
            // StruInfo estimates per million tokens for deepseek-flash.
            inputCnyPerMillion: 1,
            cachedInputCnyPerMillion: 0.02,
            outputCnyPerMillion: 4,
          };
        },
        pause: async () => {
          await updateReviewPreferences(
            storage.reviewPreferences,
            config.workspaceId,
            (current) => {
              const policy = current.aiPricePolicy ?? {
                revision: 0,
                enabled: false,
              };
              return {
                next: patchReviewPreferences(current, {
                  aiPricePolicy: {
                    ...policy,
                    revision: policy.revision + 1,
                    [field]: 0,
                  },
                }),
                result: undefined,
              };
            },
          );
        },
      },
    );
  };
  const answerJournal = spendingJournal('answer');
  const reportJournal = spendingJournal('report');
  const aiPrice = new AiPriceService(
    config.workspaceId,
    storage.reviewPreferences,
    config.aiProposalProvider?.providerKey,
    undefined,
    {
      configured: Boolean(config.dashScopeApiKey),
      budgetStatus: () => embeddingJournal.budgetStatus(),
    },
    async () => ({
      answer: await answerJournal.budgetStatus(),
      report: await reportJournal.budgetStatus(),
    }),
  );
  const usageJournal = new LocalModelUsageJournal(
    config.dataRoot + '/exports',
    config.workspaceId,
  );
  const dailyJournal = new LocalModelUsageJournal(
    config.dataRoot + '/exports/ingestion',
    config.workspaceId,
  );
  const sharedAiQueue = new AiWorkQueue(
    async () => (await aiPrice.executionSettings()).maxConcurrentRequests,
  );
  const queryPrice = {assertAllowed: () => aiPrice.assertQueryAllowed()};
  const answerFetch = priceAwareFetch(
    queryPrice,
    globalThis.fetch,
    answerJournal,
    sharedAiQueue,
  );
  const reportFetch = priceAwareFetch(
    aiPrice,
    globalThis.fetch,
    reportJournal,
    sharedAiQueue,
  );
  const checkAnswerBudget = async () => {
    const b = await answerJournal.budgetStatus(
      undefined,
      ANSWER_MAXIMUM_OUTPUT_TOKENS,
    );
    if (!b?.limitCny)
      throw new OperationError('rejected', 'answer_budget_required');
    if (b.paused)
      throw new OperationError('rejected', 'ai_pricing_unavailable');
    if (b.remainingCny <= (b.minimumCny ?? 0))
      throw new OperationError('rejected', 'answer_budget_insufficient');
    await queryPrice.assertAllowed();
  };
  const batchFetch = priceAwareFetch(
    aiPrice,
    globalThis.fetch,
    usageJournal,
    sharedAiQueue,
  );
  const dailyFetch = priceAwareFetch(
    aiPrice,
    globalThis.fetch,
    dailyJournal,
    sharedAiQueue,
  );
  const modelFetch: typeof fetch = (input, init) =>
    (modelUsageScope.getStore()?.ingestion ? dailyFetch : batchFetch)(
      input,
      init,
    );
  const aiSplitProposals =
    config.aiProposalProvider === undefined
      ? undefined
      : new AiSplitProposalService({
          workspaceId: config.workspaceId,
          sourceEntryLimit: async (snapshotId): Promise<number | undefined> =>
            (await sourceSplit.freeze(snapshotId)).sourceEntryLimit,
          blobStore: storage.blobStore,
          evidence: repositories.evidenceRead,
          entries: repositories.informationEntries,
          processing: repositories.processingRuns,
          provider: new ResponsesEntrySplitProvider(
            config.aiProposalProvider,
            modelFetch,
          ),
        });
  const annotationVocabulary = () =>
    loadAnnotationVocabulary(
      config.workspaceId,
      storage.reviewPreferences,
      repositories.informationEntries,
    );
  const tagFailures = new TagFailureStore(config.workspaceId, logger);
  const aiTagProposals =
    config.aiProposalProvider === undefined
      ? undefined
      : new AiTagProposalService({
          workspaceId: config.workspaceId,
          entries: repositories.informationEntries,
          processing: repositories.processingRuns,
          provider: new ResponsesEntryTagProvider(
            config.aiProposalProvider,
            modelFetch,
            annotationVocabulary,
            tagFailures.record,
          ),
        });
  const aiAssociationProposals =
    config.aiProposalProvider === undefined
      ? undefined
      : new AiAssociationProposalService({
          workspaceId: config.workspaceId,
          entries: repositories.informationEntries,
          associations: repositories.informationEntryAssociations,
          processing: repositories.aiAssociationProposals,
          provider: new ResponsesEntryAssociationProvider(
            config.aiProposalProvider,
            modelFetch,
          ),
        });
  const confirmedEntryAliases = async (
    vocabulary?: Awaited<ReturnType<typeof annotationVocabulary>>,
  ) => [
    ...annotationRecallAliases(vocabulary ?? (await annotationVocabulary())),
    ...((await storage.reviewPreferences.load(config.workspaceId)).vocabulary
      ?.aliases ?? []),
  ];
  const agentTaskRepository = new PostgresAgentTaskRepository(database.pool);
  const documentIntakeRepository = new PostgresDocumentIntakeRepository(
    database.pool,
    config.workspaceId,
  );
  const documentPublications = new PostgresDocumentPublicationRepository(
    database.pool,
    config.workspaceId,
  );
  const knowledgeEntries = publishedEntryRepository(
    repositories.informationEntries,
    documentPublications,
  );
  const historyCheckpoint = new SourceHistoryCheckpoint(
    config.dataRoot + '/source-history/' + config.workspaceId,
  );
  const historyIndexBalance = async (sessionId: string, batchId: string) => {
    const balance = await embeddingJournal.budgetStatus(batchId);
    const spentCny = balance?.batchSpentCny ?? 0;
    return {
      spentCny,
      remainingCny: balance?.remainingCny ?? 0,
      paused: !config.dashScopeApiKey || !balance || balance.paused,
      requiredNanoCny: await historyCheckpoint.indexReservation(
        sessionId,
        batchId,
        spentCny,
      ),
    };
  };
  // The API owns the checkpoint. A separate worker must see pause and resume
  // without loading the article catalogue or relying on a stale in-memory copy.
  const historyIndexes = async () =>
    (await historyCheckpoint.load(true)).flatMap((session) => {
      const plan = session.plan,
        policy = plan?.processing;
      if (!plan || !policy?.embedding || policy.state === 'finished') return [];
      const ids = historyIndexDocuments(plan);
      return ids.length
        ? [
            {
              ids,
              sessionId: session.id,
              budgetId: policy.budgetId,
              limitCny: policy.embedding.limitCny,
              running: session.work === 'process' && policy.state === 'running',
            },
          ]
        : [];
    });
  const informationEntryRetrieval = new InformationEntryRetrievalService({
    annotationVocabulary: annotationVocabulary,
    aliases: confirmedEntryAliases,
    workspaceId: config.workspaceId,
    entries: knowledgeEntries,
    associations: repositories.informationEntryAssociations,
    index: repositories.informationEntrySearchIndex,
    protectedDocuments: async () =>
      (await historyIndexes()).flatMap((s) => s.ids),
    embeddingEnabled: async () => {
      if (!config.dashScopeApiKey) return true;
      const balance = await embeddingJournal.budgetStatus();
      return Boolean(balance && !balance.paused && balance.remainingCny > 0);
    },
    translations: repositories.entryTranslations,
    ...(config.dashScopeApiKey
      ? {
          embeddingProvider: new AliyunInformationEntryEmbeddingProvider(
            config.dashScopeApiKey,
            embeddingSettings,
            priceAwareFetch(
              queryPrice,
              globalThis.fetch,
              embeddingJournal,
              sharedAiQueue,
            ),
          ),
        }
      : config.embeddingProvider === undefined
        ? {}
        : {
            embeddingProvider: new OpenAiInformationEntryEmbeddingProvider(
              config.embeddingProvider,
            ),
          }),
  });
  const aiQuerySynthesis =
    config.aiProposalProvider === undefined
      ? undefined
      : new InformationEntryQuerySynthesisService({
          workspaceId: config.workspaceId,
          entries: knowledgeEntries,
          associations: repositories.informationEntryAssociations,
          retrieval: informationEntryRetrieval,
          checkAnswerBudget,
          provider: new ResponsesInformationEntryQuerySynthesisProvider(
            config.aiProposalProvider,
            answerFetch,
          ),
        });
  const entryTranslations = new EntryTranslationService({
    workspaceId: config.workspaceId,
    repository: repositories.entryTranslations,
    loadPublicEntry: async (entryId) =>
      (
        await repositories.informationEntries.loadCurrentEntriesByIds?.(
          config.workspaceId,
          false,
          [entryId],
        )
      )?.[0],
    ...(config.aiProposalProvider === undefined
      ? {}
      : {
          provider: new ResponsesEntryTranslationProvider(
            config.aiProposalProvider,
            modelFetch,
          ),
        }),
  });
  const ingestionRepository = new PostgresIngestionRepository(
    database.pool,
    config.workspaceId,
  );
  const captureRepository = (origin: IngestionOrigin, reception?: Reception) =>
    new PostgresEvidenceRepository(database.pool, (client, capture) =>
      recordIngestionCapture(
        client,
        capture,
        origin,
        reception ? {reception, newsBlobs: storage.blobStore} : {},
      ),
    );
  const intelligence = config.aiProposalProvider
    ? new ResponsesDocumentIntelligenceProvider(
        config.aiProposalProvider,
        modelFetch,
      )
    : undefined;
  const intakeWeb = new WebSourceConnector();
  const sourceDescriptionReader = new SourceDescriptionReader();
  const sourceDescription = new SourceDescriptionService({
    ...(intelligence ? {provider: intelligence} : {}),
    checkModelCall: () => aiPrice.assertAllowed(),
    read: (kind, url) => sourceDescriptionReader.read(kind, url),
  });

  const intake = new DocumentIntakeService({
    workspaceId: config.workspaceId,
    repository: documentIntakeRepository,
    evidence: repositories.evidenceRead,
    capture: repositories.evidence,
    blobStore: storage.blobStore,
    assertBodyChangeAllowed: async (snapshotIds) => {
      const [entries, tasks] = await Promise.all([
        repositories.informationEntries.loadCurrentEntries(
          config.workspaceId,
          true,
        ),
        agentTaskRepository.listForSnapshots(config.workspaceId, snapshotIds),
      ]);
      if (entries.some((entry) => snapshotIds.includes(entry.snapshotId)))
        throw new OperationError('conflict', 'intake_body_already_processed');
      const linked = tasks.filter(
        (task) =>
          task.request.kind === 'document' &&
          snapshotIds.includes(task.request.snapshotId),
      );
      if (
        linked.some((task) => ['queued', 'running'].includes(task.state.status))
      )
        throw new OperationError('conflict', 'intake_task_active');
      if (
        linked.some((task) =>
          task.state.steps.some((step) => step.kind === 'split'),
        )
      )
        throw new OperationError('conflict', 'intake_body_already_processed');
    },
    readWeb: (snapshotId, pageUrl) =>
      intakeWeb.read({
        subscriptionId: snapshotId,
        configuration: {pageUrl, additionalPaths: []},
      }),
    supplementBody: (doc, snapshotId) =>
      supplementWebBody(intakeWeb, doc, snapshotId),
    ...(intelligence ? {provider: intelligence} : {}),
  });
  const publication = new DocumentPublicationService(
    config.workspaceId,
    documentIntakeRepository,
    intake,
    repositories.informationEntries,
    () => agentTaskRepository.listPublicationTasks(config.workspaceId),
    documentPublications,
  );
  const topicRepository = new PostgresTopicRepository(
    database.pool,
    config.workspaceId,
  );
  const topics = new TopicService({
    similarities: (entryId) => informationEntryRetrieval.related(entryId, 64),
    sourceGuidance: async (snapshotId) =>
      (await sourceSplit.freeze(snapshotId)).processingProfile?.relations ?? '',
    budgetStatus: () => usageJournal.budgetStatus(),
    workspaceId: config.workspaceId,
    repository: topicRepository,
    entries: knowledgeEntries,
    associations: repositories.informationEntryAssociations,
    publications: documentPublications,
    vocabulary: annotationVocabulary,
    checkModelCall: () => aiPrice.assertBackgroundAllowed(),
    executionSettings: () => aiPrice.executionSettings(),
    ...(config.aiProposalProvider
      ? {
          provider: new ResponsesTopicProvider(
            config.aiProposalProvider,
            modelFetch,
          ),
        }
      : {}),
  });
  const annotations = new AnnotationService({
    workspaceId: config.workspaceId,
    preferences: storage.reviewPreferences,
    entries: repositories.informationEntries,
    stage: (id) => publication.stage(id),
  });
  const sourceSplit = new SourceSplitService({
    workspaceId: config.workspaceId,
    preferences: storage.reviewPreferences,
    evidence: repositories.evidenceRead,
    blobStore: storage.blobStore,
    entries: repositories.informationEntries,
    intake: documentIntakeRepository,
    workingCopyPending: async (id) =>
      (
        await repositories.informationDocumentWorkingCopies.load(
          config.workspaceId,
          id,
        )
      )?.state === 'editing',
    stage: (id) => publication.stage(id),
    ...(aiSplitProposals
      ? {
          verifyAiHoldout: (snapshotId, beforeCall) =>
            aiSplitProposals.verifyPublishedSplit(snapshotId, beforeCall),
        }
      : {}),
    checkModelCall: () => aiPrice.assertAllowed(),
    ...(intelligence ? {provider: intelligence} : {}),
  });
  const inbox = new InboxPreviewService({
    workspaceId: config.workspaceId,
    evidence: repositories.evidenceRead,
    blobStore: storage.blobStore,
    repository: documentIntakeRepository,
    origin: async (id) => (await ingestionRepository.read(id))?.origin,
    sources: async () => (await sourceSubscriptions.list()).subscriptions,
    checkModelCall: () => aiPrice.assertAllowed(),
    ...(intelligence ? {provider: intelligence} : {}),
    ...(config.aiProposalProvider
      ? {
          translationProvider: new ResponsesEntryTranslationProvider(
            config.aiProposalProvider,
            modelFetch,
          ),
        }
      : {}),
  });
  const reports = new ReportService({
    checkBudget: async () => {
      const budget = await reportJournal.budgetStatus();
      if (!budget?.limitCny || budget.remainingCny <= 0)
        throw new OperationError('rejected', 'report_budget_required');
      if (budget.paused)
        throw new OperationError('rejected', 'ai_pricing_unavailable');
    },
    filterEntries: async (request, entries) => {
      const confirmed = request.cutoff
        ? await documentPublications.confirmationTimes()
        : new Map<string, string>();
      const vocab = await annotationVocabulary();
      const topicRows = request.topicIds?.length
        ? await topicRepository.list('topic')
        : [];
      return entries.filter(
        (e) =>
          (!request.cutoff ||
            (confirmed.get(e.snapshotId) ?? e.capturedAt) <= request.cutoff) &&
          matchesAnnotationFilter(
            e.value.annotations,
            e.value.bodySha256,
            decodeEntrySearchBody({annotationFilter: request.annotationFilter})
              ?.annotationFilter,
            vocab,
          ) &&
          (!request.topicIds?.length ||
            topicRows.some(
              (t) =>
                request.topicIds?.includes(t.id) &&
                t.value.kind === 'topic' &&
                t.value.members.some(
                  (m) =>
                    m.entryId === e.entryId &&
                    m.decision !== 'excluded' &&
                    m.revision === e.revision,
                ),
            )),
      );
    },
    workspaceId: config.workspaceId,
    repository: new PostgresReportRepository(database.pool, config.workspaceId),
    entries: knowledgeEntries,
    evidence: repositories.evidenceRead,
    intake,
    checkModelCall: () => aiPrice.assertBackgroundAllowed(),
    checkOperations: () => aiPrice.assertBackgroundOperationsAllowed(),
    ...(config.aiProposalProvider
      ? {
          provider: new ResponsesReportProvider(
            config.aiProposalProvider,
            reportFetch,
          ),
        }
      : {}),
  });
  const researchRepository = new PostgresResearchRepository(
    database.pool,
    config.workspaceId,
  );
  const reportPipeline = new ReportPipeline({
    workspaceId: config.workspaceId,
    repository: researchRepository,
    reports,
    eventEntries: async (confirmedSince) =>
      (
        await documentPublications.loadPublished(
          config.workspaceId,
          false,
          undefined,
          {literals: [], confirmedSince},
        )
      ).entries,
    entries: (ids) =>
      ids && knowledgeEntries.loadCurrentEntriesByIds
        ? knowledgeEntries.loadCurrentEntriesByIds(
            config.workspaceId,
            false,
            ids,
          )
        : knowledgeEntries.loadCurrentEntries(config.workspaceId, false),
    budgetStatus: () => reportJournal.budgetStatus(),
  });
  const agentTasks = new AgentTaskService(
    config.workspaceId,
    agentTaskRepository,
    new AgentTaskActions({
      vocabulary: annotationVocabulary,
      sourceSplit,
      publication,
      knowledgeEntries,
      intake,
      ...(intelligence ? {intelligence} : {}),
      aliases: confirmedEntryAliases,
      workspaceId: config.workspaceId,
      blobStore: storage.blobStore,
      splitProcessing: repositories.processingRuns,
      evidence: repositories.evidenceRead,
      entries: repositories.informationEntries,
      associations: repositories.informationEntryAssociations,
      processing: repositories.processingRuns,
      associationProcessing: repositories.aiAssociationProposals,
      ...(aiSplitProposals ? {split: aiSplitProposals} : {}),
      ...(aiTagProposals ? {tags: aiTagProposals} : {}),
      ...(aiAssociationProposals ? {relations: aiAssociationProposals} : {}),
    }),
    (task) => ingestion.guard(task),
    {
      check: () => aiPrice.assertBackgroundAllowed(),
      withBudget: (batchId, run, attribution) =>
        modelUsageScope.run({batchId, ...attribution}, run),
      currentBudgetId: async (daily) =>
        (await (daily ? dailyJournal : usageJournal).budgetStatus())?.batchId,
      requiredBudget: () => modelUsageScope.getStore()?.requiredNanoCny,
      executionSettings: () => aiPrice.executionSettings(),
      checkOperations: () => aiPrice.assertBackgroundOperationsAllowed(),
      canResume: async (task) =>
        task.actorKind !== 'external_agent' ||
        (config.agentInterface?.identity === task.actorId &&
          config.agentInterface.processDocuments &&
          ((task.request.kind !== 'intake' &&
            !(
              task.request.kind === 'document' &&
              task.request.intake &&
              (await intake.record(task.request.snapshotId))?.value.receipt ===
                'pending'
            )) ||
            config.agentInterface.automate) &&
          (!(
            (task.request.kind === 'document' ||
              task.request.kind === 'intake') &&
            task.request.intake?.fetchFullText
          ) ||
            config.agentInterface.capture)),
    },
    () => {
      if (config.role === 'api' || config.role === 'all') sourceHistory.poll();
    },
  );
  const sourceSubscriptions = new SourceSubscriptionService({
    workspaceId: config.workspaceId,
    preferences: storage.reviewPreferences,
    processing: repositories.processingRuns,
    reader:
      dependencies.sourceSubscriptionReader ??
      new GithubGitSourceSubscriptionReader(),
    connectors: new SourceConnectorRegistry([
      new RssAtomSourceConnector(),
      new JsonApiSourceConnector(),
      new WebSourceConnector(),
      new McpSourceConnector(),
      ...(dependencies.sourceConnectors ?? []),
    ]),
    blobStore: storage.blobStore,
    evidence: repositories.evidence,
    evidenceForSubscription: (subscriptionId, reception) =>
      captureRepository({kind: 'subscription', subscriptionId}, reception),
    latestSourceSnapshot: async (sourceId, uri, gitDirectory) => {
      const [receipt] = await documentIntakeRepository.publicSourceReceipts(
        [sourceId],
        uri,
        false,
        gitDirectory,
      );
      return receipt;
    },
    pendingCounts: () => ingestionRepository.pendingSourceCounts(),
    evidenceRead: repositories.evidenceRead,
  });
  const automationAuthority = ExecutionAuthority.automation(
    config.workspaceId,
    INGESTION_ACTOR_ID,
  );
  const ingestion: IngestionService = new IngestionService(
    config.workspaceId,
    ingestionRepository,
    {
      start: (snapshotId, policy) =>
        agentTasks.start(automationAuthority, ingestionTaskKey(snapshotId), {
          kind: 'document',
          snapshotId,
          maxModelCalls: policy.settings.maxModelCalls,
          intake: policy.settings.intake ?? {fetchFullText: true},
        }),
      read: (taskId) => agentTasks.read(automationAuthority, taskId),
      resume: (task) =>
        agentTasks.control(
          automationAuthority,
          task.taskId,
          task.version,
          'resume',
        ),
      cancel: (task) =>
        agentTasks.control(
          automationAuthority,
          task.taskId,
          task.version,
          'cancel',
        ),
    },
    () => config.aiProposalProvider?.model,
    async () => (await sourceSubscriptions.list()).subscriptions,
    () => dailyJournal.budgetStatus(),
  );
  if (
    config.role === 'worker' ||
    config.role === 'api' ||
    config.role === 'all'
  ) {
    starters.push(() =>
      Promise.resolve(
        new BackgroundScheduler(
          'ingestion-scheduler',
          async () => {
            if (config.role === 'api' || config.role === 'all')
              sourceHistory.poll();
            if (config.role !== 'api') await ingestion.poll();
            await agentTasks.pollPriceDeferred();
            await reports.pollPriceDeferred();
            await topics.poll();
            await reportPipeline.poll();
            return false;
          },
          logger,
        ),
      ),
    );
  }
  if (
    (config.role === 'worker' || config.role === 'all') &&
    config.dashScopeApiKey
  ) {
    starters.push(() =>
      Promise.resolve(
        new BackgroundScheduler(
          'embedding-scheduler',
          async () => {
            if (!(await embeddingSettings()).enabled) return false;
            const {blocked, policy} = await aiPrice.status();
            if (
              blocked ||
              policy.operationsAllowed === false ||
              policy.backgroundPaused
            )
              return false;
            const plans = await historyIndexes();
            for (const plan of plans) {
              if (!plan.running) continue;
              const budget = await historyIndexBalance(
                plan.sessionId,
                plan.budgetId,
              );
              if (budget.paused || !hasIndexBudget(plan.limitCny, budget))
                continue;
              const scope: {
                batchId: string;
                embeddingLimitCny: number;
                requiredNanoCny?: number;
              } = {batchId: plan.budgetId, embeddingLimitCny: plan.limitCny};
              const {progress} = await modelUsageScope.run(scope, () =>
                informationEntryRetrieval.refresh(17, {
                  ids: plan.ids,
                  exclude: false,
                }),
              );
              if (scope.requiredNanoCny) {
                await historyCheckpoint.saveIndexWait(
                  plan.sessionId,
                  plan.budgetId,
                  budget.spentCny,
                  scope.requiredNanoCny,
                );
                if (config.role === 'all') sourceHistory.poll();
                continue;
              }
              if (progress.outcome === 'complete') {
                if (config.role === 'all' && progress.loadedEntryCount)
                  sourceHistory.poll();
                continue;
              }
              if (progress.outcome === 'provider_failed') return false;
              return (
                progress.updatedEntryCount > 0 && progress.staleEntryCount === 0
              );
            }
            const {progress} = await informationEntryRetrieval.refresh(17, {
              ids: plans.flatMap((p) => p.ids),
              exclude: true,
              deferIndexUpgrade: Boolean(
                (await dailyJournal.budgetStatus())?.deferIndexUpgrade,
              ),
            });
            if (progress.outcome === 'provider_failed')
              logger.write('warn', 'embedding_refresh_failed', {
                code: 'embedding_provider_unavailable',
              });
            return (
              progress.outcome === 'more' &&
              progress.embeddingInputCount > 0 &&
              progress.updatedEntryCount > 0 &&
              progress.staleEntryCount === 0
            );
          },
          logger,
        ),
      ),
    );
  }
  if (config.role === 'scheduler' || config.role === 'all') {
    starters.push(() =>
      (
        dependencies.sourceSubscriptionSchedulerStarter ??
        SourceSubscriptionScheduler.start
      )({
        subscriptions: sourceSubscriptions,
        logger,
      }),
    );
  }
  const entryMarkdownExports = new EntryMarkdownExportService({
    workspaceId: config.workspaceId,
    repository: repositories.entryMarkdownExports,
    blobStore: storage.blobStore,
    files: storage.entryMarkdownFiles,
  });
  const api =
    config.role === 'api' || config.role === 'all'
      ? new M1cApiService({
          aggregationTopics: topicRepository,
          documentIntakeRepository,
          workspaceId: config.workspaceId,
          blobStore: storage.blobStore,
          reviewPreferences: storage.reviewPreferences,
          evidenceRepository: repositories.evidence,
          manualImportEvidenceRepository: captureRepository({kind: 'upload'}),
          evidenceReadRepository: repositories.evidenceRead,
          informationEntryRepository: repositories.informationEntries,
          knowledgeEntries,
          stageDocument: (id) => publication.stage(id, 'manual'),
          informationDocumentWorkingCopyRepository:
            repositories.informationDocumentWorkingCopies,
          informationDocumentTagRepository:
            repositories.informationDocumentTags,
          informationEntryAssociationRepository:
            repositories.informationEntryAssociations,
          informationEntryRetrieval,
          entryTranslations,
          entryTranslationSearch: repositories.entryTranslations,
          informationEntryRestructureRepository:
            repositories.informationEntryRestructures,
          processingRunRepository: repositories.processingRuns,
          sourceSubscriptions,
          ...(aiSplitProposals === undefined ? {} : {aiSplitProposals}),
          ...(aiTagProposals === undefined ? {} : {aiTagProposals}),
          ...(aiAssociationProposals === undefined
            ? {}
            : {aiAssociationProposals}),
          ...(aiQuerySynthesis === undefined ? {} : {aiQuerySynthesis}),
          entryMarkdownExports,
          workspaceTransfer: new M1cWorkspaceTransfer({
            repository: repositories.workspaceTransfer,
            blobStore: storage.blobStore,
            reviewPreferences: storage.reviewPreferences,
            fileStore: storage.workspaceBundleFiles,
          }),
        })
      : undefined;
  const commandDependencies = {
    stageDocument: (id: string) => publication.stage(id, 'external_agent'),
    knowledgeEntries,
    documentIntakeRepository,
    blobStore: storage.blobStore,
    evidenceReadRepository: repositories.evidenceRead,
    informationEntryRepository: repositories.informationEntries,
    informationDocumentTagRepository: repositories.informationDocumentTags,
    informationDocumentWorkingCopyRepository:
      repositories.informationDocumentWorkingCopies,
    informationEntryAssociationRepository:
      repositories.informationEntryAssociations,
    informationEntryRetrieval,
    entryAliases: confirmedEntryAliases,
    annotationVocabulary: annotationVocabulary,
    reviewPreferences: storage.reviewPreferences,
    entryTranslationSearch: repositories.entryTranslations,
  };
  const capture = new AgentCaptureService(config.workspaceId, {
    blobStore: storage.blobStore,
    evidence: captureRepository({kind: 'upload'}),
    evidenceRead: repositories.evidenceRead,
    subscriptions: sourceSubscriptions,
  });
  const webCapture = new AgentCaptureService(config.workspaceId, {
    blobStore: storage.blobStore,
    evidence: new PostgresEvidenceRepository(database.pool, (client, item) =>
      recordIngestionCapture(
        client,
        item,
        {kind: 'upload'},
        {reviewOnly: true},
      ),
    ),
    evidenceRead: repositories.evidenceRead,
    subscriptions: sourceSubscriptions,
  });
  const research = new ResearchService({
    workspaceId: config.workspaceId,
    repository: researchRepository,
    queue: sharedAiQueue,
    checkAllowed: queryPrice.assertAllowed,
    withImmediateAnswer: (run) => aiPrice.withImmediateAnswer(run),
    checkAnswerBudget,
    visibleEntryIds: async (ids) =>
      new Set(
        (
          await documentPublications.loadPublished(
            config.workspaceId,
            false,
            ids,
          )
        ).entries.map((e) => e.entryId),
      ),
    ...(aiQuerySynthesis ? {local: aiQuerySynthesis} : {}),
    ...(config.aiProposalProvider
      ? {
          answer: new ResponsesInformationEntryQuerySynthesisProvider(
            config.aiProposalProvider,
            answerFetch,
          ),
        }
      : {}),
    ...(config.aiProposalProvider?.providerKey === 'deepseek-responses-v1'
      ? {web: new DeepSeekSearchProvider(config.aiProposalProvider.apiKey)}
      : {}),
    capture: (authority, key, doc) =>
      webCapture.importText(
        authority,
        {
          requestKey: key,
          title: doc.title.slice(0, 120) || doc.url.slice(0, 120),
          markdown: doc.content,
        },
        {
          url: doc.url,
          ...(doc.publishedAt ? {publishedAt: doc.publishedAt} : {}),
        },
      ),
  });
  const sourceQuality = new SourceQualityService(config.workspaceId, {
    preferences: storage.reviewPreferences,
    intake,
    snapshots: () =>
      repositories.evidenceRead.listSnapshots(config.workspaceId),
  });
  const sourceHistory = new SourceHistoryService({
    tasks: {
      limits: async () => {
        const [price, policy, budget, embedding] = await Promise.all([
          aiPrice.status(),
          ingestionRepository.policy(),
          usageJournal.budgetStatus(),
          config.dashScopeApiKey ? embeddingJournal.budgetStatus() : undefined,
        ]);
        return {
          model: config.aiProposalProvider?.model ?? '',
          allowed:
            price.policy.operationsAllowed !== false &&
            !price.policy.backgroundPaused &&
            !price.blocked,
          concurrency: price.policy.maxConcurrentRequests ?? 1,
          automaticRetryLimit: price.policy.automaticRetryLimit ?? 0,
          maxModelCalls: policy.settings.maxModelCalls,
          budget,
          ...(embedding && !embedding.paused
            ? {embeddingRemainingCny: embedding.remainingCny}
            : {}),
        };
      },
      indexStatus: async (batchId, ids, sessionId) => {
        const index = repositories.informationEntrySearchIndex;
        if (!index.loadRefreshBatch)
          throw new Error('search_index_refresh_unavailable');
        const [balance, batch] = await Promise.all([
          historyIndexBalance(sessionId, batchId),
          ids.length
            ? index.loadRefreshBatch(config.workspaceId, {
                limit: 0,
                documents: {ids, exclude: false},
                embeddingProvider: ALIYUN_EMBEDDING_PROVIDER,
                embeddingModel: ALIYUN_EMBEDDING_MODEL,
              })
            : undefined,
        ]);
        return {
          pending: batch?.remainingEntryCount ?? 0,
          ...balance,
        };
      },
      receipt: (id) => documentIntakeRepository.read(id),
      pauseBudget: (id) => usageJournal.pauseBatch(id),
      tasks: (id) =>
        agentTasks.list(ExecutionAuthority.owner(config.workspaceId), [id]),
      read: (id) =>
        agentTasks.read(ExecutionAuthority.owner(config.workspaceId), id),
      start: async (key, request) => {
        const policy = await ingestionRepository.policy();
        return agentTasks.start(
          ExecutionAuthority.owner(config.workspaceId),
          key,
          {
            ...request,
            intake: {
              ...(policy.settings.intake ?? {
                blockedKinds: ['promotion', 'event_notice', 'update_notice'],
              }),
              fetchFullText: false,
            },
          },
        );
      },
      control: (task, action) =>
        agentTasks.control(
          ExecutionAuthority.owner(config.workspaceId),
          task.taskId,
          task.version,
          action,
        ),
    },
    onCheckpointError: () => {
      logger.write('error', 'history_checkpoint_failed');
    },
    onProcessingError: ({sessionId, code, error}) => {
      logger.write('error', 'history_processing_failed', {
        sessionId,
        code,
        error,
        frames:
          error instanceof Error
            ? error.stack?.split('\n').filter((line) => /^\s+at /u.test(line))
            : undefined,
      });
    },
    documentProgress: async (refs) => {
      const other = refs.filter((r) => !r.taskId).map((r) => r.id);
      const jobs = other.length
        ? await agentTaskRepository.list(config.workspaceId, other)
        : [];
      return new Map(
        await Promise.all(
          refs.map(async ({id, taskId}) => {
            const value = (await documentIntakeRepository.read(id))?.value;
            const original = taskId
              ? await agentTaskRepository.read(config.workspaceId, taskId)
              : jobs.find(
                  (j) =>
                    j.request.kind === 'document' &&
                    j.request.snapshotId === id &&
                    !j.state.supersededBy,
                );
            const task = original?.state.supersededBy
              ? await resolveHistoryTask(original, (nextId) =>
                  agentTaskRepository.read(config.workspaceId, nextId),
                )
              : original;
            return [
              id,
              {
                taskId: task?.taskId,
                receipt: value?.receipt,
                decision: value?.decision,
                publishedEntries:
                  value?.decision === 'admitted' &&
                  (value.receipt ?? 'accepted') === 'accepted' &&
                  value.publication &&
                  !value.publication.draft
                    ? value.publication.entries.length
                    : undefined,
                phase: task?.state.phase,
                status: task?.state.status,
                errorCode: task?.state.errorCode,
                calls: task?.state.calls,
                entryLimit:
                  task?.request.kind === 'document'
                    ? task.request.maxEntries
                    : undefined,
              },
            ] as const;
          }),
        ),
      );
    },
    checkpoint: historyCheckpoint,
    publicReceipts: (sourceIds, includeReview) =>
      documentIntakeRepository.publicSourceReceipts(
        sourceIds,
        undefined,
        includeReview,
      ),
    sources: async () => (await sourceSubscriptions.list()).subscriptions,
    reader: new PublicSourceHistoryReader(),
    importArticle: async (source, document, historyImportKey) => {
      const result = await importSourceConnectorDocuments(
        {
          blobStore: storage.blobStore,
          evidenceRepository: new PostgresEvidenceRepository(
            database.pool,
            (client, capture) =>
              recordIngestionCapture(
                client,
                capture,
                {kind: 'subscription', subscriptionId: source.subscriptionId},
                {
                  reviewOnly: true,
                  reception: {
                    channel: 'history',
                    title: connectorTitle(document.sourceUtf8),
                    historyImportKey,
                    strategy: source.receiving ?? DEFAULT_SOURCE_RECEIVING,
                  },
                },
              ),
          ),
          evidenceRead: repositories.evidenceRead,
        },
        {
          workspaceId: config.workspaceId,
          subscriptionId: source.subscriptionId,
          sourceAlias: source.sourceAlias,
          isPrivate: false,
          connectorId: 'builtin.history.v1',
          capturedAt: new Date().toISOString(),
          result: {status: 'changed', cursor: 'history', documents: [document]},
        },
      );
      if (result.status === 'failed')
        throw new Error('history_import_' + (result.detail ?? result.code));
      const saved = result.documents[0];
      if (!saved) throw new Error('history_import_empty_result');
      return {snapshotId: saved.snapshotId, outcome: saved.outcome};
    },
  });
  const commands = (authority: ExecutionAuthority) =>
    new AgentCommands(authority, {
      documents: new DocumentUseCases(authority, commandDependencies),
      entries: new EntryUseCases(authority, commandDependencies),
      relations: new RelationUseCases(authority, commandDependencies),
      tasks: agentTasks,
      publication,
      sourceQuality,
      sourceHistory,
      sourceDescription,
      sourceSplit,
      annotations,
      topics,
      research,
      reportPipeline,
      aiPrice,
      reports,
      capture,
      intake,
      inbox,
      runtimeStatus: {
        ...(config.aiProposalProvider
          ? {model: config.aiProposalProvider.model}
          : {}),
        role: config.role,
        agentEnabled: Boolean(config.agentInterface),
        grants: config.agentInterface
          ? [
              ...(config.agentInterface.read ? ['read'] : []),
              ...(config.agentInterface.annotate ? ['annotate'] : []),
              ...(config.agentInterface.structure ? ['structure'] : []),
              ...(config.agentInterface.capture ? ['capture'] : []),
              ...(config.agentInterface.processDocuments ? ['process'] : []),
              ...(config.agentInterface.automate ? ['automate'] : []),
            ]
          : [],
      },
      ingestion,
      subscriptions: async () =>
        (await sourceSubscriptions.list()).subscriptions
          .filter((s) => !s.isPrivate)
          .map((s) => ({
            subscriptionId: s.subscriptionId,
            label: s.label,
            kind: s.kind ?? 'github_markdown',
            enabled: s.enabled,
            lastRunId: s.lastRunId,
            lastSuccessAt: s.lastSuccessAt,
          })),
    });
  const grants: AgentWriteOperation[] = [];
  if (config.agentInterface?.annotate)
    grants.push('tasks.control', 'agent.tags', 'agent.relations');
  if (config.agentInterface?.processDocuments)
    grants.push('tasks.control', 'models.use');
  if (config.agentInterface?.automate) grants.push('ingestion.manage');
  if (config.agentInterface?.capture) grants.push('sources.capture');
  if (config.agentInterface?.structure)
    grants.push('tasks.control', 'agent.split');
  const agentHttp = {
    owner: commands(ExecutionAuthority.owner(config.workspaceId)),
    ...(config.agentInterface
      ? {
          agent: {
            token: config.agentInterface.token,
            commands: commands(
              ExecutionAuthority.agent(
                config.workspaceId,
                config.agentInterface.identity,
                [
                  ...(config.agentInterface.read
                    ? DELEGATED_READ_OPERATIONS
                    : ['processing.read' as const]),
                  ...grants,
                ],
              ),
            ),
          },
        }
      : {}),
  };
  const assistantHttp =
    config.assistantToken && api
      ? {
          token: config.assistantToken,
          service: new SystemAssistant({
            store: new LocalAssistantSessionStore(
              config.dataRoot + '/assistant/' + config.workspaceId,
            ),
            tools: {
              ...createAssistantCommandTools(
                agentHttp.owner,
                aiPrice,
                ExecutionAuthority.owner(config.workspaceId),
              ),
              ...createAssistantApiTools(api),
            },
            ...(config.aiProposalProvider
              ? {
                  provider: new ResponsesAssistantProvider(
                    config.aiProposalProvider,
                    priceAwareFetch(
                      {
                        assertAllowed: () => aiPrice.assertAssistantAllowed(),
                        executionSettings: () => aiPrice.executionSettings(),
                      },
                      globalThis.fetch,
                      usageJournal,
                      sharedAiQueue,
                    ),
                  ),
                }
              : {}),
            checkModelCall: () => aiPrice.assertAssistantAllowed(),
          }),
        }
      : undefined;
  starters.push(async () => {
    await tagFailures.cleanup();
    return {
      name: 'agent-tasks',
      stopAccepting: () => {
        assistantHttp?.service.stop();
        agentTasks.stop();
        reports.stop();
        reportPipeline.stop();
      },
      drain: async () => {
        await Promise.all([
          agentTasks.drain(),
          sourceHistory.drain(),
          reports.drain(),
          topics.drain(),
          assistantHttp?.service.settle(),
        ]);
      },
      close: () => tagFailures.close(),
    };
  });
  starters.push(() =>
    listenerFactory.start({
      health,
      ...(api === undefined ? {} : {api, agentHttp}),
      ...(api !== undefined && assistantHttp ? {assistantHttp} : {}),
      host: address.host,
      port: address.port,
    }),
  );

  const resources = await startOwnedResources(starters);
  const shutdown = new ShutdownCoordinator({
    readiness: gate,
    resources,
    deadline,
    timeoutMs: config.shutdownTimeoutMs,
    logger,
    exitDecision: dependencies.exitDecision ?? new ProcessExitDecision(),
  });
  let disposeSignalHandlers: (() => void) | undefined;
  try {
    disposeSignalHandlers = shutdown.bind(
      dependencies.signalSource ?? new ProcessSignalSource(),
    );
    gate.markInitialized();
    logger.write('info', 'startup_completed', {
      listener_host: address.host,
      listener_port: address.port,
    });
    return {
      workspaceId: config.workspaceId,
      resources,
      storage,
      repositories,
      shutdown,
      disposeSignalHandlers,
    };
  } catch (startupFailure) {
    gate.beginShutdown();
    const cleanupFailures = [...(await closeResourcesInReverse(resources))];
    if (disposeSignalHandlers !== undefined) {
      try {
        disposeSignalHandlers();
      } catch (cleanupFailure) {
        cleanupFailures.push(toError(cleanupFailure));
      }
    }
    if (cleanupFailures.length > 0) {
      throw new AggregateError(
        [toError(startupFailure), ...cleanupFailures],
        'Runtime startup and cleanup failed.',
        {cause: startupFailure},
      );
    }
    throw toError(startupFailure);
  }
}

function listenerAddress(config: Readonly<RuntimeConfig>): Readonly<{
  host: string;
  port: number;
}> {
  if (config.role === 'api' || config.role === 'all') {
    return {host: config.host, port: config.port};
  }
  return {host: config.healthHost, port: config.healthPort};
}
