import {AppError,type HttpPort,type HttpResponse} from '../shared/contracts.js';
import {proposalJsonSchema} from './proposals.js';
import {
 PROPOSAL_SYSTEM_PROMPT,
 PROVIDER_CATALOG,
 clampMaxOutputTokens,
 extractOpenAiUsage,
 parseToolArgs,
 sanitizeAiStatusError,
 validateAiConfig,
 validateCustomBaseUrl,
 type AiBillingTier,
 type AiMessage,
 type AiProvider,
 type AiProviderId,
 type AiToolCall,
 type AiToolDefinition,
 type AiTurnResponse
} from './provider.js';

export interface OpenAiCompatConfiguration {
 provider?: AiProviderId;
 enabled?: boolean;
 consent?: boolean;
 apiKey?: string;
 model?: string;
 baseUrl?: string;
 billingTier?: AiBillingTier;
 freePlanConfirmed?: boolean;
 paygConfirmed?: boolean;
}

interface OpenAiToolCallPayload {
 id?: unknown;
 type?: unknown;
 function?: {
  name?: unknown;
  arguments?: unknown;
 };
}

interface OpenAiResponseBody {
 choices?: {
  message?: {
   content?: unknown;
   tool_calls?: unknown;
  };
  finish_reason?: unknown;
 }[];
 usage?: {
  prompt_tokens?: unknown;
  completion_tokens?: unknown;
  total_tokens?: unknown;
 };
}

function toOpenAiMessages(messages: AiMessage[]): Record<string, unknown>[] {
 return messages.map(message => {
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
     function: {
      name: call.name,
      arguments: JSON.stringify(call.args)
     }
    }));
   }
   return entry;
  }
  return { role: message.role, content: message.content };
 });
}

function parseOpenAiToolCalls(raw: unknown): AiToolCall[] {
 if (!Array.isArray(raw)) return [];
 const toolCalls: AiToolCall[] = [];
 let callIndex = 0;
 for (const item of raw) {
  if (!item || typeof item !== 'object') continue;
  const tc = item as OpenAiToolCallPayload;
  const name = tc.function?.name;
  if (typeof name !== 'string' || name.length === 0) continue;
  const id = typeof tc.id === 'string' && tc.id.length > 0 ? tc.id : `oai-call-${callIndex}`;
  callIndex++;
  toolCalls.push({
   id,
   name,
   args: parseToolArgs(tc.function?.arguments)
  });
 }
 return toolCalls;
}

function mapFinishReason(raw: unknown, hasToolCalls: boolean): AiTurnResponse['finishReason'] {
 if (hasToolCalls || raw === 'tool_calls') return 'tool_calls';
 if (raw === 'stop') return 'stop';
 if (raw === 'length') return 'length';
 if (typeof raw === 'string' && raw.length > 0) return 'other';
 return undefined;
}

function stripJsonFence(text: string): string {
 const trimmed = text.trim();
 const match = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
 return match ? match[1].trim() : trimmed;
}

export class OpenAiCompatClient implements AiProvider {
 readonly id: AiProviderId;

 constructor(private http: HttpPort, private configuration: OpenAiCompatConfiguration = {}) {
  this.id = configuration.provider ?? 'openai';
 }

 get model(): string {
  const meta = PROVIDER_CATALOG[this.id];
  return this.configuration.model === undefined ? meta?.defaultModel ?? '' : this.configuration.model;
 }

 get tier(): AiBillingTier {
  return this.configuration.billingTier === 'byok_payg' ? 'byok_payg' : 'free';
 }

 private resolveEndpoint(): string {
  if (this.id === 'custom') {
   return `${validateCustomBaseUrl(this.configuration.baseUrl ?? '')}/chat/completions`;
  }
  const meta = PROVIDER_CATALOG[this.id];
  if (!meta || meta.protocol !== 'openai_compat' || !meta.baseUrl) {
   throw new AppError('AI_UNCONFIGURED', 'Select a supported OpenAI-compatible provider');
  }
  return `${meta.baseUrl}/chat/completions`;
 }

