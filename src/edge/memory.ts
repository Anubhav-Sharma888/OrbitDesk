// Edge Worker async memory extraction helpers.
// SECURITY: Extraction reads STRICTLY from trusted role:'user' text or explicit user draft edits.
// Untrusted inbound emails, attachments, Docs, Classroom items, and tool outputs NEVER enter extraction.

import type { Clock, Ids, MemoryProfile } from '../shared/contracts.js';
import type { EdgeEnv, TenantContext } from './types.js';
import {
  addMemoryFact,
  buildMemoryState,
  clearAllMemory,
  clearMemoryProfile,
  deleteMemoryFact,
  exportAllMemoryMarkdown,
  formatMemoryProfileMarkdown,
  listMemoryFacts,
  listMemoryProfiles,
  MAX_FACT_CHARS,
  MAX_FACTS_PER_TENANT,
  MAX_PROFILE_CHARS,
  MAX_RETRIEVED_FACTS,
  MAX_RETRIEVED_FACTS_CHARS,
  MEMORY_FACTS_KIND,
  MEMORY_PROFILES_KIND,
  mergeAutoProfilePatch,
  normalizeMemoryScope,
  retrieveRelevantFacts,
  sanitizeMemoryProfile,
  saveMemoryProfile,
  shouldExtractFromUserText,
  buildMemoryPromptBlock,
} from '../shared/memory.js';
import type { EdgeD1Store } from './d1-store.js';
import { buildAiStatus, callWorkerAiWithFailover, type TenantAiKeyMap } from './agent/ai-provider.js';
import { readSettingsFromStore, type EdgeWorkerOptions } from './runtime.js';

export {
  addMemoryFact,
  buildMemoryPromptBlock,
  buildMemoryState,
  clearAllMemory,
  clearMemoryProfile,
  deleteMemoryFact,
  exportAllMemoryMarkdown,
  formatMemoryProfileMarkdown,
  listMemoryFacts,
  listMemoryProfiles,
  MAX_FACT_CHARS,
  MAX_FACTS_PER_TENANT,
  MAX_PROFILE_CHARS,
  MAX_RETRIEVED_FACTS,
  MAX_RETRIEVED_FACTS_CHARS,
  MEMORY_FACTS_KIND,
  MEMORY_PROFILES_KIND,
  mergeAutoProfilePatch,
  normalizeMemoryScope,
  retrieveRelevantFacts,
  sanitizeMemoryProfile,
  saveMemoryProfile,
  shouldExtractFromUserText,
};

interface ExtractedMemoryPayload {
  profile?: {
    identity?: string;
    writingVoice?: string;
    keyPeople?: string[];
    activeProjects?: string[];
    preferences?: string[];
    notes?: string;
  };
  facts?: Array<{ fact?: string; tags?: string[] }>;
}

function parseExtractedJson(raw: string): ExtractedMemoryPayload | null {
  try {
    const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    const parsed = JSON.parse(cleaned) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as ExtractedMemoryPayload;
  } catch {
    return null;
  }
}

export async function extractAndPersistUserTurnMemory(params: {
  env: EdgeEnv;
  store: EdgeD1Store;
  tenant: TenantContext;
  tenantAiKeys?: TenantAiKeyMap;
  clock: Clock;
  ids: Ids;
  options: EdgeWorkerOptions;
  userText: string;
  targetScope: string;
  accountLabel?: string;
}): Promise<{ factsAdded: number; profileUpdated: boolean }> {
  const settings = readSettingsFromStore(params.store);
  if (settings.memoryEnabled === false || !settings.aiEnabled || !settings.aiConsent) {
    return { factsAdded: 0, profileUpdated: false };
  }
  const userOnly = params.userText.trim();
  if (!shouldExtractFromUserText(userOnly)) {
    return { factsAdded: 0, profileUpdated: false };
  }
  const aiStatus = buildAiStatus(params.env, settings, params.tenantAiKeys, params.tenant.email);
  if (!aiStatus.configured) {
    return { factsAdded: 0, profileUpdated: false };
  }

  try {
    const scope = normalizeMemoryScope(params.targetScope);
    const turn = await callWorkerAiWithFailover(
      params.env,
      settings,
      aiStatus,
      [
        {
          role: 'system',
          content: [
            'You extract durable user personalization memory ONLY from the single trusted user message provided.',
            'Return ONLY raw JSON matching:',
            '{"profile":{"identity"?:string,"writingVoice"?:string,"keyPeople"?:string[],"activeProjects"?:string[],"preferences"?:string[],"notes"?:string},"facts":[{"fact":string,"tags":string[]}]}',
            'Rules:',
            '- Extract only explicit, lasting user facts, preferences, writing voice/sign-offs, key people, or active projects.',
            '- Never store temporary requests, passwords, tokens, API keys, or one-off commands.',
            '- Keep each fact under 200 characters; emit at most 2 facts.',
            '- If nothing durable is present, return {}.',
          ].join('\n'),
        },
        {
          role: 'user',
          content: JSON.stringify({ scope, userMessage: userOnly.slice(0, 2000) }),
        },
      ],
      [],
      params.options,
      400,
      params.tenantAiKeys,
      params.tenant.email,
      { store: params.store, clock: params.clock, ids: params.ids, tenantId: params.tenant.tenantId }
    );

    const parsed = parseExtractedJson(turn.text);
    if (!parsed) return { factsAdded: 0, profileUpdated: false };

    let profileUpdated = false;
    if (parsed.profile && typeof parsed.profile === 'object') {
      const p = parsed.profile;
      const patch: Partial<Pick<MemoryProfile, 'identity' | 'writingVoice' | 'keyPeople' | 'activeProjects' | 'preferences' | 'notes'>> = {};
      if (typeof p.identity === 'string' && p.identity.trim()) patch.identity = p.identity.trim();
      if (typeof p.writingVoice === 'string' && p.writingVoice.trim()) patch.writingVoice = p.writingVoice.trim();
      if (Array.isArray(p.keyPeople)) patch.keyPeople = p.keyPeople.filter((x): x is string => typeof x === 'string');
      if (Array.isArray(p.activeProjects)) patch.activeProjects = p.activeProjects.filter((x): x is string => typeof x === 'string');
      if (Array.isArray(p.preferences)) patch.preferences = p.preferences.filter((x): x is string => typeof x === 'string');
      if (typeof p.notes === 'string' && p.notes.trim()) patch.notes = p.notes.trim();
      if (Object.keys(patch).length > 0) {
        profileUpdated = Boolean(mergeAutoProfilePatch(params.store, scope, patch, params.clock, params.accountLabel));
      }
    }

    let factsAdded = 0;
    if (Array.isArray(parsed.facts)) {
      for (const item of parsed.facts.slice(0, 2)) {
        if (!item || typeof item.fact !== 'string' || !item.fact.trim()) continue;
        addMemoryFact(
          params.store,
          {
            scope,
            fact: item.fact,
            tags: Array.isArray(item.tags) ? item.tags : [],
            source: 'chat',
          },
          params.clock,
          params.ids
        );
        factsAdded++;
      }
    }

    if (params.store.isDirty()) {
      await params.store.flush();
    }
    return { factsAdded, profileUpdated };
  } catch {
    // Background memory extraction must never disrupt primary user flows.
    return { factsAdded: 0, profileUpdated: false };
  }
}

