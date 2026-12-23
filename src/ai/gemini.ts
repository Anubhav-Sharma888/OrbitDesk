import {AppError,type HttpPort,type HttpResponse} from '../shared/contracts.js';
import {proposalJsonSchema} from './proposals.js';
import {
 PROPOSAL_SYSTEM_PROMPT,
 clampMaxOutputTokens,
 extractGeminiUsage,
 parseToolArgs,
 sanitizeAiStatusError,
 validateAiConfig,
 type AiBillingTier,
 type AiMessage,
 type AiProvider,
 type AiProviderId,
 type AiToolCall,
 type AiToolDefinition,
 type AiTurnResponse
} from './provider.js';

export const GEMINI_MODELS = [
 'gemini-3.8-flash',
 'gemini-4-hydrogen',
 'gemini-3.5-flash-lite',
 'gemini-3.1-flash-lite'
] as const;

export const DEFAULT_GEMINI_MODEL = 'gemini-3.8-flash';

export type GeminiModel = (typeof GEMINI_MODELS)[number];

export interface GeminiConfiguration {
 enabled?: boolean;
 consent?: boolean;
 apiKey?: string;
 model?: string;
 billingTier?: AiBillingTier;
 freePlanConfirmed?: boolean;
 paygConfirmed?: boolean;
}

interface GeminiPart {
 text?: unknown;
 thought?: unknown;
 thoughtSignature?: unknown;
 functionCall?: {
  id?: unknown;
  name?: unknown;
  args?: unknown;
 };
 functionResponse?: {
  id?: string;
  name: string;
  response: Record<string, unknown>;
 };
}

interface GeminiContent {
 role: 'user' | 'model';
 parts: GeminiPart[];
}

interface GeminiResponseBody {
 candidates?: {
  content?: {
   parts?: GeminiPart[];
  };
  finishReason?: unknown;
 }[];
 usageMetadata?: {
  promptTokenCount?: unknown;
  candidatesTokenCount?: unknown;
  totalTokenCount?: unknown;
  thoughtsTokenCount?: unknown;
 };
}

function parseToolResultPayload(content: string): unknown {
 try {
  return JSON.parse(content);
 } catch {
  return content;
 }
}

function toGeminiContents(messages: AiMessage[]): {
 systemText: string;
 contents: GeminiContent[];
} {
 const systemParts: string[] = [];
 const contents: GeminiContent[] = [];
 const callIdToName = new Map<string, string>();
 const callIdToProviderId = new Map<string, string>();

 for (const message of messages) {
  if (message.role === 'system') {
   if (message.content) systemParts.push(message.content);
   continue;
  }
  if (message.role === 'user') {
   contents.push({ role: 'user', parts: [{ text: message.content }] });
   continue;
  }
  if (message.role === 'assistant') {
   const parts: GeminiPart[] = [];
   if (message.content) parts.push({ text: message.content });
   for (const call of message.toolCalls ?? []) {
    if (call.id) {
     callIdToName.set(call.id, call.name);
     if (call.providerCallId) callIdToProviderId.set(call.id, call.providerCallId);
    }
    const functionCall: { id?: string; name: string; args: Record<string, unknown> } = {
     name: call.name,
     args: call.args
    };
    if (call.providerCallId) functionCall.id = call.providerCallId;
    const part: GeminiPart = { functionCall };
    if (call.thoughtSignature) part.thoughtSignature = call.thoughtSignature;
    parts.push(part);
   }
   if (parts.length > 0) contents.push({ role: 'model', parts });
   continue;
  }
  if (message.role === 'tool') {
   const resolvedName = callIdToName.get(message.toolCallId) ?? message.name;
   const providerId = callIdToProviderId.get(message.toolCallId);
   const functionResponse: { id?: string; name: string; response: Record<string, unknown> } = {
    name: resolvedName,
    response: { result: parseToolResultPayload(message.content) }
   };
   if (providerId) functionResponse.id = providerId;
   const part: GeminiPart = { functionResponse };
   const previous = contents[contents.length - 1];
   if (previous && previous.role === 'user' && previous.parts.every(p => p.functionResponse !== undefined)) {
    previous.parts.push(part);
   } else {
    contents.push({ role: 'user', parts: [part] });
   }
  }
 }

 return { systemText: systemParts.join('\n\n'), contents };
}

