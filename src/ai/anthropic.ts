import {AppError,type HttpPort,type HttpResponse} from '../shared/contracts.js';
import {
 PROPOSAL_SYSTEM_PROMPT,
 clampMaxOutputTokens,
 parseRetryAfter,
 parseToolArgs,
 validateAiConfig,
 type AiBillingTier,
 type AiMessage,
 type AiProvider,
 type AiProviderId,
 type AiToolCall,
 type AiToolDefinition,
 type AiTurnResponse
} from './provider.js';

export const ANTHROPIC_DEFAULT_MODEL = 'claude-sonnet-4-20250514';
export const ANTHROPIC_VERSION = '2023-06-01';

export interface AnthropicConfiguration {
 enabled?: boolean;
 consent?: boolean;
 apiKey?: string;
 model?: string;
 billingTier?: AiBillingTier;
 freePlanConfirmed?: boolean;
 paygConfirmed?: boolean;
}

interface AnthropicContentBlock {
 type?: unknown;
 text?: unknown;
 id?: unknown;
 name?: unknown;
 input?: unknown;
}

interface AnthropicResponseBody {
 content?: AnthropicContentBlock[];
 stop_reason?: unknown;
}

function toAnthropicMessages(messages: AiMessage[]): {
 systemText: string;
 apiMessages: Record<string, unknown>[];
} {
 const systemParts: string[] = [];
 const apiMessages: Record<string, unknown>[] = [];

 for (const message of messages) {
  if (message.role === 'system') {
   if (message.content) systemParts.push(message.content);
   continue;
  }
  if (message.role === 'user') {
   const prev = apiMessages[apiMessages.length - 1];
   if (prev && prev.role === 'user' && Array.isArray(prev.content)) {
    prev.content.push({ type: 'text', text: message.content });
   } else {
    apiMessages.push({ role: 'user', content: [{ type: 'text', text: message.content }] });
   }
   continue;
  }
  if (message.role === 'assistant') {
   const blocks: Record<string, unknown>[] = [];
   if (message.content) blocks.push({ type: 'text', text: message.content });
   for (const call of message.toolCalls ?? []) {
    blocks.push({
     type: 'tool_use',
     id: call.id,
     name: call.name,
     input: call.args
    });
   }
   if (blocks.length > 0) apiMessages.push({ role: 'assistant', content: blocks });
   continue;
  }
  if (message.role === 'tool') {
   const block = {
    type: 'tool_result',
    tool_use_id: message.toolCallId,
    content: message.content
   };
   const prev = apiMessages[apiMessages.length - 1];
   if (prev && prev.role === 'user' && Array.isArray(prev.content)) {
    prev.content.push(block);
   } else {
    apiMessages.push({ role: 'user', content: [block] });
   }
  }
 }

 return { systemText: systemParts.join('\n\n'), apiMessages };
}

function parseAnthropicBlocks(blocks: unknown): { text: string; toolCalls: AiToolCall[] } {
 if (!Array.isArray(blocks)) return { text: '', toolCalls: [] };
 const texts: string[] = [];
 const toolCalls: AiToolCall[] = [];
 let callIndex = 0;

 for (const raw of blocks) {
  if (!raw || typeof raw !== 'object') continue;
  const block = raw as AnthropicContentBlock;
  if (block.type === 'text' && typeof block.text === 'string') {
   texts.push(block.text);
  } else if (block.type === 'tool_use' && typeof block.name === 'string' && block.name.length > 0) {
   const id = typeof block.id === 'string' && block.id.length > 0 ? block.id : `anthropic-call-${callIndex}`;
   callIndex++;
   toolCalls.push({
    id,
    name: block.name,
    args: parseToolArgs(block.input)
   });
  }
 }

 return { text: texts.join(''), toolCalls };
}

function mapFinishReason(raw: unknown, hasToolCalls: boolean): AiTurnResponse['finishReason'] {
 if (hasToolCalls || raw === 'tool_use') return 'tool_calls';
 if (raw === 'end_turn') return 'stop';
 if (raw === 'max_tokens') return 'length';
 if (typeof raw === 'string' && raw.length > 0) return 'other';
 return undefined;
}