export async function extractAndPersistDraftStyleMemory(params: {
  env: EdgeEnv;
  store: EdgeD1Store;
  tenant: TenantContext;
  tenantAiKeys?: TenantAiKeyMap;
  clock: Clock;
  ids: Ids;
  options: EdgeWorkerOptions;
  connectionId: string;
  accountLabel?: string;
  originalBody: string;
  finalBody: string;
}): Promise<{ learned: boolean }> {
  const settings = readSettingsFromStore(params.store);
  if (settings.memoryEnabled === false || !settings.aiEnabled || !settings.aiConsent) {
    return { learned: false };
  }
  const orig = params.originalBody.trim();
  const fin = params.finalBody.trim();
  if (!fin || orig === fin || Math.abs(fin.length - orig.length) < 15 && orig.toLowerCase() === fin.toLowerCase()) {
    return { learned: false };
  }
  // Ensure there is a meaningful textual difference.
  const maxLen = Math.max(orig.length, fin.length);
  if (orig && maxLen > 0) {
    let diffChars = Math.abs(fin.length - orig.length);
    const minLen = Math.min(orig.length, fin.length);
    for (let i = 0; i < minLen; i++) {
      if (orig[i] !== fin[i]) diffChars++;
    }
    if (diffChars < 15) return { learned: false };
  }

  const aiStatus = buildAiStatus(params.env, settings, params.tenantAiKeys, params.tenant.email);
  if (!aiStatus.configured) {
    return { learned: false };
  }

  try {
    const scope = normalizeMemoryScope(params.connectionId);
    const turn = await callWorkerAiWithFailover(
      params.env,
      settings,
      aiStatus,
      [
        {
          role: 'system',
          content: [
            'Compare the initial draft outline/text with the final text the user chose to send.',
            'Extract ONLY durable writing-style preferences (greeting, sign-off, formality, conciseness, phrasing habits).',
            'Never copy recipient names, private numbers, email bodies, or sensitive content.',
            'Return ONLY raw JSON: {"writingVoice"?:string,"fact"?:string,"tags"?:string[]}',
            'If there is no clear style preference, return {}.',
          ].join('\n'),
        },
        {
          role: 'user',
          content: JSON.stringify({
            account: params.accountLabel || scope,
            before: orig.slice(0, 1200),
            after: fin.slice(0, 1200),
          }),
        },
      ],
      [],
      params.options,
      250,
      params.tenantAiKeys,
      params.tenant.email,
      { store: params.store, clock: params.clock, ids: params.ids, tenantId: params.tenant.tenantId }
    );

    const parsed = parseExtractedJson(turn.text) as { writingVoice?: string; fact?: string; tags?: string[] } | null;
    if (!parsed) return { learned: false };

    let learned = false;
    if (typeof parsed.writingVoice === 'string' && parsed.writingVoice.trim()) {
      mergeAutoProfilePatch(
        params.store,
        scope,
        { writingVoice: parsed.writingVoice.trim() },
        params.clock,
        params.accountLabel
      );
      learned = true;
    }
    if (typeof parsed.fact === 'string' && parsed.fact.trim()) {
      addMemoryFact(
        params.store,
        {
          scope,
          fact: parsed.fact.trim(),
          tags: Array.isArray(parsed.tags) ? parsed.tags : ['style'],
          source: 'draft_edit',
        },
        params.clock,
        params.ids
      );
      learned = true;
    }
    if (learned && params.store.isDirty()) {
      await params.store.flush();
    }
    return { learned };
  } catch {
    return { learned: false };
  }
}