function parseGeminiParts(parts: unknown): { text: string; toolCalls: AiToolCall[] } {
 if (!Array.isArray(parts)) return { text: '', toolCalls: [] };
 const texts: string[] = [];
 const toolCalls: AiToolCall[] = [];
 let callIndex = 0;

 for (const raw of parts) {
  if (!raw || typeof raw !== 'object') continue;
  const part = raw as GeminiPart;
  if (part.thought === true) continue;
  if (typeof part.text === 'string') {
   texts.push(part.text);
  }
  if (part.functionCall && typeof part.functionCall === 'object') {
   const name = part.functionCall.name;
   if (typeof name === 'string' && name.length > 0) {
    const rawId = part.functionCall.id;
    const providerCallId = typeof rawId === 'string' && rawId.length > 0 ? rawId : undefined;
    const id = providerCallId ?? `gemini-call-${callIndex}`;
    const thoughtSignature =
     typeof part.thoughtSignature === 'string' && part.thoughtSignature.length > 0
      ? part.thoughtSignature
      : undefined;
    callIndex++;
    toolCalls.push({
     id,
     name,
     args: parseToolArgs(part.functionCall.args),
     ...(providerCallId ? { providerCallId } : {}),
     ...(thoughtSignature ? { thoughtSignature } : {})
    });
   }
  }
 }

 return { text: texts.join(''), toolCalls };
}

function mapFinishReason(raw: unknown, hasToolCalls: boolean): AiTurnResponse['finishReason'] {
 if (hasToolCalls) return 'tool_calls';
 if (raw === 'STOP') return 'stop';
 if (raw === 'MAX_TOKENS') return 'length';
 if (typeof raw === 'string' && raw.length > 0) return 'other';
 return undefined;
}

const GEMINI_ALLOWED_SCHEMA_KEYS = new Set([
 'type',
 'format',
 'description',
 'nullable',
 'enum',
 'items',
 'properties',
 'required',
 'minimum',
 'maximum'
]);

const GEMINI_VALID_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'array', 'object']);

export function sanitizeGeminiSchema(raw: unknown): Record<string, unknown> | undefined {
 if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
 const input = raw as Record<string, unknown>;
 const out: Record<string, unknown> = {};

 for (const [key, value] of Object.entries(input)) {
  if (!GEMINI_ALLOWED_SCHEMA_KEYS.has(key)) continue;
  if (key === 'type') {
   if (typeof value === 'string') {
    const lower = value.toLowerCase();
    if (GEMINI_VALID_TYPES.has(lower)) out.type = lower;
   } else if (Array.isArray(value)) {
    const lowerList = value
     .filter((t): t is string => typeof t === 'string')
     .map(t => t.toLowerCase());
    if (lowerList.includes('null')) out.nullable = true;
    const valid = lowerList.filter(t => GEMINI_VALID_TYPES.has(t));
    if (valid.length === 1) {
     out.type = valid[0];
    } else if (valid.length > 1) {
     out.type = valid.includes('string') ? 'string' : valid[0];
    }
   }
   continue;
  }
  if (key === 'properties' && value && typeof value === 'object' && !Array.isArray(value)) {
   const props: Record<string, unknown> = {};
   for (const [propKey, propSchema] of Object.entries(value as Record<string, unknown>)) {
    const cleaned = sanitizeGeminiSchema(propSchema);
    if (cleaned) props[propKey] = cleaned;
   }
   if (Object.keys(props).length > 0) {
    out.properties = props;
   }
   continue;
  }
  if (key === 'items') {
   const cleanedItem = sanitizeGeminiSchema(value);
   if (cleanedItem) out.items = cleanedItem;
   continue;
  }
  if (key === 'enum' && Array.isArray(value)) {
   out.enum = value.filter(v => typeof v === 'string');
   continue;
  }
  out[key] = value;
 }

 if (out.type === 'object') {
  const props = out.properties as Record<string, unknown> | undefined;
  if (!props || Object.keys(props).length === 0) {
   return undefined;
  }
  if (Array.isArray(out.required)) {
   const filtered = out.required.filter(
    (req): req is string => typeof req === 'string' && req in props
   );
   if (filtered.length > 0) out.required = filtered;
   else delete out.required;
  }
 } else if ('required' in out) {
  delete out.required;
 }

 if (out.type === 'array' && !out.items) {
  out.items = { type: 'string' };
 }

 return Object.keys(out).length > 0 ? out : undefined;
}

