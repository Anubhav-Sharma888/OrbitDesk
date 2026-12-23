import {AppError,type HttpPort,type HttpResponse} from '../shared/contracts.js';
import {proposalJsonSchema} from './proposals.js';
import {
 PROPOSAL_SYSTEM_PROMPT,
 clampMaxOutputTokens,
 extractOpenAiUsage,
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

export interface GroqConfiguration {
 enabled?: boolean;
 consent?: boolean;
 apiKey?: string;
 model?: string;
 billingTier?: AiBillingTier;
 freePlanConfirmed?: boolean;
 paygConfirmed?: boolean;
}

interface GroqToolCallPayload {
 id?: unknown;
 type?: unknown;
 function?: {
  name?: unknown;
  arguments?: unknown;
 };
}

interface GroqResponseBody {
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

function toGroqMessages(messages: AiMessage[]): Record<string, unknown>[] {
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

function parseGroqToolCalls(raw: unknown): AiToolCall[] {
 if (!Array.isArray(raw)) return [];
 const toolCalls: AiToolCall[] = [];
 let callIndex = 0;
 for (const item of raw) {
  if (!item || typeof item !== 'object') continue;
  const tc = item as GroqToolCallPayload;
  const name = tc.function?.name;
  if (typeof name !== 'string' || name.length === 0) continue;
  const id = typeof tc.id === 'string' && tc.id.length > 0 ? tc.id : `groq-call-${callIndex}`;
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

export class GroqClient implements AiProvider {
 readonly id: AiProviderId = 'groq';

 constructor(private http: HttpPort, private configuration: GroqConfiguration = {}) {}

 get model(): string {
  return this.configuration.model ?? '';
 }

 get tier(): AiBillingTier {
  return this.configuration.billingTier === 'byok_payg' ? 'byok_payg' : 'free';
 }

 private send(apiKey: string, model: string, payload: Record<string, unknown>): HttpResponse {
  let response: HttpResponse;
  try {
   response = this.http.fetch({
    url: 'https://api.groq.com/openai/v1/chat/completions',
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
  if (response.status !== 200) {
   throw sanitizeAiStatusError(response.status, response.headers, model);
  }
  return response;
 }

 complete(input: string): unknown {
  const { apiKey, model } = validateAiConfig(this.configuration);
  if (input.length > 30000) throw new AppError('INVALID_INPUT', 'The AI source is too large');
  const response = this.send(apiKey, model, {
   model,
   messages: [
    { role: 'system', content: PROPOSAL_SYSTEM_PROMPT },
    { role: 'user', content: input }
   ],
   response_format: {
    type: 'json_schema',
    json_schema: {
     name: 'orbitdesk_proposal',
     strict: true,
     schema: proposalJsonSchema
    }
   },
   max_completion_tokens: 1500,
   stream: false
  });
  const data = response.json as GroqResponseBody | null;
  const message = data?.choices?.[0]?.message;
  if (typeof message?.content !== 'string' || message.content.length > 24000 || message.tool_calls) {
   throw new AppError('INVALID_AI_PROPOSAL', 'AI returned an invalid proposal');
  }
  try {
   return JSON.parse(message.content);
  } catch {
   throw new AppError('INVALID_AI_PROPOSAL', 'AI returned an invalid proposal');
  }
 }

 runTurn(
  messages: AiMessage[],
  tools: AiToolDefinition[],
  options?: { maxOutputTokens?: number; temperature?: number }
 ): AiTurnResponse {
  const { apiKey, model } = validateAiConfig(this.configuration);
  const payload: Record<string, unknown> = {
   model,
   messages: toGroqMessages(messages),
   max_completion_tokens: clampMaxOutputTokens(options?.maxOutputTokens, 2048),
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
  const response = this.send(apiKey, model, payload);
  const data = response.json as GroqResponseBody | null;
  const choice = data?.choices?.[0];
  const message = choice?.message;
  const text = typeof message?.content === 'string' ? message.content : '';
  const toolCalls = parseGroqToolCalls(message?.tool_calls);
  const finishReason = mapFinishReason(choice?.finish_reason, toolCalls.length > 0);
  const usage = extractOpenAiUsage(data);
  return {
   text,
   toolCalls,
   ...(finishReason ? { finishReason } : {}),
   model,
   provider: 'groq',
   ...(usage ? { usage } : {})
  };
 }
}
