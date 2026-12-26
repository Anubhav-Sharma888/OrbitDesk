import { ANTHROPIC_DEFAULT_MODEL, ANTHROPIC_VERSION } from '../ai/anthropic.js';
import {
 DEFAULT_GEMINI_MODEL,
 classifyGeminiHttp400,
 toGeminiFunctionDeclarations
} from '../ai/gemini.js';
import {
 AI_MODEL_PATTERN,
 PROVIDER_CATALOG,
 clampMaxOutputTokens,
 isPlainObject,
 parseApiKeyPool,
 parseToolArgs,
 runWithKeyPoolFailover,
 sanitizeAiStatusError,
 validateCustomBaseUrl,
 type AiMessage,
 type AiProviderId,
 type AiToolCall,
 type AiToolDefinition,
 type AiTurnResponse
} from '../ai/provider.js';
import { AppError } from '../shared/contracts.js';
import type { ExtendedAiUsage } from './ai-usage.js';
import {
 callUniversalAiAsync,
 callUniversalAiSingleKeyAsync,
 edgeOutboundUrlAllowed
} from './google-async.js';

export interface StreamUniversalAiOptions {
 provider: AiProviderId;
 apiKey: string;
 apiKeys?: string[];
 model?: string;
 baseUrl?: string;
 messages: AiMessage[];
 tools?: AiToolDefinition[];
 maxOutputTokens?: number;
 temperature?: number;
 fetchImpl?: typeof fetch;
 keyCooldowns?: Map<string, number>;
 now?: () => number;
 onTextDelta?: (chunk: string) => void;
 streamEnabled?: boolean;
 signal?: AbortSignal;
}

export type StreamAiTurnResponse = Omit<AiTurnResponse, 'usage'> & {
 usage?: ExtendedAiUsage;
};

interface SseEvent {
 event?: string;
 data: string;
}

interface GeminiPart {
 text?: unknown;
 thought?: unknown;
 thoughtSignature?: unknown;
 inlineData?: { mimeType: string; data: string };
 functionCall?: { id?: unknown; name?: unknown; args?: unknown };
 functionResponse?: { id?: string; name: string; response: Record<string, unknown> };
}