export function toGeminiFunctionDeclarations(
 tools: AiToolDefinition[]
): { name: string; description: string; parameters?: Record<string, unknown> }[] {
 return tools.map(tool => {
  const parameters = sanitizeGeminiSchema(tool.parameters);
  return {
   name: tool.name,
   description: tool.description,
   ...(parameters ? { parameters } : {})
  };
 });
}

const KNOWN_GEMINI_FIELD_NAMES = new Set([
 'id',
 'additionalProperties',
 'minItems',
 'maxItems',
 'minLength',
 'maxLength',
 'minimum',
 'maximum',
 'default',
 'pattern',
 'oneOf',
 'anyOf',
 'allOf',
 '$schema',
 '$ref',
 '$defs',
 'thoughtSignature',
 'thought_signature',
 'parameters',
 'parametersJsonSchema',
 'responseSchema',
 'responseJsonSchema',
 'functionCall',
 'functionResponse',
 'functionDeclarations',
 'systemInstruction',
 'inlineData',
 'response',
 'type',
 'items',
 'properties',
 'required',
 'nullable',
 'enum',
 'format',
 'contents',
 'tools',
 'generationConfig',
 'role',
 'parts'
]);

export function classifyGeminiHttp400(errorBody: unknown): AppError | undefined {
 if (!errorBody || typeof errorBody !== 'object') return undefined;
 const err = (errorBody as { error?: unknown }).error;
 if (!err || typeof err !== 'object') return undefined;
 const details = (err as { details?: unknown }).details;
 if (Array.isArray(details)) {
  for (const detail of details) {
   if (detail && typeof detail === 'object' && (detail as { reason?: unknown }).reason === 'API_KEY_INVALID') {
    return new AppError(
     'AI_AUTH_FAILED',
     'AI provider rejected the configured API key (HTTP 400: API_KEY_INVALID); update your Gemini API key in Settings or Worker secrets'
    );
   }
  }
 }
 const message = typeof (err as { message?: unknown }).message === 'string'
  ? (err as { message: string }).message
  : '';
 if (/API key not valid|API_KEY_INVALID/i.test(message)) {
  return new AppError(
   'AI_AUTH_FAILED',
   'AI provider rejected the configured API key (HTTP 400: API_KEY_INVALID); update your Gemini API key in Settings or Worker secrets'
  );
 }
 if (/thought_signature|thoughtSignature/i.test(message)) {
  return new AppError(
   'AI_BAD_REQUEST',
   'AI provider rejected the tool turn (HTTP 400: missing thought signature)'
  );
 }
 const unknownMatch = message.match(/Unknown name "([a-zA-Z0-9_$]+)"/);
 if (unknownMatch) {
  const field = unknownMatch[1];
  const label = KNOWN_GEMINI_FIELD_NAMES.has(field) ? ` "${field}"` : '';
  return new AppError(
   'AI_BAD_REQUEST',
   `AI provider rejected an unknown request field (HTTP 400: unknown field${label})`
  );
 }
 if (/should be non-empty/i.test(message)) {
  return new AppError(
   'AI_BAD_REQUEST',
   'AI provider rejected an empty schema field (HTTP 400: empty schema properties)'
  );
 }
 if (/function_?response|function_?call|number of function response/i.test(message)) {
  return new AppError(
   'AI_BAD_REQUEST',
   'AI provider rejected the tool call/response history (HTTP 400: tool turn mismatch)'
  );
 }
 if (/function_?declarations|parameters|schema/i.test(message)) {
  return new AppError(
   'AI_BAD_REQUEST',
   'AI provider rejected a tool parameter schema (HTTP 400: invalid tool schema)'
  );
 }
 if (/alternate|turn order|valid role|contents are not specified|must end with|must start with/i.test(message)) {
  return new AppError(
   'AI_BAD_REQUEST',
   'AI provider rejected the conversation turn order (HTTP 400: invalid contents/roles)'
  );
 }
 if (/thinking/i.test(message)) {
  return new AppError(
   'AI_BAD_REQUEST',
   'AI provider rejected the model thinking configuration (HTTP 400: thinking config)'
  );
 }
 if (/developer instruction|not enabled|not supported/i.test(message)) {
  return new AppError(
   'AI_BAD_REQUEST',
   'AI provider rejected an unsupported feature for this model (HTTP 400: unsupported feature)'
  );
 }
 if (/Invalid JSON payload/i.test(message)) {
  return new AppError(
   'AI_BAD_REQUEST',
   'AI provider rejected the JSON payload format (HTTP 400: invalid JSON payload)'
  );
 }
 return undefined;
}