function stripJsonFence(text: string): string {
 const trimmed = text.trim();
 const match = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
 return match ? match[1].trim() : trimmed;
}

export class AnthropicClient implements AiProvider {
 readonly id: AiProviderId = 'anthropic';

 constructor(private http: HttpPort, private configuration: AnthropicConfiguration = {}) {}

 get model(): string {
  return this.configuration.model === undefined ? ANTHROPIC_DEFAULT_MODEL : this.configuration.model;
 }

 get tier(): AiBillingTier {
  return this.configuration.billingTier === 'byok_payg' ? 'byok_payg' : 'free';
 }

 private send(apiKey: string, payload: Record<string, unknown>): HttpResponse {
  let response: HttpResponse;
  try {
   response = this.http.fetch({
    url: 'https://api.anthropic.com/v1/messages',
    method: 'POST',
    headers: {
     'x-api-key': apiKey,
     'anthropic-version': ANTHROPIC_VERSION,
     'Content-Type': 'application/json'
    },
    followRedirects: false,
    body: JSON.stringify(payload)
   });
  } catch {
   throw new AppError('AI_UNAVAILABLE', 'AI is unavailable; structured sync remains usable');
  }
  if (response.status === 429) {
   throw new AppError(
    'AI_RATE_LIMITED',
    'AI usage limit reached; structured sync remains usable',
    parseRetryAfter(response.headers)
   );
  }
  if (response.status !== 200) {
   throw new AppError('AI_UNAVAILABLE', 'AI is unavailable; structured sync remains usable');
  }
  return response;
 }

 complete(input: string): unknown {
  const { apiKey, model } = validateAiConfig(this.configuration, ANTHROPIC_DEFAULT_MODEL);
  if (input.length > 30000) throw new AppError('INVALID_INPUT', 'The AI source is too large');
  const response = this.send(apiKey, {
   model,
   max_tokens: 1500,
   system: PROPOSAL_SYSTEM_PROMPT,
   messages: [{ role: 'user', content: input }]
  });
  const data = response.json as AnthropicResponseBody | null;
  const { text, toolCalls } = parseAnthropicBlocks(data?.content);
  if (!text || text.length > 24000 || toolCalls.length > 0) {
   throw new AppError('INVALID_AI_PROPOSAL', 'AI returned an invalid proposal');
  }
  try {
   return JSON.parse(stripJsonFence(text));
  } catch {
   throw new AppError('INVALID_AI_PROPOSAL', 'AI returned an invalid proposal');
  }
 }

 runTurn(
  messages: AiMessage[],
  tools: AiToolDefinition[],
  options?: { maxOutputTokens?: number; temperature?: number }
 ): AiTurnResponse {
  const { apiKey, model } = validateAiConfig(this.configuration, ANTHROPIC_DEFAULT_MODEL);
  const { systemText, apiMessages } = toAnthropicMessages(messages);
  const payload: Record<string, unknown> = {
   model,
   max_tokens: clampMaxOutputTokens(options?.maxOutputTokens, 2048),
   messages: apiMessages
  };
  if (systemText) payload.system = systemText;
  if (typeof options?.temperature === 'number' && Number.isFinite(options.temperature)) {
   payload.temperature = Math.max(0, Math.min(options.temperature, 1));
  }
  if (tools.length > 0) {
   payload.tools = tools.map(tool => ({
    name: tool.name,
    description: tool.description,
    input_schema: tool.parameters
   }));
  }
  const response = this.send(apiKey, payload);
  const data = response.json as AnthropicResponseBody | null;
  const { text, toolCalls } = parseAnthropicBlocks(data?.content);
  const finishReason = mapFinishReason(data?.stop_reason, toolCalls.length > 0);
  return {
   text,
   toolCalls,
   ...(finishReason ? { finishReason } : {}),
   model,
   provider: 'anthropic'
  };
 }
}
