import {AppError,type HttpPort,type HttpResponse} from '../shared/contracts.js';
import {proposalJsonSchema} from './proposals.js';
import {
 PROPOSAL_SYSTEM_PROMPT,
 clampMaxOutputTokens,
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
    if (call.id) callIdToName.set(call.id, call.name);
    const functionCall: { id?: string; name: string; args: Record<string, unknown> } = {
     name: call.name,
     args: call.args
    };
    if (call.id) functionCall.id = call.id;
    parts.push({ functionCall });
   }
   if (parts.length > 0) contents.push({ role: 'model', parts });
   continue;
  }
  if (message.role === 'tool') {
   const resolvedName = callIdToName.get(message.toolCallId) ?? message.name;
   const functionResponse: { id?: string; name: string; response: Record<string, unknown> } = {
    name: resolvedName,
    response: { result: parseToolResultPayload(message.content) }
   };
   if (message.toolCallId) functionResponse.id = message.toolCallId;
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
    const id = typeof rawId === 'string' && rawId.length > 0 ? rawId : `gemini-call-${callIndex}`;
    callIndex++;
    toolCalls.push({
     id,
     name,
     args: parseToolArgs(part.functionCall.args)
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
     responseSchema: proposalJsonSchema,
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
     functionDeclarations: tools.map(tool => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters
     }))
    }
   ];
  }
  const response = this.send(model, apiKey, payload);
  const data = response.json as GeminiResponseBody | null;
  const candidate = data?.candidates?.[0];
  const { text, toolCalls } = parseGeminiParts(candidate?.content?.parts);
  const finishReason = mapFinishReason(candidate?.finishReason, toolCalls.length > 0);
  return {
   text,
   toolCalls,
   ...(finishReason ? { finishReason } : {}),
   model,
   provider: 'gemini'
  };
 }
}
