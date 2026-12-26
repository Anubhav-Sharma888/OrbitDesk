import { ANTHROPIC_DEFAULT_MODEL, ANTHROPIC_VERSION } from '../../ai/anthropic.js';
import {
 DEFAULT_GEMINI_MODEL,
 classifyGeminiHttp400,
 toGeminiFunctionDeclarations
} from '../../ai/gemini.js';
import {
 AI_MODEL_PATTERN,
 PROVIDER_CATALOG,
 clampMaxOutputTokens,
 extractAnthropicUsage,
 extractGeminiUsage,
 extractOpenAiUsage,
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
} from '../../ai/provider.js';
import { AppError } from '../../shared/contracts.js';
import { edgeFetch, headersToRecord, readJsonSafe } from './http.js';

interface GeminiPart {
 text?: unknown;
 thought?: unknown;
 thoughtSignature?: unknown;
 inlineData?: { mimeType: string; data: string };
 functionCall?: { id?: unknown; name?: unknown; args?: unknown };
 functionResponse?: { id?: string; name: string; response: Record<string, unknown> };
}

export async function callGeminiAsync(options: {
 apiKey: string;
 model?: string;
 messages: AiMessage[];
 tools?: AiToolDefinition[];
 maxOutputTokens?: number;
 temperature?: number;
 fetchImpl?: typeof fetch;
}): Promise<AiTurnResponse> {
 const model = options.model === undefined ? DEFAULT_GEMINI_MODEL : options.model;
 if (!options.apiKey || !options.apiKey.trim() || /[\r\n]/.test(options.apiKey) || !model || !AI_MODEL_PATTERN.test(model)) {
  throw new AppError('AI_UNCONFIGURED', 'Supply a private API key and a supported Gemini model');
 }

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

 const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
 let response: Response;
 try {
  response = await edgeFetch(
   url,
   {
    method: 'POST',
    headers: {
     'x-goog-api-key': options.apiKey,
     'Content-Type': 'application/json'
    },
    body: JSON.stringify(payload)
   },
   options.fetchImpl,
   'generativelanguage.googleapis.com'
  );
 } catch (err) {
  if (err instanceof AppError && err.code === 'AGENT_BUDGET_REACHED') throw err;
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

 const data = (await readJsonSafe(response)) as {
  candidates?: { content?: { parts?: GeminiPart[] }; finishReason?: unknown }[];
  usageMetadata?: unknown;
 } | null;
 const candidate = data?.candidates?.[0];
 const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
 const texts: string[] = [];
 const toolCalls: AiToolCall[] = [];
 let callIndex = 0;

 for (const part of parts) {
  if (!part || typeof part !== 'object' || part.thought === true) continue;
  if (typeof part.text === 'string') texts.push(part.text);
  if (part.functionCall && typeof part.functionCall === 'object' && typeof part.functionCall.name === 'string' && part.functionCall.name) {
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

 const finishReason: AiTurnResponse['finishReason'] =
  toolCalls.length > 0
   ? 'tool_calls'
   : candidate?.finishReason === 'STOP'
     ? 'stop'
     : candidate?.finishReason === 'MAX_TOKENS'
       ? 'length'
       : typeof candidate?.finishReason === 'string' && candidate.finishReason
         ? 'other'
         : undefined;

 const usage = extractGeminiUsage(data);

 return {
  text: texts.join(''),
  toolCalls,
  ...(finishReason ? { finishReason } : {}),
  model,
  provider: 'gemini',
  ...(usage ? { usage } : {})
 };
}

export async function callUniversalAiAsync(options: {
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
}): Promise<AiTurnResponse> {
 const keyPool = parseApiKeyPool(options.apiKey, undefined, options.apiKeys);
 if (keyPool.length === 0) {
  throw new AppError('AI_UNCONFIGURED', 'Supply a private API key and a supported model');
 }
 const { result } = await runWithKeyPoolFailover(
  keyPool,
  activeKey => callUniversalAiSingleKeyAsync({ ...options, apiKey: activeKey }),
  { cooldowns: options.keyCooldowns, now: options.now }
 );
 return result;
}

export async function callUniversalAiSingleKeyAsync(options: {
 provider: AiProviderId;
 apiKey: string;
 model?: string;
 baseUrl?: string;
 messages: AiMessage[];
 tools?: AiToolDefinition[];
 maxOutputTokens?: number;
 temperature?: number;
 fetchImpl?: typeof fetch;
}): Promise<AiTurnResponse> {
 if (!options.apiKey || !options.apiKey.trim() || /[\r\n]/.test(options.apiKey)) {
  throw new AppError('AI_UNCONFIGURED', 'Supply a private API key and a supported model');
 }
 const meta = PROVIDER_CATALOG[options.provider];
 if (!meta) {
  throw new AppError('AI_UNCONFIGURED', 'Select a supported AI provider');
 }
 if (meta.protocol === 'gemini') {
  return callGeminiAsync({
   apiKey: options.apiKey,
   model: options.model,
   messages: options.messages,
   tools: options.tools,
   maxOutputTokens: options.maxOutputTokens,
   temperature: options.temperature,
   fetchImpl: options.fetchImpl
  });
 }

 const model = options.model === undefined ? meta.defaultModel : options.model;
 if (!model || !AI_MODEL_PATTERN.test(model)) {
  throw new AppError('AI_UNCONFIGURED', 'Supply a private API key and a supported model');
 }

 const fetchImpl = options.fetchImpl ?? globalThis.fetch;

 if (meta.protocol === 'anthropic') {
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
   model: model || ANTHROPIC_DEFAULT_MODEL,
   max_tokens: clampMaxOutputTokens(options.maxOutputTokens, 2048),
   messages: apiMessages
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
  let response: Response;
  try {
   response = await edgeFetch(
    'https://api.anthropic.com/v1/messages',
    {
     method: 'POST',
     headers: {
      'x-api-key': options.apiKey,
      'anthropic-version': ANTHROPIC_VERSION,
      'Content-Type': 'application/json'
     },
     body: JSON.stringify(payload)
    },
    fetchImpl,
    'api.anthropic.com'
   );
  } catch (err) {
   if (err instanceof AppError && err.code === 'AGENT_BUDGET_REACHED') throw err;
   throw new AppError('AI_UNAVAILABLE', 'AI is unavailable; structured sync remains usable');
  }
  if (response.status !== 200) {
   throw sanitizeAiStatusError(response.status, headersToRecord(response.headers), model);
  }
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
   if (block.type === 'text' && typeof block.text === 'string') texts.push(block.text);
   else if (block.type === 'tool_use' && typeof block.name === 'string' && block.name) {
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
  const usage = extractAnthropicUsage(data);
  return {
   text: texts.join(''),
   toolCalls,
   ...(finishReason ? { finishReason } : {}),
   model,
   provider: 'anthropic',
   ...(usage ? { usage } : {})
  };
 }

 // OpenAI-compatible protocol (preset providers + SSRF-validated custom baseUrl)
 const endpointBase =
  options.provider === 'custom'
   ? validateCustomBaseUrl(options.baseUrl ?? '')
   : meta.baseUrl;
 const endpointUrl = `${endpointBase}/chat/completions`;
 const payload: Record<string, unknown> = {
  model,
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
  stream: false
 };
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

 let response: Response;
 try {
  if (options.provider === 'custom') {
   // Host was already strictly verified by validateCustomBaseUrl above (public HTTPS FQDN, no port/userinfo/query).
   response = await fetchImpl(endpointUrl, {
    method: 'POST',
    headers: {
     Authorization: `Bearer ${options.apiKey}`,
     'Content-Type': 'application/json'
    },
    body: JSON.stringify(payload),
    redirect: 'manual'
   });
  } else {
   response = await edgeFetch(
    endpointUrl,
    {
     method: 'POST',
     headers: {
      Authorization: `Bearer ${options.apiKey}`,
      'Content-Type': 'application/json'
     },
     body: JSON.stringify(payload)
    },
    fetchImpl,
    meta.host
   );
  }
 } catch (err) {
  if (err instanceof AppError && err.code === 'AGENT_BUDGET_REACHED') throw err;
  throw new AppError('AI_UNAVAILABLE', 'AI is unavailable; structured sync remains usable');
 }
 if (response.status === 400) {
  const errBody = await readJsonSafe(response);
  const errText = JSON.stringify(errBody ?? '').toLowerCase();
  const retryPayload: Record<string, unknown> = { ...payload };
  let modified = false;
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
   throw sanitizeAiStatusError(400, headersToRecord(response.headers), model);
  }
  try {
   response =
    options.provider === 'custom'
     ? await fetchImpl(endpointUrl, {
        method: 'POST',
        headers: {
         Authorization: `Bearer ${options.apiKey}`,
         'Content-Type': 'application/json'
        },
        body: JSON.stringify(retryPayload),
        redirect: 'manual'
       })
     : await edgeFetch(
        endpointUrl,
        {
         method: 'POST',
         headers: {
          Authorization: `Bearer ${options.apiKey}`,
          'Content-Type': 'application/json'
         },
         body: JSON.stringify(retryPayload)
        },
        fetchImpl,
        meta.host
       );
  } catch (err) {
   if (err instanceof AppError && err.code === 'AGENT_BUDGET_REACHED') throw err;
   throw new AppError('AI_UNAVAILABLE', 'AI is unavailable; structured sync remains usable');
  }
 }
 if (response.status !== 200) {
  if (response.status === 400) {
   const errBody = await readJsonSafe(response);
   const classified = classifyGeminiHttp400(errBody);
   if (classified) throw classified;
  }
  throw sanitizeAiStatusError(response.status, headersToRecord(response.headers), model);
 }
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
 const usage = extractOpenAiUsage(data);
 return {
  text,
  toolCalls,
  ...(finishReason ? { finishReason } : {}),
  model,
  provider: options.provider,
  ...(usage ? { usage } : {})
 };
}