export class GeminiClient implements AiProvider {
 readonly id: AiProviderId = 'gemini';

 constructor(private http: HttpPort, private configuration: GeminiConfiguration = {}) {}

 get model(): string {
  return this.configuration.model === undefined ? DEFAULT_GEMINI_MODEL : this.configuration.model;
 }

 get tier(): AiBillingTier {
  return this.configuration.billingTier === 'byok_payg' ? 'byok_payg' : 'free';
 }

 private send(model: string, apiKey: string, payload: Record<string, unknown>, allowRetry400 = false): HttpResponse {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  let response: HttpResponse;
  try {
   response = this.http.fetch({
    url,
    method: 'POST',
    headers: {
     'x-goog-api-key': apiKey,
     'Content-Type': 'application/json'
    },
    followRedirects: false,
    body: JSON.stringify(payload)
   });
  } catch {
   throw new AppError('AI_UNAVAILABLE', 'AI is unavailable; structured sync remains usable');
  }
  if (allowRetry400 && response.status === 400) {
   return response;
  }
  if (response.status !== 200) {
   if (response.status === 400) {
    const classified = classifyGeminiHttp400(response.json);
    if (classified) throw classified;
   }
   throw sanitizeAiStatusError(response.status, response.headers, model);
  }
  return response;
 }

 complete(input: string): unknown {
  const { apiKey, model } = validateAiConfig(this.configuration, DEFAULT_GEMINI_MODEL);
  if (input.length > 30000) throw new AppError('INVALID_INPUT', 'The AI source is too large');
  const basePayload = {
   systemInstruction: { parts: [{ text: PROPOSAL_SYSTEM_PROMPT }] },
   contents: [{ role: 'user', parts: [{ text: input }] }]
  };
  let response = this.send(
   model,
   apiKey,
   {
    ...basePayload,
    generationConfig: {
     responseMimeType: 'application/json',
     responseJsonSchema: proposalJsonSchema,
     maxOutputTokens: 1500
    }
   },
   true
  );
  if (response.status === 400) {
   response = this.send(model, apiKey, {
    ...basePayload,
    generationConfig: {
     responseMimeType: 'application/json',
     responseSchema: sanitizeGeminiSchema(proposalJsonSchema) ?? proposalJsonSchema,
     maxOutputTokens: 1500
    }
   });
  }
  const data = response.json as GeminiResponseBody | null;
  const candidate = data?.candidates?.[0];
  const { text, toolCalls } = parseGeminiParts(candidate?.content?.parts);
  if (!text || text.length > 24000 || toolCalls.length > 0) {
   throw new AppError('INVALID_AI_PROPOSAL', 'AI returned an invalid proposal');
  }
  try {
   return JSON.parse(text);
  } catch {
   throw new AppError('INVALID_AI_PROPOSAL', 'AI returned an invalid proposal');
  }
 }

 runTurn(
  messages: AiMessage[],
  tools: AiToolDefinition[],
  options?: { maxOutputTokens?: number; temperature?: number }
 ): AiTurnResponse {
  const { apiKey, model } = validateAiConfig(this.configuration, DEFAULT_GEMINI_MODEL);
  const { systemText, contents } = toGeminiContents(messages);
  const generationConfig: Record<string, unknown> = {
   maxOutputTokens: clampMaxOutputTokens(options?.maxOutputTokens, 2048)
  };
  if (typeof options?.temperature === 'number' && Number.isFinite(options.temperature)) {
   generationConfig.temperature = Math.max(0, Math.min(options.temperature, 2));
  }
  const payload: Record<string, unknown> = {
   contents,
   generationConfig
  };
  if (systemText) {
   payload.systemInstruction = { parts: [{ text: systemText }] };
  }
  if (tools.length > 0) {
   payload.tools = [
    {
     functionDeclarations: toGeminiFunctionDeclarations(tools)
    }
   ];
  }
  const response = this.send(model, apiKey, payload);
  const data = response.json as GeminiResponseBody | null;
  const candidate = data?.candidates?.[0];
  const { text, toolCalls } = parseGeminiParts(candidate?.content?.parts);
  const finishReason = mapFinishReason(candidate?.finishReason, toolCalls.length > 0);
  const usage = extractGeminiUsage(data);
  return {
   text,
   toolCalls,
   ...(finishReason ? { finishReason } : {}),
   model,
   provider: 'gemini',
   ...(usage ? { usage } : {})
  };
 }
}