function isNonNegativeFinite(value: unknown): value is number {
 return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function clampTokenInt(value: unknown): number {
 return isNonNegativeFinite(value) ? Math.floor(value) : 0;
}

function headersToRecord(headers: Headers): Record<string, string> {
 const out: Record<string, string> = {};
 headers.forEach((value, key) => {
  out[key] = value;
 });
 return out;
}

function assertAllowedHost(url: string, requiredHost?: string): void {
 if (!edgeOutboundUrlAllowed(url)) {
  throw new AppError('BLOCKED_URL', 'Outbound requests are restricted to the documented provider endpoints');
 }
 if (requiredHost) {
  const host = url.match(/^https:\/\/([^/:?#]+)(?:[/?#]|$)/i)?.[1].toLowerCase().replace(/\.$/, '');
  if (host !== requiredHost) {
   throw new AppError('BLOCKED_URL', 'Outbound request host does not match the expected provider');
  }
 }
}

async function readJsonSafe(response: Response): Promise<unknown> {
 const text = await response.text();
 if (!text) return null;
 try {
  return JSON.parse(text);
 } catch {
  return null;
 }
}

function isJsonContentType(response: Response): boolean {
 const ct = (response.headers.get('content-type') ?? '').toLowerCase();
 return ct.includes('application/json') && !ct.includes('text/event-stream');
}

function extractGeminiExtendedUsage(raw: unknown): ExtendedAiUsage | undefined {
 if (!isPlainObject(raw) || !isPlainObject(raw.usageMetadata)) return undefined;
 const meta = raw.usageMetadata;
 const hasPrompt = isNonNegativeFinite(meta.promptTokenCount);
 const hasCompletion = isNonNegativeFinite(meta.candidatesTokenCount);
 const hasTotal = isNonNegativeFinite(meta.totalTokenCount);
 const hasThoughts = isNonNegativeFinite(meta.thoughtsTokenCount);
 const hasCached = isNonNegativeFinite(meta.cachedContentTokenCount);
 if (!hasPrompt && !hasCompletion && !hasTotal && !hasThoughts && !hasCached) return undefined;
 const promptTokens = clampTokenInt(meta.promptTokenCount);
 const completionTokens = clampTokenInt(meta.candidatesTokenCount);
 const thoughtsTokens = hasThoughts ? Math.floor(meta.thoughtsTokenCount as number) : undefined;
 const cachedContentTokenCount = hasCached ? Math.floor(meta.cachedContentTokenCount as number) : undefined;
 const reportedTotal = clampTokenInt(meta.totalTokenCount);
 const totalTokens = reportedTotal > 0 ? reportedTotal : promptTokens + completionTokens + (thoughtsTokens ?? 0);
 return {
  promptTokens,
  completionTokens,
  totalTokens,
  ...(thoughtsTokens !== undefined ? { thoughtsTokens } : {}),
  ...(cachedContentTokenCount !== undefined
   ? { cachedContentTokenCount, cachedInputTokens: cachedContentTokenCount }
   : {})
 };
}

function extractOpenAiExtendedUsage(rawUsage: unknown): ExtendedAiUsage | undefined {
 if (!isPlainObject(rawUsage)) return undefined;
 const hasPrompt = isNonNegativeFinite(rawUsage.prompt_tokens);
 const hasCompletion = isNonNegativeFinite(rawUsage.completion_tokens);
 const hasTotal = isNonNegativeFinite(rawUsage.total_tokens);
 if (!hasPrompt && !hasCompletion && !hasTotal) return undefined;
 const promptTokens = clampTokenInt(rawUsage.prompt_tokens);
 const completionTokens = clampTokenInt(rawUsage.completion_tokens);
 const reportedTotal = clampTokenInt(rawUsage.total_tokens);
 const totalTokens = reportedTotal > 0 ? reportedTotal : promptTokens + completionTokens;
 const promptDetails = isPlainObject(rawUsage.prompt_tokens_details) ? rawUsage.prompt_tokens_details : undefined;
 const completionDetails = isPlainObject(rawUsage.completion_tokens_details)
  ? rawUsage.completion_tokens_details
  : undefined;
 const cachedInputTokens = isNonNegativeFinite(promptDetails?.cached_tokens)
  ? Math.floor(promptDetails.cached_tokens)
  : undefined;
 const thoughtsTokens = isNonNegativeFinite(completionDetails?.reasoning_tokens)
  ? Math.floor(completionDetails.reasoning_tokens)
  : undefined;
 return {
  promptTokens,
  completionTokens,
  totalTokens,
  ...(thoughtsTokens !== undefined ? { thoughtsTokens } : {}),
  ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {})
 };
}

function extractAnthropicExtendedUsage(rawUsage: unknown): ExtendedAiUsage | undefined {
 if (!isPlainObject(rawUsage)) return undefined;
 const hasInput = isNonNegativeFinite(rawUsage.input_tokens);
 const hasOutput = isNonNegativeFinite(rawUsage.output_tokens);
 const hasCacheCreation = isNonNegativeFinite(rawUsage.cache_creation_input_tokens);
 const hasCacheRead = isNonNegativeFinite(rawUsage.cache_read_input_tokens);
 if (!hasInput && !hasOutput && !hasCacheCreation && !hasCacheRead) return undefined;
 const inputTokens = clampTokenInt(rawUsage.input_tokens);
 const cacheCreationTokens = clampTokenInt(rawUsage.cache_creation_input_tokens);
 const cacheReadTokens = clampTokenInt(rawUsage.cache_read_input_tokens);
 const promptTokens = inputTokens + cacheCreationTokens + cacheReadTokens;
 const completionTokens = clampTokenInt(rawUsage.output_tokens);
 return {
  promptTokens,
  completionTokens,
  totalTokens: promptTokens + completionTokens,
  ...(hasCacheRead ? { cachedInputTokens: cacheReadTokens } : {})
 };
}

function parseSseText(text: string, onEvent: (event: SseEvent) => void): void {
 let eventName: string | undefined;
 let dataLines: string[] = [];

 const flush = (): void => {
  if (dataLines.length === 0) {
   eventName = undefined;
   return;
  }
  const event: SseEvent = {
   ...(eventName ? { event: eventName } : {}),
   data: dataLines.join('\n')
  };
  eventName = undefined;
  dataLines = [];
  onEvent(event);
 };

 const processLine = (line: string): void => {
  if (line === '') {
   flush();
   return;
  }
  if (line.startsWith(':')) return;
  const colonIdx = line.indexOf(':');
  const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
  let value = colonIdx === -1 ? '' : line.slice(colonIdx + 1);
  if (value.startsWith(' ')) value = value.slice(1);
  if (field === 'event') {
   eventName = value;
  } else if (field === 'data') {
   dataLines.push(value);
  }
 };

 const lines = text.split(/\r\n|\n|\r/);
 for (const line of lines) {
  processLine(line);
 }
 flush();
}

async function consumeSseStream(
 response: Response,
 onEvent: (event: SseEvent) => void
): Promise<void> {
 if (!response.body) {
  const rawText = await response.text();
  if (rawText) parseSseText(rawText, onEvent);
  return;
 }

 const reader = response.body.getReader();
 const decoder = new TextDecoder('utf-8');
 let buffer = '';
 let eventName: string | undefined;
 let dataLines: string[] = [];

 const flushEvent = (): void => {
  if (dataLines.length === 0) {
   eventName = undefined;
   return;
  }
  const event: SseEvent = {
   ...(eventName ? { event: eventName } : {}),
   data: dataLines.join('\n')
  };
  eventName = undefined;
  dataLines = [];
  onEvent(event);
 };

 const processLine = (line: string): void => {
  if (line === '') {
   flushEvent();
   return;
  }
  if (line.startsWith(':')) return;
  const colonIdx = line.indexOf(':');
  const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
  let value = colonIdx === -1 ? '' : line.slice(colonIdx + 1);
  if (value.startsWith(' ')) value = value.slice(1);
  if (field === 'event') {
   eventName = value;
  } else if (field === 'data') {
   dataLines.push(value);
  }
 };

 const drainLines = (final: boolean): void => {
  let start = 0;
  for (let i = 0; i < buffer.length; i++) {
   const ch = buffer.charCodeAt(i);
   if (ch === 10) {
    // '\n'
    processLine(buffer.slice(start, i));
    start = i + 1;
   } else if (ch === 13) {
    // '\r'
    if (i + 1 < buffer.length) {
     processLine(buffer.slice(start, i));
     if (buffer.charCodeAt(i + 1) === 10) {
      i++;
     }
     start = i + 1;
    } else if (final) {
     processLine(buffer.slice(start, i));
     start = i + 1;
    } else {
     // Hold trailing '\r' until next chunk arrives to detect '\r\n' cleanly.
     break;
    }
   }
  }
  buffer = buffer.slice(start);
  if (final) {
   if (buffer.length > 0) {
    processLine(buffer);
    buffer = '';
   }
   flushEvent();
  }
 };

 try {
  while (true) {
   let readResult: ReadableStreamReadResult<Uint8Array>;
   try {
    readResult = await reader.read();
   } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError('AI_UNAVAILABLE', 'AI is unavailable; structured sync remains usable');
   }
   const { value, done } = readResult;
   if (done) {
    buffer += decoder.decode();
    drainLines(true);
    break;
   }
   if (value && value.byteLength > 0) {
    buffer += decoder.decode(value, { stream: true });
    drainLines(false);
   }
  }
 } finally {
  try {
   reader.releaseLock();
  } catch {
   // Ignore lock release errors on already-closed streams.
  }
 }
}

function buildGeminiPayload(options: {
 messages: AiMessage[];
 tools?: AiToolDefinition[];
 maxOutputTokens?: number;
 temperature?: number;
}): Record<string, unknown> {
 const systemParts: string[] = [];
 const contents: { role: 'user' | 'model'; parts: GeminiPart[] }[] = [];
 const callIdToName = new Map<string, string>();
 const callIdToProviderId = new Map<string, string>();

 for (const message of options.messages) {
  if (message.role === 'system') {
   if (message.content) systemParts.push(message.content);
   continue;
  }
  if (message.role === 'user') {
   const parts: GeminiPart[] = [];
   if (message.content) parts.push({ text: message.content });
   for (const att of message.attachments ?? []) {
    parts.push({ inlineData: { mimeType: att.mimeType, data: att.base64Data } });
   }
   if (parts.length === 0) parts.push({ text: '' });
   contents.push({ role: 'user', parts });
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
    const fc: { id?: string; name: string; args: Record<string, unknown> } = {
     name: call.name,
     args: call.args
    };
    if (call.providerCallId) fc.id = call.providerCallId;
    const part: GeminiPart = { functionCall: fc };
    if (call.thoughtSignature) part.thoughtSignature = call.thoughtSignature;
    parts.push(part);
   }
   if (parts.length > 0) contents.push({ role: 'model', parts });
   continue;
  }
  if (message.role === 'tool') {
   const resolvedName = callIdToName.get(message.toolCallId) ?? message.name;
   const providerId = callIdToProviderId.get(message.toolCallId);
   let parsed: unknown;
   try {
    parsed = JSON.parse(message.content);
   } catch {
    parsed = message.content;
   }
   const fr: { id?: string; name: string; response: Record<string, unknown> } = {
    name: resolvedName,
    response: { result: parsed }
   };
   if (providerId) fr.id = providerId;
   const part: GeminiPart = { functionResponse: fr };
   const prev = contents[contents.length - 1];
   if (prev && prev.role === 'user' && prev.parts.every(p => p.functionResponse !== undefined)) {
    prev.parts.push(part);
   } else {
    contents.push({ role: 'user', parts: [part] });
   }
  }
 }

 const generationConfig: Record<string, unknown> = {
  maxOutputTokens: clampMaxOutputTokens(options.maxOutputTokens, 2048)
 };
 if (typeof options.temperature === 'number' && Number.isFinite(options.temperature)) {
  generationConfig.temperature = Math.max(0, Math.min(options.temperature, 2));
 }
 const payload: Record<string, unknown> = { contents, generationConfig };
 if (systemParts.length > 0) {
  payload.systemInstruction = { parts: [{ text: systemParts.join('\n\n') }] };
 }
 if (options.tools && options.tools.length > 0) {
  payload.tools = [
   {
    functionDeclarations: toGeminiFunctionDeclarations(options.tools)
   }
  ];
 }
 return payload;
}

function classifyInlineStreamError(rawError: unknown, model: string): AppError {
 if (isPlainObject(rawError)) {
  const code = typeof rawError.code === 'number' ? rawError.code : undefined;
  const type = typeof rawError.type === 'string' ? rawError.type.toLowerCase() : '';
  const status = typeof rawError.status === 'string' ? rawError.status.toUpperCase() : '';
  if (code === 429 || type === 'rate_limit_error' || status === 'RESOURCE_EXHAUSTED') {
   return sanitizeAiStatusError(429, undefined, model);
  }
  if (code === 503 || code === 529 || type === 'overloaded_error' || status === 'UNAVAILABLE') {
   return sanitizeAiStatusError(503, undefined, model);
  }
  if (code === 401 || code === 403 || type === 'authentication_error' || type === 'permission_error') {
   return sanitizeAiStatusError(code ?? 401, undefined, model);
  }
  if (code === 404 || type === 'not_found_error') {
   return sanitizeAiStatusError(404, undefined, model);
  }
  if (code === 400 || type === 'invalid_request_error') {
   const classified = classifyGeminiHttp400({ error: rawError });
   if (classified) return classified;
   return sanitizeAiStatusError(400, undefined, model);
  }
 }
 return new AppError('AI_UNAVAILABLE', 'AI is unavailable; structured sync remains usable');
}

async function streamGeminiSingleKeyAsync(options: {
 apiKey: string;
 model?: string;
 messages: AiMessage[];
 tools?: AiToolDefinition[];
 maxOutputTokens?: number;
 temperature?: number;
 fetchImpl?: typeof fetch;
 signal?: AbortSignal;
 onTextDelta?: (chunk: string) => void;
}): Promise<StreamAiTurnResponse> {
 const model = options.model === undefined ? DEFAULT_GEMINI_MODEL : options.model;
 if (!options.apiKey || !options.apiKey.trim() || /[\r\n]/.test(options.apiKey) || !model || !AI_MODEL_PATTERN.test(model)) {
  throw new AppError('AI_UNCONFIGURED', 'Supply a private API key and a supported Gemini model');
 }

 const payload = buildGeminiPayload(options);
 const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;
 assertAllowedHost(url, 'generativelanguage.googleapis.com');

 const fetchImpl = options.fetchImpl ?? globalThis.fetch;
 let response: Response;
 try {
  response = await fetchImpl(url, {
   method: 'POST',
   headers: {
    'x-goog-api-key': options.apiKey,
    'Content-Type': 'application/json',
    Accept: 'text/event-stream'
   },
   body: JSON.stringify(payload),
   redirect: 'manual',
   ...(options.signal ? { signal: options.signal } : {})
  });
 } catch (err) {
  if (err instanceof AppError && (err.code === 'AGENT_BUDGET_REACHED' || err.code === 'BLOCKED_URL')) {
   throw err;
  }
  throw new AppError('AI_UNAVAILABLE', 'AI is unavailable; structured sync remains usable');
 }

 if (response.status !== 200) {
  if (response.status === 400) {
   const errBody = await readJsonSafe(response);
   const classified = classifyGeminiHttp400(errBody);
   if (classified) throw classified;
  }
  throw sanitizeAiStatusError(response.status, headersToRecord(response.headers), model);
 }

 const texts: string[] = [];
 const toolCalls: AiToolCall[] = [];
 let callIndex = 0;
 let lastFinishReason: string | undefined;
 let usage: ExtendedAiUsage | undefined;

 const processChunk = (data: unknown): void => {
  if (!isPlainObject(data)) return;
  if (isPlainObject(data.error)) {
   throw classifyInlineStreamError(data.error, model);
  }
  const candidates = Array.isArray(data.candidates) ? data.candidates : [];
  const candidate = isPlainObject(candidates[0]) ? candidates[0] : undefined;
  const content = isPlainObject(candidate?.content) ? candidate.content : undefined;
  const parts = Array.isArray(content?.parts) ? content.parts : [];

  for (const rawPart of parts) {
   if (!isPlainObject(rawPart)) continue;
   const part = rawPart as GeminiPart;
   // Skip internal reasoning/thought blocks from user-visible text.
   if (part.thought === true) continue;
   if (typeof part.text === 'string' && part.text.length > 0) {
    texts.push(part.text);
    options.onTextDelta?.(part.text);
   }
   if (isPlainObject(part.functionCall) && typeof part.functionCall.name === 'string' && part.functionCall.name) {
    const rawId = part.functionCall.id;
    const providerCallId = typeof rawId === 'string' && rawId ? rawId : undefined;
    const id = providerCallId ?? `gemini-call-${callIndex}`;
    const thoughtSignature =
     typeof part.thoughtSignature === 'string' && part.thoughtSignature.length > 0
      ? part.thoughtSignature
      : undefined;
    callIndex++;
    toolCalls.push({
     id,
     name: part.functionCall.name,
     args: parseToolArgs(part.functionCall.args),
     ...(providerCallId ? { providerCallId } : {}),
     ...(thoughtSignature ? { thoughtSignature } : {})
    });
   }
  }

  if (typeof candidate?.finishReason === 'string' && candidate.finishReason) {
   lastFinishReason = candidate.finishReason;
  }

  const chunkUsage = extractGeminiExtendedUsage(data);
  if (chunkUsage) {
   const prevCached = usage?.cachedContentTokenCount;
   usage = {
    ...chunkUsage,
    ...(chunkUsage.cachedContentTokenCount === undefined && prevCached !== undefined
     ? { cachedContentTokenCount: prevCached, cachedInputTokens: prevCached }
     : {})
   };
  }
 };

 if (isJsonContentType(response)) {
  const jsonBody = await readJsonSafe(response);
  if (Array.isArray(jsonBody)) {
   for (const frame of jsonBody) processChunk(frame);
  } else {
   processChunk(jsonBody);
  }
 } else {
  await consumeSseStream(response, event => {
   const trimmed = event.data.trim();
   if (!trimmed || trimmed === '[DONE]') return;
   let parsed: unknown;
   try {
    parsed = JSON.parse(trimmed);
   } catch {
    return;
   }
   processChunk(parsed);
  });
 }

 const finishReason: AiTurnResponse['finishReason'] =
  toolCalls.length > 0
   ? 'tool_calls'
   : lastFinishReason === 'STOP'
     ? 'stop'
     : lastFinishReason === 'MAX_TOKENS'
       ? 'length'
       : lastFinishReason
         ? 'other'
         : undefined;

 return {
  text: texts.join(''),
  toolCalls,
  ...(finishReason ? { finishReason } : {}),
  model,
  provider: 'gemini',
  ...(usage ? { usage } : {})
 };
}

function buildAnthropicPayload(options: {
 model: string;
 messages: AiMessage[];
 tools?: AiToolDefinition[];
 maxOutputTokens?: number;
 temperature?: number;
}): Record<string, unknown> {
 const systemParts: string[] = [];
 const apiMessages: Record<string, unknown>[] = [];
 for (const message of options.messages) {
  if (message.role === 'system') {
   if (message.content) systemParts.push(message.content);
   continue;
  }
  if (message.role === 'user') {
   const blocks: Record<string, unknown>[] = [];
   if (message.content) blocks.push({ type: 'text', text: message.content });
   for (const att of message.attachments ?? []) {
    if (att.mimeType === 'application/pdf') {
     blocks.push({
      type: 'document',
      source: { type: 'base64', media_type: 'application/pdf', data: att.base64Data }
     });
    } else if (att.mimeType.startsWith('image/')) {
     blocks.push({
      type: 'image',
      source: { type: 'base64', media_type: att.mimeType, data: att.base64Data }
     });
    } else {
     blocks.push({ type: 'text', text: `[Attachment omitted: ${att.filename} (${att.mimeType})]` });
    }
   }
   if (blocks.length === 0) blocks.push({ type: 'text', text: '' });
   const prev = apiMessages[apiMessages.length - 1];
   if (prev && prev.role === 'user' && Array.isArray(prev.content)) {
    prev.content.push(...blocks);
   } else {
    apiMessages.push({ role: 'user', content: blocks });
   }
   continue;
  }
  if (message.role === 'assistant') {
   const blocks: Record<string, unknown>[] = [];
   if (message.content) blocks.push({ type: 'text', text: message.content });
   for (const call of message.toolCalls ?? []) {
    blocks.push({ type: 'tool_use', id: call.id, name: call.name, input: call.args });
   }
   if (blocks.length > 0) apiMessages.push({ role: 'assistant', content: blocks });
   continue;
  }
  if (message.role === 'tool') {
   const block = { type: 'tool_result', tool_use_id: message.toolCallId, content: message.content };
   const prev = apiMessages[apiMessages.length - 1];
   if (prev && prev.role === 'user' && Array.isArray(prev.content)) {
    prev.content.push(block);
   } else {
    apiMessages.push({ role: 'user', content: [block] });
   }
  }
 }

 const payload: Record<string, unknown> = {
  model: options.model || ANTHROPIC_DEFAULT_MODEL,
  max_tokens: clampMaxOutputTokens(options.maxOutputTokens, 2048),
  messages: apiMessages,
  stream: true
 };
 if (systemParts.length > 0) payload.system = systemParts.join('\n\n');
 if (typeof options.temperature === 'number' && Number.isFinite(options.temperature)) {
  payload.temperature = Math.max(0, Math.min(options.temperature, 1));
 }
 if (options.tools && options.tools.length > 0) {
  payload.tools = options.tools.map(t => ({
   name: t.name,
   description: t.description,
   input_schema: t.parameters
  }));
 }
 return payload;
}

async function streamAnthropicSingleKeyAsync(options: {
 apiKey: string;
 model: string;
 messages: AiMessage[];
 tools?: AiToolDefinition[];
 maxOutputTokens?: number;
 temperature?: number;
 fetchImpl?: typeof fetch;
 signal?: AbortSignal;
 onTextDelta?: (chunk: string) => void;
}): Promise<StreamAiTurnResponse> {
 const url = 'https://api.anthropic.com/v1/messages';
 assertAllowedHost(url, 'api.anthropic.com');
 const payload = buildAnthropicPayload(options);
 const fetchImpl = options.fetchImpl ?? globalThis.fetch;

 let response: Response;
 try {
  response = await fetchImpl(url, {
   method: 'POST',
   headers: {
    'x-api-key': options.apiKey,
    'anthropic-version': ANTHROPIC_VERSION,
    'Content-Type': 'application/json',
    Accept: 'text/event-stream'
   },
   body: JSON.stringify(payload),
   redirect: 'manual',
   ...(options.signal ? { signal: options.signal } : {})
  });
 } catch (err) {
  if (err instanceof AppError && (err.code === 'AGENT_BUDGET_REACHED' || err.code === 'BLOCKED_URL')) {
   throw err;
  }
  throw new AppError('AI_UNAVAILABLE', 'AI is unavailable; structured sync remains usable');
 }

 if (response.status !== 200) {
  throw sanitizeAiStatusError(response.status, headersToRecord(response.headers), options.model);
 }

 if (isJsonContentType(response)) {
  const data = (await readJsonSafe(response)) as {
   content?: { type?: unknown; text?: unknown; id?: unknown; name?: unknown; input?: unknown }[];
   stop_reason?: unknown;
   usage?: unknown;
  } | null;
  const blocks = Array.isArray(data?.content) ? data.content : [];
  const texts: string[] = [];
  const toolCalls: AiToolCall[] = [];
  let idx = 0;
  for (const block of blocks) {
   if (!block || typeof block !== 'object') continue;
   if (block.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
    texts.push(block.text);
    options.onTextDelta?.(block.text);
   } else if (block.type === 'tool_use' && typeof block.name === 'string' && block.name) {
    const id = typeof block.id === 'string' && block.id ? block.id : `anthropic-call-${idx}`;
    idx++;
    toolCalls.push({ id, name: block.name, args: parseToolArgs(block.input) });
   }
  }
  const finishReason: AiTurnResponse['finishReason'] =
   toolCalls.length > 0 || data?.stop_reason === 'tool_use'
    ? 'tool_calls'
    : data?.stop_reason === 'end_turn'
      ? 'stop'
      : data?.stop_reason === 'max_tokens'
        ? 'length'
        : typeof data?.stop_reason === 'string' && data.stop_reason
          ? 'other'
          : undefined;
  const usage = extractAnthropicExtendedUsage(data?.usage);
  return {
   text: texts.join(''),
   toolCalls,
   ...(finishReason ? { finishReason } : {}),
   model: options.model,
   provider: 'anthropic',
   ...(usage ? { usage } : {})
  };
 }

 const texts: string[] = [];
 const toolBlocks = new Map<
  number,
  { id: string; name: string; initialInput?: Record<string, unknown>; jsonParts: string[] }
 >();
 let nextBlockIndex = 0;
 let stopReason: string | undefined;

 let hasUsage = false;
 let inputTokens = 0;
 let cacheCreationTokens = 0;
 let cacheReadTokens = 0;
 let hasCacheRead = false;
 let outputTokens = 0;

 const absorbAnthropicUsage = (u: unknown): void => {
  if (!isPlainObject(u)) return;
  if (isNonNegativeFinite(u.input_tokens)) {
   inputTokens = Math.floor(u.input_tokens);
   hasUsage = true;
  }
  if (isNonNegativeFinite(u.cache_creation_input_tokens)) {
   cacheCreationTokens = Math.floor(u.cache_creation_input_tokens);
   hasUsage = true;
  }
  if (isNonNegativeFinite(u.cache_read_input_tokens)) {
   cacheReadTokens = Math.floor(u.cache_read_input_tokens);
   hasCacheRead = true;
   hasUsage = true;
  }
  if (isNonNegativeFinite(u.output_tokens)) {
   outputTokens = Math.floor(u.output_tokens);
   hasUsage = true;
  }
 };

 await consumeSseStream(response, event => {
  const trimmed = event.data.trim();
  if (!trimmed || trimmed === '[DONE]') return;
  let parsed: unknown;
  try {
   parsed = JSON.parse(trimmed);
  } catch {
   return;
  }
  if (!isPlainObject(parsed)) return;

  const eventType = typeof parsed.type === 'string' ? parsed.type : event.event ?? '';
  if (eventType === 'error') {
   throw classifyInlineStreamError(parsed.error ?? parsed, options.model);
  }
  if (eventType === 'message_start') {
   const msg = isPlainObject(parsed.message) ? parsed.message : undefined;
   absorbAnthropicUsage(msg?.usage);
   return;
  }
  if (eventType === 'content_block_start') {
   const index =
    typeof parsed.index === 'number' && Number.isInteger(parsed.index) && parsed.index >= 0
     ? parsed.index
     : nextBlockIndex++;
   const block = isPlainObject(parsed.content_block) ? parsed.content_block : undefined;
   if (!block) return;
   if (block.type === 'text') {
    if (typeof block.text === 'string' && block.text.length > 0) {
     texts.push(block.text);
     options.onTextDelta?.(block.text);
    }
   } else if (block.type === 'tool_use') {
    const name = typeof block.name === 'string' ? block.name : '';
    const id = typeof block.id === 'string' ? block.id : '';
    const initialInput =
     isPlainObject(block.input) && Object.keys(block.input).length > 0 ? block.input : undefined;
    toolBlocks.set(index, {
     id,
     name,
     ...(initialInput ? { initialInput } : {}),
     jsonParts: []
    });
   }
   return;
  }
  if (eventType === 'content_block_delta') {
   const index =
    typeof parsed.index === 'number' && Number.isInteger(parsed.index) && parsed.index >= 0
     ? parsed.index
     : -1;
   const delta = isPlainObject(parsed.delta) ? parsed.delta : undefined;
   if (!delta) return;
   if (delta.type === 'text_delta' && typeof delta.text === 'string' && delta.text.length > 0) {
    texts.push(delta.text);
    options.onTextDelta?.(delta.text);
   } else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
    const target = toolBlocks.get(index);
    if (target) {
     target.jsonParts.push(delta.partial_json);
    }
   }
   return;
  }
  if (eventType === 'message_delta') {
   const delta = isPlainObject(parsed.delta) ? parsed.delta : undefined;
   if (typeof delta?.stop_reason === 'string' && delta.stop_reason) {
    stopReason = delta.stop_reason;
   }
   absorbAnthropicUsage(parsed.usage);
  }
 });

 const toolCalls: AiToolCall[] = [];
 let callIdx = 0;
 const sortedBlocks = Array.from(toolBlocks.entries()).sort((a, b) => a[0] - b[0]);
 for (const [, tb] of sortedBlocks) {
  if (!tb.name) continue;
  const id = tb.id || `anthropic-call-${callIdx}`;
  callIdx++;
  const rawJson = tb.jsonParts.join('');
  const args = rawJson.trim().length > 0 ? parseToolArgs(rawJson) : tb.initialInput ?? {};
  toolCalls.push({ id, name: tb.name, args });
 }

 const finishReason: AiTurnResponse['finishReason'] =
  toolCalls.length > 0 || stopReason === 'tool_use'
   ? 'tool_calls'
   : stopReason === 'end_turn'
     ? 'stop'
     : stopReason === 'max_tokens'
       ? 'length'
       : stopReason
         ? 'other'
         : undefined;

 const usage: ExtendedAiUsage | undefined = hasUsage
  ? {
     promptTokens: inputTokens + cacheCreationTokens + cacheReadTokens,
     completionTokens: outputTokens,
     totalTokens: inputTokens + cacheCreationTokens + cacheReadTokens + outputTokens,
     ...(hasCacheRead ? { cachedInputTokens: cacheReadTokens } : {})
    }
  : undefined;

 return {
  text: texts.join(''),
  toolCalls,
  ...(finishReason ? { finishReason } : {}),
  model: options.model,
  provider: 'anthropic',
  ...(usage ? { usage } : {})
 };
}

