import { ROUTINES_KIND } from './routines.js';
import {
  MEMORY_FACTS_KIND,
  MEMORY_META_KIND,
  MEMORY_PROFILES_KIND,
} from '../shared/memory.js';
import {
  AI_USAGE_BUDGET_KIND,
  AI_USAGE_DAILY_KIND,
  AI_USAGE_META_KIND,
  AI_USAGE_MONTHLY_KIND,
  AI_USAGE_WEEKLY_KIND,
} from './ai-usage.js';

export const PENDING_ACTIONS_KIND = 'pending_actions';

// Every RecordKind read by projectState() (AppService.getUiState + mergeEdgeConnectionsIntoState).
export const ALL_STATE_KINDS: readonly string[] = [
  'settings',
  'connections',
  'edge_connections',
  'sync_accounts',
  'calendars',
  'tasks',
  'conversations',
  'messages',
  'drafts',
  'routes',
  'activity',
  'sources',
  'category_rules',
  ROUTINES_KIND,
  MEMORY_PROFILES_KIND,
  MEMORY_FACTS_KIND,
  MEMORY_META_KIND,
  AI_USAGE_DAILY_KIND,
  AI_USAGE_MONTHLY_KIND,
  AI_USAGE_WEEKLY_KIND,
  AI_USAGE_BUDGET_KIND,
  AI_USAGE_META_KIND,
];

export const AGENT_STREAM_KINDS: readonly string[] = [
  'settings',
  'edge_connections',
  'calendars',
  'conversations',
  'messages',
  'tasks',
  'task-controls',
  'drafts',
  'routes',
  'sources',
  'category_rules',
  ROUTINES_KIND,
  MEMORY_PROFILES_KIND,
  MEMORY_FACTS_KIND,
  MEMORY_META_KIND,
  PENDING_ACTIONS_KIND,
  AI_USAGE_DAILY_KIND,
  AI_USAGE_MONTHLY_KIND,
  AI_USAGE_WEEKLY_KIND,
  AI_USAGE_BUDGET_KIND,
  AI_USAGE_META_KIND,
  'activity',
];

export const CRON_SYNC_KINDS: readonly string[] = [
  'edge_connections',
  'sync_meta',
  'tasks',
  'task-controls',
  'sources',
  'calendars',
  'category_rules',
  'activity',
];

export const SESSION_ONLY_RPC_COMMANDS = new Set([
  'draft.send',
  'agent.action.confirm',
  'ai.key.save',
  'ai.key.remove',
  'ai.usage.budget.save',
  'ai.usage.week.reset',
  'ai.usage.alerts.dismiss',
  'routine.save',
  'routine.delete',
  'routine.runNow',
  'memory.toggle',
  'memory.profile.save',
  'memory.profile.clear',
  'memory.fact.add',
  'memory.fact.delete',
  'memory.clear_all',
  'memory.voice.learn',
  'draft.refine',
]);

// Read-only RPCs that return a scoped `value` without `state`, preserving P3
// selective single-query D1 loading while never emitting partial/wiped UiState.
export const LIGHTWEIGHT_NO_STATE_RPC_COMMANDS = new Set(['routine.list', 'ai.usage.get']);

export function kindsForRpcCommand(cmdType: string): readonly string[] | null {
  switch (cmdType) {
    case 'draft.send':
      return ['drafts', 'edge_connections', 'connections', 'activity', 'settings', MEMORY_PROFILES_KIND, MEMORY_FACTS_KIND, MEMORY_META_KIND];
    case 'draft.refine':
      return [
        'drafts',
        'settings',
        MEMORY_PROFILES_KIND,
        MEMORY_FACTS_KIND,
        'edge_connections',
        'connections',
        'activity',
        'ai_usage_daily',
        'ai_usage_monthly',
        'ai_usage_weekly',
        'ai_usage_budget',
        'ai_usage_meta',
      ];
    case 'memory.voice.learn':
      return [
        'settings',
        MEMORY_PROFILES_KIND,
        MEMORY_FACTS_KIND,
        MEMORY_META_KIND,
        'edge_connections',
        'connections',
        'activity',
        'ai_usage_daily',
        'ai_usage_monthly',
        'ai_usage_weekly',
        'ai_usage_budget',
        'ai_usage_meta',
      ];
    case 'memory.toggle':
    case 'memory.profile.save':
    case 'memory.profile.clear':
    case 'memory.fact.add':
    case 'memory.fact.delete':
    case 'memory.clear_all':
      return ['settings', MEMORY_PROFILES_KIND, MEMORY_FACTS_KIND, 'edge_connections', 'connections', 'activity'];
    case 'ai.key.save':
    case 'ai.key.remove':
      return ['settings', 'activity'];
    case 'ai.usage.get':
    case 'ai.usage.budget.save':
    case 'ai.usage.week.reset':
    case 'ai.usage.alerts.dismiss':
      return [
        'settings',
        'activity',
        'ai_usage_daily',
        'ai_usage_monthly',
        'ai_usage_weekly',
        'ai_usage_budget',
        'ai_usage_meta',
      ];
    case 'routine.list':
    case 'routine.save':
    case 'routine.delete':
      return ['settings', 'edge_connections', 'connections', ROUTINES_KIND, 'activity'];
    case 'conversation.create':
      return ['conversations', 'settings'];
    case 'message.append':
      return ['conversations', 'messages', 'settings', 'requests'];
    default:
      return null;
  }
}
