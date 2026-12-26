import {request, ingestion, price, research} from './api.js';
import {ApiError, research as confirmResearch} from '../../runtime/api.js';
import {saveAppearance, localAppearance} from '../../runtime/environment.js';
import {savePreference, preference} from '../../runtime/preferences.js';
import {defaults} from './supported-settings.js';
import {settingSources} from './extra-settings.js';
import {settingsEndpoints, prepareSettingsRequest} from './contract-map.js';
export const context = {};
async function readNetwork(read) {
  const net = await read('research_status');
  context.research = net;
  return {
    ...net.settings,
    notices: {
      ...net.settings.notices,
      sources: net.settings.notices.sources.join('\n'),
      urgentTerms: net.settings.notices.urgentTerms.join('\n'),
    },
  };
}
export async function loadSettings(section) {
  if (section === 'network') return readNetwork(research);
  const s = structuredClone(defaults);
  const groups = {
    appearance: async () => {
      const ui = await request('preferences/interface');
      context.ui = ui.preferences;
      Object.assign(s.appearance, localAppearance, {
        theme: ui.preferences.theme,
      });
      s.appearance.readingSize = Math.max(
        18,
        Math.min(26, s.appearance.readingSize),
      );
    },
    ai: async () => {
      const [ai, ing] = await Promise.all([
        price('ai_price_status'),
        ingestion('ingestion_status', {view: 'policy'}),
      ]);
      context.ai = ai.policy;
      context.price = ai;
      Object.assign(s.ai, {
        operationsAllowed: ai.policy.operationsAllowed !== false,
        backgroundPaused: ai.policy.backgroundPaused === true,
        assistantPriceRestricted: ai.policy.assistantPriceRestricted !== false,
        maxConcurrentRequests: ai.policy.maxConcurrentRequests ?? 1,
        automaticRetryLimit: ai.policy.automaticRetryLimit ?? 0,
        priceEnabled: ai.policy.enabled,
        answerLimitCny: ai.policy.answerLimitCny ?? 0,
        reportLimitCny: ai.policy.reportLimitCny ?? 0,
        answerSpentCny: ai.spending?.answer?.spentCny ?? 0,
        reportSpentCny: ai.spending?.report?.spentCny ?? 0,
        connection: ing.modelConfigured ? '模型已配置' : '模型未配置',
        embedding: structuredClone(
          ai.policy.embedding ?? defaults.ai.embedding,
        ),
        embeddingConfigured: ai.embedding?.configured ?? false,
        embeddingSpentCny: ai.embedding?.budget?.spentCny ?? 0,
      });
    },
    automation: async () => {
      const [ing, split, sources] = await Promise.all([
        ingestion('ingestion_status', {view: 'policy'}),
        request('entries/split-rules/profile'),
        request('source-subscriptions'),
      ]);
      context.model = ing.policy.settings.model || '';
      context.ingestion = ing.policy;
      context.split = split.profile;
      const articles = sources.subscriptions.filter(
        (x) => x.receiving?.contentMode !== 'news',
      );
      context.subscriptionIds = articles.map((x) => x.subscriptionId);
      settingSources.splice(
        0,
        settingSources.length,
        ...articles.map((x) => ({
          id: x.subscriptionId,
          name: x.label,
        })),
      );
      const p = ing.policy.settings;
      // Preserve earlier selections if a source switches back to articles.
      context.savedNewsIds = sources.subscriptions
        .filter((x) => x.receiving?.contentMode === 'news')
        .map((x) => x.subscriptionId)
        .filter((id) => p.subscriptionIds.includes(id));
      Object.assign(s.automation, p, {
        subscriptionIds: p.subscriptionIds.filter(
          (id) => !context.savedNewsIds.includes(id),
        ),
        review: Boolean(p.intake),
        split: Object.fromEntries(
          Object.entries(split.profile).filter(([k]) => k !== 'revision'),
        ),
      });
      if (p.intake)
        s.automation.intake = {
          ...p.intake,
          preferredTopics: p.intake.preferredTopics.join('\n'),
          excludedTopics: p.intake.excludedTopics.join('\n'),
        };
    },
    vocabulary: async () => {
      const [words, review] = await Promise.all([
        ingestion('annotation_vocabulary'),
        request('preferences/recommendations'),
      ]);
      context.vocabulary = words.vocabulary;
      context.association = review.associationPolicy;
      context.exploration = review.explorationPolicy;
      Object.assign(s.vocabulary, words.vocabulary, {
        weights: {
          content: review.associationPolicy.contentWeight,
          type: review.associationPolicy.typeWeight,
          domain: review.associationPolicy.domainWeight,
          threshold: review.associationPolicy.threshold / 100,
        },
        exploration: Object.fromEntries(
          Object.entries(review.explorationPolicy).filter(
            ([k]) => k !== 'revision',
          ),
        ),
      });
    },
    data: async () => {
      const [workspace, system] = await Promise.all([
        request('workspace'),
        ingestion('system_status'),
      ]);
      s.data = {
        connected: true,
        workspaceId: workspace.workspaceId,
        agentEnabled: system.agentEnabled,
      };
    },
  };
  await groups[section]();
  return s[section];
}
export async function saveSettings(section, value, previous) {
  let completed = 0;
  try {
    for (const endpoint of settingsEndpoints.filter(
      (x) => x.section === section,
    )) {
      if (
        !endpoint.fields.some(
          (k) => JSON.stringify(value[k]) !== JSON.stringify(previous[k]),
        )
      )
        continue;
      const plan = prepareSettingsRequest(endpoint.id, value, context);
      const response = await request(plan.path, plan.body, plan.method),
        result = response.result || response;
      if (endpoint.id === 'interface') context.ui = result.preferences;
      if (
        [
          'operations',
          'execution',
          'price',
          'queue',
          'assistant',
          'spending',
          'embedding',
        ].includes(endpoint.id)
      )
        context.ai = result.policy;
      if (endpoint.id === 'ingestion') context.ingestion = result;
      if (endpoint.id === 'split') context.split = result.profile;
      if (endpoint.id === 'vocabulary') context.vocabulary = result.vocabulary;
      if (endpoint.id === 'association') context.association = result.policy;
      if (endpoint.id === 'exploration') context.exploration = result.policy;
      if (endpoint.id === 'research') {
        // The write returns report pipeline status. Only research_status has
        // the version and settings used for the next edit.
        let actual;
        try {
          // Finish confirming a write even if the user has left the page.
          actual = await readNetwork(confirmResearch);
        } catch {
          throw new ApiError('未能读回联网设置，请重新读取。', {
            kind: 'unknown',
          });
        }
        const readback = prepareSettingsRequest('research', actual, context)
          .body.input;
        if (
          readback.expectedVersion !== result.settingsVersion ||
          readback.expectedVersion !== plan.body.input.expectedVersion + 1 ||
          JSON.stringify(readback.settings) !==
            JSON.stringify(plan.body.input.settings)
        )
          throw new ApiError('联网设置已变化，请重新读取。', {
            kind: 'conflict',
          });
        return actual;
      }
      for (const key of endpoint.fields)
        previous[key] = structuredClone(value[key]);
      completed++;
    }
    if (section === 'appearance') {
      const layout = preference('reading', {});
      Object.assign(layout, {
        font: value.readingSize,
        measure: value.readingMeasure / 2,
      });
      savePreference('reading', layout);
      saveAppearance(value);
    }
    return value;
  } catch (error) {
    error.completedGroups = completed;
    throw error;
  }
}