function buildOpenAiCompatPayload(options: {
 model: string;
 messages: AiMessage[];
 tools?: AiToolDefinition[];
 maxOutputTokens?: number;
 temperature?: number;
 includeStreamOptions: boolean;
}): Record<string, unknown> {
 const payload: Record<string, unknown> = {
  model: options.model,
  messages: options.messages.map(message => {
   if (message.role === 'tool') {
    return {
     role: 'tool',
     tool_call_id: message.toolCallId,
     name: message.name,
     content: message.content
    };
   }
   if (message.role === 'assistant') {
    const entry: Record<string, unknown> = {
     role: 'assistant',
     content: message.content || (message.toolCalls?.length ? null : '')
    };
    if (message.toolCalls && message.toolCalls.length > 0) {
     entry.tool_calls = message.toolCalls.map(call => ({
      id: call.id,
      type: 'function',
      function: { name: call.name, arguments: JSON.stringify(call.args) }
     }));
    }
    return entry;
   }
   if (message.role === 'user' && message.attachments && message.attachments.length > 0) {
    const parts: Record<string, unknown>[] = [];
    if (message.content) parts.push({ type: 'text', text: message.content });
    for (const att of message.attachments) {
     if (att.mimeType.startsWith('image/')) {
      parts.push({
       type: 'image_url',
       image_url: { url: `data:${att.mimeType};base64,${att.base64Data}` }
      });
     } else {
      parts.push({
       type: 'text',
       text: `[PDF/binary attachment not supported inline by this OpenAI-compatible provider: ${att.filename} (${att.mimeType})]`
      });
     }
    }
    return { role: 'user', content: parts };
   }
   return { role: message.role, content: message.content };
  }),
  max_tokens: clampMaxOutputTokens(options.maxOutputTokens, 2048),
  stream: true
 };
 if (options.includeStreamOptions) {
  payload.stream_options = { include_usage: true };
 }
 if (typeof options.temperature === 'number' && Number.isFinite(options.temperature)) {
  payload.temperature = Math.max(0, Math.min(options.temperature, 2));
 }
 if (options.tools && options.tools.length > 0) {
  payload.tools = options.tools.map(t => ({
   type: 'function',
   function: { name: t.name, description: t.description, parameters: t.parameters }
  }));
  payload.tool_choice = 'auto';
 }
 return payload;
}

