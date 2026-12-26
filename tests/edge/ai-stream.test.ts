import { describe, expect, it, vi } from 'vitest';
import { AppError } from '../../src/shared/contracts.js';
import {
 streamUniversalAiAsync,
 type StreamUniversalAiOptions
} from '../../src/edge/ai-stream.js';

const encoder = new TextEncoder();

function createControlledSseStream(): {
 stream: ReadableStream<Uint8Array>;
 push: (chunk: string | Uint8Array) => void;
 close: () => void;
 error: (err: unknown) => void;
} {
 let controller!: ReadableStreamDefaultController<Uint8Array>;
 const stream = new ReadableStream<Uint8Array>({
  start(ctrl) {
   controller = ctrl;
  }
 });
 return {
  stream,
  push(chunk: string | Uint8Array) {
   controller.enqueue(typeof chunk === 'string' ? encoder.encode(chunk) : chunk);
  },
  close() {
   controller.close();
  },
  error(err: unknown) {
   controller.error(err);
  }
 };
}

function makeSseResponse(chunks: (string | Uint8Array)[], status = 200): Response {
 const stream = new ReadableStream<Uint8Array>({
  start(controller) {
   for (const chunk of chunks) {
    controller.enqueue(typeof chunk === 'string' ? encoder.encode(chunk) : chunk);
   }
   controller.close();
  }
 });
 return new Response(stream, {
  status,
  headers: { 'Content-Type': 'text/event-stream; charset=utf-8' }
 });
}

async function flushMicrotasks(): Promise<void> {
 for (let i = 0; i < 6; i++) {
  await Promise.resolve();
 }
}

describe('streamUniversalAiAsync — Gemini SSE', () => {
 it('streams text deltas incrementally before stream closes, skips thoughts, preserves functionCall + thoughtSignature + cachedContentTokenCount', async () => {
  const controlled = createControlledSseStream();
  const capturedRequests: { url: string; init?: RequestInit }[] = [];

  const fetchImpl: typeof fetch = async (input, init) => {
   capturedRequests.push({ url: String(input), init });
   return new Response(controlled.stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' }
   });
  };

  const deltas: string[] = [];
  let resolved = false;

  const promise = streamUniversalAiAsync({
   provider: 'gemini',
   apiKey: 'fake-gemini-secret-key-001',
   model: 'gemini-3.8-flash',
   messages: [
    { role: 'system', content: 'Be helpful.' },
    { role: 'user', content: 'Check my calendar and greet me.' }
   ],
   tools: [
    {
     name: 'list_calendar_events',
     description: 'List events',
     parameters: { type: 'object', properties: { days: { type: 'integer' } }, required: ['days'] }
    }
   ],
   fetchImpl,
   onTextDelta: chunk => deltas.push(chunk)
  }).then(res => {
   resolved = true;
   return res;
  });

  await flushMicrotasks();

  // Chunk 1: internal thought — must NOT be emitted to onTextDelta or final text.
  controlled.push(
   `data: ${JSON.stringify({
    candidates: [{ content: { parts: [{ text: 'Internal chain of thought...', thought: true }] } }]
   })}\n\n`
  );
  await flushMicrotasks();
  expect(deltas).toEqual([]);
  expect(resolved).toBe(false);

  // Chunk 2: first visible text delta — must fire immediately while stream is still open!
  controlled.push(
   `data: ${JSON.stringify({
    candidates: [{ content: { parts: [{ text: 'Hello ' }] } }],
    usageMetadata: { promptTokenCount: 250, cachedContentTokenCount: 180 }
   })}\n\n`
  );
  await flushMicrotasks();
  expect(deltas).toEqual(['Hello ']);
  expect(resolved).toBe(false);

  // Chunk 3: second visible text delta split across two raw byte chunks (including UTF-8 + CRLF)
  const frame3 = `data: ${JSON.stringify({
   candidates: [{ content: { parts: [{ text: 'world 🌍!' }] } }]
  })}\r\n\r\n`;
  const frame3Bytes = encoder.encode(frame3);
  controlled.push(frame3Bytes.slice(0, 48));
  await flushMicrotasks();
  expect(deltas).toEqual(['Hello ']);
  controlled.push(frame3Bytes.slice(48));
  await flushMicrotasks();
  expect(deltas).toEqual(['Hello ', 'world 🌍!']);
  expect(resolved).toBe(false);

  // Chunk 4: functionCall with thoughtSignature + final usageMetadata
  controlled.push(
   `data: ${JSON.stringify({
    candidates: [
     {
      content: {
       parts: [
        {
         functionCall: { id: 'fc_123', name: 'list_calendar_events', args: { days: 7 } },
         thoughtSignature: 'sig-abc-999'
        }
       ]
      },
      finishReason: 'STOP'
     }
    ],
    usageMetadata: {
     promptTokenCount: 250,
     candidatesTokenCount: 42,
     thoughtsTokenCount: 19,
     cachedContentTokenCount: 180,
     totalTokenCount: 311
    }
   })}\n\n`
  );
  controlled.close();

  const turn = await promise;
  expect(resolved).toBe(true);

  // Request verification: SSE endpoint + header key (never URL query key) + redirect manual
  expect(capturedRequests).toHaveLength(1);
  expect(capturedRequests[0].url).toBe(
   'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse'
  );
  expect(capturedRequests[0].url).not.toContain('fake-gemini-secret-key-001');
  expect((capturedRequests[0].init?.headers as Record<string, string>)['x-goog-api-key']).toBe(
   'fake-gemini-secret-key-001'
  );
  expect(capturedRequests[0].init?.redirect).toBe('manual');

  // Visible text must exclude thought text and raw tool JSON
  expect(deltas).toEqual(['Hello ', 'world 🌍!']);
  expect(turn.text).toBe('Hello world 🌍!');
  expect(turn.text).not.toContain('Internal chain of thought');
  expect(turn.finishReason).toBe('tool_calls');
  expect(turn.toolCalls).toEqual([
   {
    id: 'fc_123',
    providerCallId: 'fc_123',
    name: 'list_calendar_events',
    args: { days: 7 },
    thoughtSignature: 'sig-abc-999'
   }
  ]);
  expect(turn.usage).toEqual({
   promptTokens: 250,
   completionTokens: 42,
   thoughtsTokens: 19,
   totalTokens: 311,
   cachedContentTokenCount: 180,
   cachedInputTokens: 180
  });
 });
});