 private send(endpoint: string, apiKey: string, model: string, payload: Record<string, unknown>, allowRetry400 = false): HttpResponse {
  let response: HttpResponse;
  try {
   response = this.http.fetch({
    url: endpoint,
    method: 'POST',
    headers: {
     Authorization: 'Bearer ' + apiKey,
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
   throw sanitizeAiStatusError(response.status, response.headers, model);
  }
  return response;
 }

 complete(input: string): unknown {
  const defaultModel = PROVIDER_CATALOG[this.id]?.defaultModel || undefined;
  const { apiKey, model } = validateAiConfig(this.configuration, defaultModel);
  const endpoint = this.resolveEndpoint();
  if (input.length > 30000) throw new AppError('INVALID_INPUT', 'The AI source is too large');

  const basePayload: Record<string, unknown> = {
   model,
   messages: [
    { role: 'system', content: PROPOSAL_SYSTEM_PROMPT },
    { role: 'user', content: input }
   ],
   max_tokens: 1500,
   stream: false
  };

  let response = this.send(
   endpoint,
   apiKey,
   model,
   {
    ...basePayload,
    response_format: {
     type: 'json_schema',
     json_schema: {
      name: 'workenvoy_proposal',
      strict: true,
      schema: proposalJsonSchema
     }
    }
   },
   true
  );

  // Safe fallback for OpenAI-compatible providers that do not implement json_schema.
  if (response.status === 400) {
   response = this.send(
    endpoint,
    apiKey,
    model,
    {
     ...basePayload,
     response_format: { type: 'json_object' }
    },
    true
   );
  }
  if (response.status === 400) {
   const retryPayload: Record<string, unknown> = {
    model,
    messages: basePayload.messages,
    max_completion_tokens: 1500,
    response_format: { type: 'json_object' },
    stream: false
   };
   response = this.send(endpoint, apiKey, model, retryPayload);
  }

  const data = response.json as OpenAiResponseBody | null;
  const message = data?.choices?.[0]?.message;
  if (typeof message?.content !== 'string' || message.content.length > 24000 || message.tool_calls) {
   throw new AppError('INVALID_AI_PROPOSAL', 'AI returned an invalid proposal');
  }
  try {
   return JSON.parse(stripJsonFence(message.content));
  } catch {
   throw new AppError('INVALID_AI_PROPOSAL', 'AI returned an invalid proposal');
  }
 }

 runTurn(
  messages: AiMessage[],
  tools: AiToolDefinition[],
  options?: { maxOutputTokens?: number; temperature?: number }
 ): AiTurnResponse {
  const defaultModel = PROVIDER_CATALOG[this.id]?.defaultModel || undefined;
  const { apiKey, model } = validateAiConfig(this.configuration, defaultModel);
  const endpoint = this.resolveEndpoint();
  const payload: Record<string, unknown> = {
   model,
   messages: toOpenAiMessages(messages),
   max_tokens: clampMaxOutputTokens(options?.maxOutputTokens, 2048),
   stream: false
  };
  if (typeof options?.temperature === 'number' && Number.isFinite(options.temperature)) {
   payload.temperature = Math.max(0, Math.min(options.temperature, 2));
  }
  if (tools.length > 0) {
   payload.tools = tools.map(tool => ({
    type: 'function',
    function: {
     name: tool.name,
     description: tool.description,
     parameters: tool.parameters
    }
   }));
   payload.tool_choice = 'auto';
  }
  let response = this.send(endpoint, apiKey, model, payload, true);
  if (response.status === 400) {
   const errText = JSON.stringify(response.json ?? '').toLowerCase();
   const retryPayload: Record<string, unknown> = { ...payload };
   let modified = false;
   if (errText.includes('max_tokens') || errText.includes('max_completion_tokens')) {
    delete retryPayload.max_tokens;
    retryPayload.max_completion_tokens = clampMaxOutputTokens(options?.maxOutputTokens, 2048);
    modified = true;
   }
   if (errText.includes('temperature') && 'temperature' in retryPayload) {
    delete retryPayload.temperature;
    modified = true;
   }
   if (modified) {
    response = this.send(endpoint, apiKey, model, retryPayload);
   } else {
    throw sanitizeAiStatusError(400, response.headers, model);
   }
  }
  const data = response.json as OpenAiResponseBody | null;
  const choice = data?.choices?.[0];
  const message = choice?.message;
  const text = typeof message?.content === 'string' ? message.content : '';
  const toolCalls = parseOpenAiToolCalls(message?.tool_calls);
  const finishReason = mapFinishReason(choice?.finish_reason, toolCalls.length > 0);
  const usage = extractOpenAiUsage(data);
  return {
   text,
   toolCalls,
   ...(finishReason ? { finishReason } : {}),
   model,
   provider: this.id,
   ...(usage ? { usage } : {})
  };
 }
}