async function streamOpenAiCompatSingleKeyAsync(options: {
 provider: AiProviderId;
 apiKey: string;
 model: string;
 baseUrl?: string;
 messages: AiMessage[];
 tools?: AiToolDefinition[];
 maxOutputTokens?: number;
 temperature?: number;
 fetchImpl?: typeof fetch;
 signal?: AbortSignal;
 onTextDelta?: (chunk: string) => void;
}): Promise<StreamAiTurnResponse> {
 const meta = PROVIDER_CATALOG[options.provider];
 const endpointBase =
  options.provider === 'custom'
   ? validateCustomBaseUrl(options.baseUrl ?? '')
   : meta.baseUrl;
 const endpointUrl = `${endpointBase}/chat/completions`;
 if (options.provider !== 'custom') {
  assertAllowedHost(endpointUrl, meta.host);
 }

 const fetchImpl = options.fetchImpl ?? globalThis.fetch;
 const sendRequest = async (bodyPayload: Record<string, unknown>): Promise<Response> => {
  try {
   return await fetchImpl(endpointUrl, {
    method: 'POST',
    headers: {
     Authorization: `Bearer ${options.apiKey}`,
     'Content-Type': 'application/json',
     Accept: 'text/event-stream'
    },
    body: JSON.stringify(bodyPayload),
    redirect: 'manual',
    ...(options.signal ? { signal: options.signal } : {})
   });
  } catch (err) {
   if (err instanceof AppError && (err.code === 'AGENT_BUDGET_REACHED' || err.code === 'BLOCKED_URL')) {
    throw err;
   }
   throw new AppError('AI_UNAVAILABLE', 'AI is unavailable; structured sync remains usable');
  }
 };

 const payload = buildOpenAiCompatPayload({
  model: options.model,
  messages: options.messages,
  tools: options.tools,
  maxOutputTokens: options.maxOutputTokens,
  temperature: options.temperature,
  includeStreamOptions: true
 });

 let response = await sendRequest(payload);

 if (response.status === 400) {
  const errBody = await readJsonSafe(response);
  const errText = JSON.stringify(errBody ?? '').toLowerCase();

  // If the model/provider explicitly rejects streaming itself, seamlessly fall back to non-streaming.
  if (
   errText.includes('stream') &&
   !errText.includes('stream_options') &&
   (errText.includes('not support') || errText.includes('unsupported') || errText.includes('must be false'))
  ) {
   const fallback = await callUniversalAiSingleKeyAsync({
    provider: options.provider,
    apiKey: options.apiKey,
    model: options.model,
    baseUrl: options.baseUrl,
    messages: options.messages,
    tools: options.tools,
    maxOutputTokens: options.maxOutputTokens,
    temperature: options.temperature,
    fetchImpl: options.fetchImpl
   });
   if (fallback.text) {
    options.onTextDelta?.(fallback.text);
   }
   return fallback;
  }

  const retryPayload: Record<string, unknown> = { ...payload };
  let modified = false;
  if ('stream_options' in retryPayload) {
   delete retryPayload.stream_options;
   modified = true;
  }
  if (errText.includes('max_tokens') || errText.includes('max_completion_tokens')) {
   delete retryPayload.max_tokens;
   retryPayload.max_completion_tokens = clampMaxOutputTokens(options.maxOutputTokens, 2048);
   modified = true;
  }
  if (errText.includes('temperature') && 'temperature' in retryPayload) {
   delete retryPayload.temperature;
   modified = true;
  }
  if (!modified) {
   throw sanitizeAiStatusError(400, headersToRecord(response.headers), options.model);
  }
  response = await sendRequest(retryPayload);
 }

 if (response.status !== 200) {
  if (response.status === 400) {
   const errBody = await readJsonSafe(response);
   const classified = classifyGeminiHttp400(errBody);
   if (classified) throw classified;
  }
  throw sanitizeAiStatusError(response.status, headersToRecord(response.headers), options.model);
 }

 if (isJsonContentType(response)) {
  const data = (await readJsonSafe(response)) as {
   choices?: {
    message?: {
     content?: unknown;
     tool_calls?: { id?: unknown; function?: { name?: unknown; arguments?: unknown } }[];
    };
    finish_reason?: unknown;
   }[];
   usage?: unknown;
  } | null;
  const choice = data?.choices?.[0];
  const msg = choice?.message;
  const text = typeof msg?.content === 'string' ? msg.content : '';
  if (text) {
   options.onTextDelta?.(text);
  }
  const rawCalls = Array.isArray(msg?.tool_calls) ? msg.tool_calls : [];
  const toolCalls: AiToolCall[] = [];
  let idx = 0;
  for (const tc of rawCalls) {
   const name = tc?.function?.name;
   if (typeof name !== 'string' || !name) continue;
   const id = typeof tc.id === 'string' && tc.id ? tc.id : `oai-call-${idx}`;
   idx++;
   toolCalls.push({ id, name, args: parseToolArgs(tc.function?.arguments) });
  }
  const finishReason: AiTurnResponse['finishReason'] =
   toolCalls.length > 0 || choice?.finish_reason === 'tool_calls'
    ? 'tool_calls'
    : choice?.finish_reason === 'stop'
      ? 'stop'
      : choice?.finish_reason === 'length'
        ? 'length'
        : typeof choice?.finish_reason === 'string' && choice.finish_reason
          ? 'other'
          : undefined;
  const usage = extractOpenAiExtendedUsage(data?.usage);
  return {
   text,
   toolCalls,
   ...(finishReason ? { finishReason } : {}),
   model: options.model,
   provider: options.provider,
   ...(usage ? { usage } : {})
  };
 }

 const texts: string[] = [];
 const toolCallSlots = new Map<number, { id: string; name: string; argsParts: string[] }>();
 let nextFallbackToolIndex = 0;
 let lastFinishReason: string | undefined;
 let usage: ExtendedAiUsage | undefined;

 await consumeSseStream(response, event => {
  const trimmed = event.data.trim();
  if (!trimmed || trimmed === '[DONE]') return;
  let parsed: unknown;
  try {
   parsed = JSON.parse(trimmed);
  } catch {
   return;
  }
  if (!isPlainObject(parsed)) return;

  if (isPlainObject(parsed.error)) {
   throw classifyInlineStreamError(parsed.error, options.model);
  }

  const rawUsage = parsed.usage ?? (isPlainObject(parsed.x_groq) ? parsed.x_groq.usage : undefined);
  const parsedUsage = extractOpenAiExtendedUsage(rawUsage);
  if (parsedUsage) {
   usage = parsedUsage;
  }

  const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
  const choice = isPlainObject(choices[0]) ? choices[0] : undefined;
  if (!choice) return;

  if (typeof choice.finish_reason === 'string' && choice.finish_reason) {
   lastFinishReason = choice.finish_reason;
  }

  const delta = isPlainObject(choice.delta) ? choice.delta : undefined;
  if (!delta) return;

  if (typeof delta.content === 'string' && delta.content.length > 0) {
   texts.push(delta.content);
   options.onTextDelta?.(delta.content);
  }

  if (Array.isArray(delta.tool_calls)) {
   for (const rawTc of delta.tool_calls) {
    if (!isPlainObject(rawTc)) continue;
    const tcIndex =
     typeof rawTc.index === 'number' && Number.isInteger(rawTc.index) && rawTc.index >= 0
      ? rawTc.index
      : nextFallbackToolIndex++;
    let slot = toolCallSlots.get(tcIndex);
    if (!slot) {
     slot = { id: '', name: '', argsParts: [] };
     toolCallSlots.set(tcIndex, slot);
    }
    if (typeof rawTc.id === 'string' && rawTc.id) {
     slot.id = rawTc.id;
    }
    const fn = isPlainObject(rawTc.function) ? rawTc.function : undefined;
    if (fn) {
     if (typeof fn.name === 'string' && fn.name) {
      if (!slot.name) {
       slot.name = fn.name;
      } else if (fn.name !== slot.name) {
       slot.name += fn.name;
      }
     }
     if (typeof fn.arguments === 'string' && fn.arguments.length > 0) {
      slot.argsParts.push(fn.arguments);
     }
    }
   }
  }
 });

 const toolCalls: AiToolCall[] = [];
 let callIdx = 0;
 const sortedSlots = Array.from(toolCallSlots.entries()).sort((a, b) => a[0] - b[0]);
 for (const [, slot] of sortedSlots) {
  if (!slot.name) continue;
  const id = slot.id || `oai-call-${callIdx}`;
  callIdx++;
  toolCalls.push({
   id,
   name: slot.name,
   args: parseToolArgs(slot.argsParts.join(''))
  });
 }

 const finishReason: AiTurnResponse['finishReason'] =
  toolCalls.length > 0 || lastFinishReason === 'tool_calls'
   ? 'tool_calls'
   : lastFinishReason === 'stop'
     ? 'stop'
     : lastFinishReason === 'length'
       ? 'length'
       : lastFinishReason
         ? 'other'
         : undefined;

 return {
  text: texts.join(''),
  toolCalls,
  ...(finishReason ? { finishReason } : {}),
  model: options.model,
  provider: options.provider,
  ...(usage ? { usage } : {})
 };
}