describe('streamUniversalAiAsync — OpenAI / Groq SSE', () => {
 it('streams incremental text deltas and assembles multi-index tool_calls without leaking tool JSON to onTextDelta', async () => {
  const controlled = createControlledSseStream();
  let sentBody: Record<string, unknown> | undefined;

  const fetchImpl: typeof fetch = async (_url, init) => {
   sentBody = JSON.parse(String(init?.body ?? '{}'));
   return new Response(controlled.stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' }
   });
  };

  const deltas: string[] = [];
  let resolved = false;

  const promise = streamUniversalAiAsync({
   provider: 'groq',
   apiKey: 'fake-groq-secret-key-001',
   model: 'openai/gpt-oss-120b',
   messages: [{ role: 'user', content: 'Find invoices and check tomorrow.' }],
   tools: [
    { name: 'search_gmail', description: 'Search mail', parameters: { type: 'object', properties: {} } },
    { name: 'list_events', description: 'List events', parameters: { type: 'object', properties: {} } }
   ],
   fetchImpl,
   onTextDelta: chunk => deltas.push(chunk)
  }).then(res => {
   resolved = true;
   return res;
  });

  await flushMicrotasks();

  // Stream text delta 1
  controlled.push(
   `data: ${JSON.stringify({
    choices: [{ index: 0, delta: { role: 'assistant', content: 'Checking ' } }]
   })}\n\n`
  );
  await flushMicrotasks();
  expect(deltas).toEqual(['Checking ']);
  expect(resolved).toBe(false);

  // Stream text delta 2 + interleaved tool_calls for index 0 and index 1
  controlled.push(
   `data: ${JSON.stringify({
    choices: [{ index: 0, delta: { content: 'now.' } }]
   })}\n\n`
  );
  controlled.push(
   `data: ${JSON.stringify({
    choices: [
     {
      index: 0,
      delta: {
       tool_calls: [
        { index: 0, id: 'call_gmail_1', type: 'function', function: { name: 'search_gmail', arguments: '{"q":' } }
       ]
      }
     }
    ]
   })}\n\n`
  );
  controlled.push(
   `data: ${JSON.stringify({
    choices: [
     {
      index: 0,
      delta: {
       tool_calls: [
        { index: 1, id: 'call_cal_2', type: 'function', function: { name: 'list_events', arguments: '{"days":' } },
        { index: 0, function: { arguments: '"invoice"}' } }
       ]
      }
     }
    ]
   })}\n\n`
  );
  controlled.push(
   `data: ${JSON.stringify({
    choices: [
     {
      index: 0,
      delta: {
       tool_calls: [{ index: 1, function: { arguments: '2}' } }]
      },
      finish_reason: 'tool_calls'
     }
    ]
   })}\n\n`
  );
  // Final usage frame (OpenAI / Groq stream_options.include_usage)
  controlled.push(
   `data: ${JSON.stringify({
    choices: [],
    usage: {
     prompt_tokens: 120,
     completion_tokens: 35,
     total_tokens: 155,
     prompt_tokens_details: { cached_tokens: 40 }
    }
   })}\n\n`
  );
  controlled.push('data: [DONE]\n\n');
  controlled.close();

  const turn = await promise;
  expect(sentBody?.stream).toBe(true);
  expect(sentBody?.stream_options).toEqual({ include_usage: true });

  // Deltas contain ONLY assistant text, never raw JSON tool arguments
  expect(deltas).toEqual(['Checking ', 'now.']);
  expect(turn.text).toBe('Checking now.');
  expect(turn.finishReason).toBe('tool_calls');
  expect(turn.toolCalls).toEqual([
   { id: 'call_gmail_1', name: 'search_gmail', args: { q: 'invoice' } },
   { id: 'call_cal_2', name: 'list_events', args: { days: 2 } }
  ]);
  expect(turn.usage).toEqual({
   promptTokens: 120,
   completionTokens: 35,
   totalTokens: 155,
   cachedInputTokens: 40
  });
 });

 it('retries OpenAI-compatible request without stream_options if upstream rejects it with HTTP 400', async () => {
  const bodies: Record<string, unknown>[] = [];
  const fetchImpl: typeof fetch = async (_url, init) => {
   const parsed = JSON.parse(String(init?.body ?? '{}'));
   bodies.push(parsed);
   if (bodies.length === 1) {
    return new Response(JSON.stringify({ error: { message: 'Unknown parameter: stream_options' } }), {
     status: 400,
     headers: { 'Content-Type': 'application/json' }
    });
   }
   return makeSseResponse([
    `data: ${JSON.stringify({ choices: [{ delta: { content: 'Recovered!' }, finish_reason: 'stop' }] })}\n\n`,
    'data: [DONE]\n\n'
   ]);
  };

  const deltas: string[] = [];
  const turn = await streamUniversalAiAsync({
   provider: 'custom',
   baseUrl: 'https://llm.example.com/v1',
   apiKey: 'fake-custom-key-001',
   model: 'my-model',
   messages: [{ role: 'user', content: 'Hi' }],
   fetchImpl,
   onTextDelta: c => deltas.push(c)
  });

  expect(bodies).toHaveLength(2);
  expect(bodies[0].stream_options).toEqual({ include_usage: true });
  expect('stream_options' in bodies[1]).toBe(false);
  expect(bodies[1].stream).toBe(true);
  expect(deltas).toEqual(['Recovered!']);
  expect(turn.text).toBe('Recovered!');
  expect(turn.usage).toBeUndefined();
 });
});