async function streamUniversalAiSingleKeyAsync(
 options: Omit<StreamUniversalAiOptions, 'apiKeys' | 'keyCooldowns' | 'now' | 'streamEnabled'>
): Promise<StreamAiTurnResponse> {
 if (!options.apiKey || !options.apiKey.trim() || /[\r\n]/.test(options.apiKey)) {
  throw new AppError('AI_UNCONFIGURED', 'Supply a private API key and a supported model');
 }
 const meta = PROVIDER_CATALOG[options.provider];
 if (!meta) {
  throw new AppError('AI_UNCONFIGURED', 'Select a supported AI provider');
 }

 if (meta.protocol === 'gemini') {
  return streamGeminiSingleKeyAsync({
   apiKey: options.apiKey,
   model: options.model,
   messages: options.messages,
   tools: options.tools,
   maxOutputTokens: options.maxOutputTokens,
   temperature: options.temperature,
   fetchImpl: options.fetchImpl,
   signal: options.signal,
   onTextDelta: options.onTextDelta
  });
 }

 const model = options.model === undefined ? meta.defaultModel : options.model;
 if (!model || !AI_MODEL_PATTERN.test(model)) {
  throw new AppError('AI_UNCONFIGURED', 'Supply a private API key and a supported model');
 }

 if (meta.protocol === 'anthropic') {
  return streamAnthropicSingleKeyAsync({
   apiKey: options.apiKey,
   model,
   messages: options.messages,
   tools: options.tools,
   maxOutputTokens: options.maxOutputTokens,
   temperature: options.temperature,
   fetchImpl: options.fetchImpl,
   signal: options.signal,
   onTextDelta: options.onTextDelta
  });
 }

 return streamOpenAiCompatSingleKeyAsync({
  provider: options.provider,
  apiKey: options.apiKey,
  model,
  baseUrl: options.baseUrl,
  messages: options.messages,
  tools: options.tools,
  maxOutputTokens: options.maxOutputTokens,
  temperature: options.temperature,
  fetchImpl: options.fetchImpl,
  signal: options.signal,
  onTextDelta: options.onTextDelta
 });
}

export async function streamUniversalAiAsync(
 options: StreamUniversalAiOptions
): Promise<StreamAiTurnResponse> {
 if (options.streamEnabled === false) {
  return callUniversalAiAsync({
   provider: options.provider,
   apiKey: options.apiKey,
   apiKeys: options.apiKeys,
   model: options.model,
   baseUrl: options.baseUrl,
   messages: options.messages,
   tools: options.tools,
   maxOutputTokens: options.maxOutputTokens,
   temperature: options.temperature,
   fetchImpl: options.fetchImpl,
   keyCooldowns: options.keyCooldowns,
   now: options.now
  });
 }

 const keyPool = parseApiKeyPool(options.apiKey, undefined, options.apiKeys);
 if (keyPool.length === 0) {
  throw new AppError('AI_UNCONFIGURED', 'Supply a private API key and a supported model');
 }

 const { result } = await runWithKeyPoolFailover(
  keyPool,
  async activeKey => {
   let emittedAnyDelta = false;
   const guardedOnTextDelta = (chunk: string): void => {
    if (!chunk) return;
    emittedAnyDelta = true;
    options.onTextDelta?.(chunk);
   };
   try {
    return await streamUniversalAiSingleKeyAsync({
     provider: options.provider,
     apiKey: activeKey,
     model: options.model,
     baseUrl: options.baseUrl,
     messages: options.messages,
     tools: options.tools,
     maxOutputTokens: options.maxOutputTokens,
     temperature: options.temperature,
     fetchImpl: options.fetchImpl,
     signal: options.signal,
     onTextDelta: guardedOnTextDelta
    });
   } catch (err) {
    // Never fail over to another key after user-visible text has already been streamed!
    if (emittedAnyDelta) {
     if (err instanceof AppError && err.code === 'AGENT_BUDGET_REACHED') {
      throw err;
     }
     throw new AppError('AI_STREAM_INTERRUPTED', 'AI response stream was interrupted; please retry');
    }
    throw err;
   }
  },
  { cooldowns: options.keyCooldowns, now: options.now }
 );
 return result;
}