describe('streamUniversalAiAsync — Anthropic SSE', () => {
 it('streams text_delta incrementally, buffers tool_use input_json_delta, skips thinking_delta, and merges message_start + message_delta usage', async () => {
  const controlled = createControlledSseStream();
  let sentBody: Record<string, unknown> | undefined;
  let sentHeaders: Record<string, string> | undefined;

  const fetchImpl: typeof fetch = async (_url, init) => {
   sentBody = JSON.parse(String(init?.body ?? '{}'));
   sentHeaders = init?.headers as Record<string, string>;
   return new Response(controlled.stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' }
   });
  };

  const deltas: string[] = [];
  let resolved = false;

  const promise = streamUniversalAiAsync({
   provider: 'anthropic',
   apiKey: 'fake-anthropic-secret-key-001',
   model: 'claude-sonnet-5-5',
   messages: [
    { role: 'system', content: 'System prompt' },
    { role: 'user', content: 'Search inbox' }
   ],
   tools: [
    { name: 'search_gmail', description: 'Search Gmail', parameters: { type: 'object', properties: { query: { type: 'string' } } } }
   ],
   fetchImpl,
   onTextDelta: chunk => deltas.push(chunk)
  }).then(res => {
   resolved = true;
   return res;
  });

  await flushMicrotasks();

  // message_start with input + cache usage
  controlled.push(
   `event: message_start\ndata: ${JSON.stringify({
    type: 'message_start',
    message: {
     id: 'msg_01',
     usage: {
      input_tokens: 100,
      cache_creation_input_tokens: 25,
      cache_read_input_tokens: 75,
      output_tokens: 1
     }
    }
   })}\n\n`
  );

  // Thinking block (must be ignored for onTextDelta)
  controlled.push(
   `event: content_block_start\ndata: ${JSON.stringify({
    type: 'content_block_start',
    index: 0,
    content_block: { type: 'thinking', thinking: '' }
   })}\n\n`
  );
  controlled.push(
   `event: content_block_delta\ndata: ${JSON.stringify({
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'thinking_delta', thinking: 'Private reasoning' }
   })}\n\n`
  );

  // Text block — incremental deltas
  controlled.push(
   `event: content_block_start\ndata: ${JSON.stringify({
    type: 'content_block_start',
    index: 1,
    content_block: { type: 'text', text: '' }
   })}\n\n`
  );
  controlled.push(
   `event: content_block_delta\ndata: ${JSON.stringify({
    type: 'content_block_delta',
    index: 1,
    delta: { type: 'text_delta', text: 'Looking up ' }
   })}\n\n`
  );
  await flushMicrotasks();
  expect(deltas).toEqual(['Looking up ']);
  expect(resolved).toBe(false);

  controlled.push(
   `event: content_block_delta\ndata: ${JSON.stringify({
    type: 'content_block_delta',
    index: 1,
    delta: { type: 'text_delta', text: 'your emails.' }
   })}\n\n`
  );
  await flushMicrotasks();
  expect(deltas).toEqual(['Looking up ', 'your emails.']);

  // Tool use block with streamed input_json_delta (must NOT emit JSON to onTextDelta!)
  controlled.push(
   `event: content_block_start\ndata: ${JSON.stringify({
    type: 'content_block_start',
    index: 2,
    content_block: { type: 'tool_use', id: 'toolu_abc', name: 'search_gmail', input: {} }
   })}\n\n`
  );
  controlled.push(
   `event: content_block_delta\ndata: ${JSON.stringify({
    type: 'content_block_delta',
    index: 2,
    delta: { type: 'input_json_delta', partial_json: '{"query":' }
   })}\n\n`
  );
  controlled.push(
   `event: content_block_delta\ndata: ${JSON.stringify({
    type: 'content_block_delta',
    index: 2,
    delta: { type: 'input_json_delta', partial_json: '"from:boss"}' }
   })}\n\n`
  );
  controlled.push(
   `event: message_delta\ndata: ${JSON.stringify({
    type: 'message_delta',
    delta: { stop_reason: 'tool_use' },
    usage: { output_tokens: 48 }
   })}\n\n`
  );
  controlled.push(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
  controlled.close();

  const turn = await promise;
  expect(sentBody?.stream).toBe(true);
  expect(sentHeaders?.['x-api-key']).toBe('fake-anthropic-secret-key-001');
  expect(sentHeaders?.['anthropic-version']).toBe('2023-06-01');

  expect(deltas).toEqual(['Looking up ', 'your emails.']);
  expect(turn.text).toBe('Looking up your emails.');
  expect(turn.finishReason).toBe('tool_calls');
  expect(turn.toolCalls).toEqual([
   { id: 'toolu_abc', name: 'search_gmail', args: { query: 'from:boss' } }
  ]);
  expect(turn.usage).toEqual({
   promptTokens: 200,
   completionTokens: 48,
   totalTokens: 248,
   cachedInputTokens: 75
  });
 });
});

describe('streamUniversalAiAsync — Multi-key failover, fallbacks & safety', () => {
 it('fails over across apiKeys on HTTP 429 before any text delta is emitted', async () => {
  const seenKeys: string[] = [];
  const cooldowns = new Map<string, number>();

  const fetchImpl: typeof fetch = async (_url, init) => {
   const key = (init?.headers as Record<string, string>)['x-goog-api-key'];
   seenKeys.push(key);
   if (key === 'pool-key-alpha') {
    return new Response(JSON.stringify({ error: { message: 'Quota exceeded' } }), {
     status: 429,
     headers: { 'Retry-After': '45', 'Content-Type': 'application/json' }
    });
   }
   return makeSseResponse([
    `data: ${JSON.stringify({
     candidates: [{ content: { parts: [{ text: 'Fallback ' }] } }]
    })}\n\n`,
    `data: ${JSON.stringify({
     candidates: [{ content: { parts: [{ text: 'worked!' }] }, finishReason: 'STOP' }],
     usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 }
    })}\n\n`
   ]);
  };

  const deltas: string[] = [];
  const turn = await streamUniversalAiAsync({
   provider: 'gemini',
   apiKey: 'pool-key-alpha',
   apiKeys: ['pool-key-beta'],
   messages: [{ role: 'user', content: 'Hello' }],
   fetchImpl,
   keyCooldowns: cooldowns,
   now: () => 1_000_000,
   onTextDelta: c => deltas.push(c)
  });

  expect(seenKeys).toEqual(['pool-key-alpha', 'pool-key-beta']);
  expect(cooldowns.get('pool-key-0')).toBe(1_045_000);
  expect(deltas).toEqual(['Fallback ', 'worked!']);
  expect(turn.text).toBe('Fallback worked!');
  expect(turn.usage).toEqual({ promptTokens: 10, completionTokens: 5, totalTokens: 15 });
 });

 it('does NOT fail over to a second key once a text delta has already been emitted', async () => {
  const seenKeys: string[] = [];

  const fetchImpl: typeof fetch = async (_url, init) => {
   const key = (init?.headers as Record<string, string>)['x-goog-api-key'];
   seenKeys.push(key);
   const controlled = createControlledSseStream();
   controlled.push(
    `data: ${JSON.stringify({
     candidates: [{ content: { parts: [{ text: 'Partial output' }] } }]
    })}\n\n`
   );
   // Inline 503 error mid-stream AFTER delta was already emitted
   controlled.push(
    `data: ${JSON.stringify({
     error: { code: 503, status: 'UNAVAILABLE', message: 'Upstream dropped' }
    })}\n\n`
   );
   controlled.close();
   return new Response(controlled.stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' }
   });
  };

  const deltas: string[] = [];
  await expect(
   streamUniversalAiAsync({
    provider: 'gemini',
    apiKey: 'pool-key-primary',
    apiKeys: ['pool-key-secondary'],
    messages: [{ role: 'user', content: 'Hello' }],
    fetchImpl,
    onTextDelta: c => deltas.push(c)
   })
  ).rejects.toMatchObject({ code: 'AI_STREAM_INTERRUPTED' });

  expect(deltas).toEqual(['Partial output']);
  expect(seenKeys).toEqual(['pool-key-primary']);
 });

 it('seamlessly parses non-SSE application/json responses for Gemini, OpenAI, and Anthropic', async () => {
  // Gemini JSON fallback
  const geminiDeltas: string[] = [];
  const geminiTurn = await streamUniversalAiAsync({
   provider: 'gemini',
   apiKey: 'fake-key-1',
   messages: [{ role: 'user', content: 'Hi' }],
   onTextDelta: c => geminiDeltas.push(c),
   fetchImpl: async () =>
    new Response(
     JSON.stringify({
      candidates: [
       {
        content: {
         parts: [{ text: 'hidden', thought: true }, { text: 'JSON Gemini reply' }]
        },
        finishReason: 'STOP'
       }
      ],
      usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 10, cachedContentTokenCount: 5 }
     }),
     { status: 200, headers: { 'Content-Type': 'application/json' } }
    )
  });
  expect(geminiTurn.text).toBe('JSON Gemini reply');
  expect(geminiDeltas).toEqual(['JSON Gemini reply']);
  expect(geminiTurn.usage?.cachedContentTokenCount).toBe(5);

  // OpenAI JSON fallback
  const oaiDeltas: string[] = [];
  const oaiTurn = await streamUniversalAiAsync({
   provider: 'openai',
   apiKey: 'fake-key-2',
   messages: [{ role: 'user', content: 'Hi' }],
   onTextDelta: c => oaiDeltas.push(c),
   fetchImpl: async () =>
    new Response(
     JSON.stringify({
      choices: [
       {
        message: {
         content: 'JSON OpenAI reply',
         tool_calls: [{ id: 'tc_1', function: { name: 'ping', arguments: '{"ok":true}' } }]
        },
        finish_reason: 'tool_calls'
       }
      ],
      usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 }
     }),
     { status: 200, headers: { 'Content-Type': 'application/json' } }
    )
  });
  expect(oaiTurn.text).toBe('JSON OpenAI reply');
  expect(oaiDeltas).toEqual(['JSON OpenAI reply']);
  expect(oaiTurn.toolCalls).toEqual([{ id: 'tc_1', name: 'ping', args: { ok: true } }]);

  // Anthropic JSON fallback
  const anthDeltas: string[] = [];
  const anthTurn = await streamUniversalAiAsync({
   provider: 'anthropic',
   apiKey: 'fake-key-3',
   messages: [{ role: 'user', content: 'Hi' }],
   onTextDelta: c => anthDeltas.push(c),
   fetchImpl: async () =>
    new Response(
     JSON.stringify({
      content: [{ type: 'text', text: 'JSON Claude reply' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 15, cache_read_input_tokens: 5, output_tokens: 9 }
     }),
     { status: 200, headers: { 'Content-Type': 'application/json' } }
    )
  });
  expect(anthTurn.text).toBe('JSON Claude reply');
  expect(anthDeltas).toEqual(['JSON Claude reply']);
  expect(anthTurn.usage).toEqual({
   promptTokens: 20,
   completionTokens: 9,
   totalTokens: 29,
   cachedInputTokens: 5
  });
 });

 it('delegates directly to callUniversalAiAsync when streamEnabled is false', async () => {
  const seenUrls: string[] = [];
  const fetchImpl: typeof fetch = async url => {
   seenUrls.push(String(url));
   return new Response(
    JSON.stringify({
     candidates: [{ content: { parts: [{ text: 'Non-stream reply' }] }, finishReason: 'STOP' }]
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
   );
  };

  const turn = await streamUniversalAiAsync({
   provider: 'gemini',
   apiKey: 'fake-key-nonstream',
   messages: [{ role: 'user', content: 'Hello' }],
   streamEnabled: false,
   fetchImpl
  });

  expect(turn.text).toBe('Non-stream reply');
  expect(seenUrls).toHaveLength(1);
  expect(seenUrls[0]).toContain(':generateContent');
  expect(seenUrls[0]).not.toContain('streamGenerateContent');
 });

 it('enforces SSRF validation on custom baseUrl and never leaks API keys in errors', async () => {
  const fetchSpy = vi.fn<typeof fetch>();

  const badOptions: StreamUniversalAiOptions = {
   provider: 'custom',
   baseUrl: 'https://169.254.169.254/latest/meta-data',
   apiKey: 'super-secret-custom-token-999',
   model: 'custom-model',
   messages: [{ role: 'user', content: 'Hi' }],
   fetchImpl: fetchSpy
  };

  await expect(streamUniversalAiAsync(badOptions)).rejects.toThrow(AppError);
  await expect(streamUniversalAiAsync(badOptions)).rejects.toMatchObject({ code: 'BLOCKED_URL' });
  expect(fetchSpy).not.toHaveBeenCalled();

  // Auth error must never echo the API key
  const secretKey = 'very-private-api-key-value-xyz';
  let caught: unknown;
  try {
   await streamUniversalAiAsync({
    provider: 'openai',
    apiKey: secretKey,
    messages: [{ role: 'user', content: 'Hi' }],
    fetchImpl: async () =>
     new Response(JSON.stringify({ error: { message: `Invalid key ${secretKey}` } }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' }
     })
   });
  } catch (err) {
   caught = err;
  }
  expect(caught).toBeInstanceOf(AppError);
  expect((caught as AppError).code).toBe('AI_AUTH_FAILED');
  expect((caught as AppError).message).not.toContain(secretKey);
 });
});
