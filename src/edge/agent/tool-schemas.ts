import type { AiToolDefinition } from '../../ai/provider.js';
import { REMOTE_TOOLS } from '../../mcp/remote.js';
import { WORKSPACE_TOOL_NAMES } from './prompt.js';
export const EDGE_AGENT_CORE_TOOLS: AiToolDefinition[] = [
  {
    name: 'list_accounts',
    description: 'List allowed connected Google accounts and their granted permissions (read-only).',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'gmail_list_live',
    description:
      'List recent or matching Gmail messages live across allowed Google accounts (metadata only: subject, sender, date, snippet — no full body). When the user asks to summarize, inspect details, find deadlines, or check email content, you MUST follow up with gmail_read_live on the relevant/latest messages (up to 3-5 per account, staying inside the 35-subrequest budget) and gmail_read_attachment when attachments are asked about.',
    parameters: {
      type: 'object',
      properties: {
        q: { type: 'string' },
        limit: { type: 'number' },
        connectionIds: { type: 'array', items: { type: 'string' } },
      },
    },
  },
  {
    name: 'gmail_read_live',
    description: 'Read a full Gmail message and its attachment manifest live from an allowed account.',
    parameters: {
      type: 'object',
      properties: {
        connectionId: { type: 'string' },
        messageId: { type: 'string' },
      },
      required: ['connectionId', 'messageId'],
    },
  },
  {
    name: 'gmail_read_thread_live',
    description:
      'Read up to the last 5 messages of a Gmail thread in chronological order in a single call. Prefer this over multiple gmail_read_live calls when threadId is known to preserve full conversation context and save API quota.',
    parameters: {
      type: 'object',
      properties: {
        connectionId: { type: 'string' },
        threadId: { type: 'string' },
        maxMessages: { type: 'number' },
      },
      required: ['connectionId', 'threadId'],
    },
  },
  {
    name: 'gmail_read_attachment',
    description: 'Fetch and read a Gmail attachment live (text, DOCX, or inline multimodal image/PDF within size caps).',
    parameters: {
      type: 'object',
      properties: {
        connectionId: { type: 'string' },
        messageId: { type: 'string' },
        attachmentId: { type: 'string' },
        filename: { type: 'string' },
        mimeType: { type: 'string' },
        size: { type: 'number' },
      },
      required: ['connectionId', 'messageId', 'attachmentId'],
    },
  },
  {
    name: 'gmail_create_draft',
    description: 'Save a reply or new email draft for human review (syncs to Gmail Drafts when gmail.compose is granted). Never sends email.',
    parameters: {
      type: 'object',
      properties: {
        connectionId: { type: 'string' },
        to: { type: 'array', items: { type: 'string' } },
        subject: { type: 'string' },
        body: { type: 'string' },
        draftMode: {
          type: 'string',
          enum: ['curate', 'exact'],
          description:
            'Use "curate" (default) to compose a complete, polished, context-aware email reply from an outline or brief intent (greeting, clear body matching tone, polite closing). Use "exact" only when the user supplied quoted copy or asked to use their exact wording verbatim.',
        },
        threadId: { type: 'string' },
        sourceId: { type: 'string' },
        inReplyTo: { type: 'string' },
        references: { type: 'string' },
      },
      required: ['connectionId', 'to', 'subject', 'body'],
    },
  },
  {
    name: 'classroom_list_live',
    description: 'List active Google Classroom courses, coursework, due dates, materials, and submission status live (strictly read-only GET).',
    parameters: {
      type: 'object',
      properties: {
        courseQuery: { type: 'string' },
        maxCourses: { type: 'number' },
        connectionIds: { type: 'array', items: { type: 'string' } },
      },
    },
  },
  {
    name: 'calendar_list_events_live',
    description: 'List live events on a Google Calendar within an allowed account.',
    parameters: {
      type: 'object',
      properties: {
        connectionId: { type: 'string' },
        calendarId: { type: 'string' },
        timeMin: { type: 'string' },
        timeMax: { type: 'string' },
        query: { type: 'string' },
        limit: { type: 'number' },
      },
      required: ['connectionId'],
    },
  },
  {
    name: 'calendar_upsert_event_live',
    description: 'Create a new event or update an existing manual event on a writable=true Google Calendar (no guests, conferencing, or recurrence).',
    parameters: {
      type: 'object',
      properties: {
        connectionId: { type: 'string' },
        calendarId: { type: 'string' },
        eventId: { type: 'string' },
        etag: { type: 'string' },
        summary: { type: 'string' },
        description: { type: 'string' },
        start: {
          type: 'object',
          properties: {
            date: { type: 'string', description: 'All-day start date (YYYY-MM-DD)' },
            dateTime: { type: 'string', description: 'RFC3339 start timestamp' },
            timeZone: { type: 'string', description: 'IANA time zone' },
          },
        },
        end: {
          type: 'object',
          properties: {
            date: { type: 'string', description: 'All-day end date (YYYY-MM-DD, exclusive)' },
            dateTime: { type: 'string', description: 'RFC3339 end timestamp' },
            timeZone: { type: 'string', description: 'IANA time zone' },
          },
        },
        timeZone: { type: 'string' },
      },
      required: ['connectionId', 'calendarId'],
    },
  },
  {
    name: 'search_messages',
    description: 'Search WorkEnvoy chat messages by keyword.',
    parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
  },
  {
    name: 'list_calendars',
    description: 'List authorized Google calendars in scope and whether each is writable.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'list_tasks',
    description: 'List WorkEnvoy tasks in scope (optionally filtered by status or category).',
    parameters: { type: 'object', properties: { status: { type: 'string' }, category: { type: 'string' } } },
  },
  {
    name: 'preview_route',
    description: 'Preview routing mode and destination calendar writability for a task.',
    parameters: { type: 'object', properties: { taskId: { type: 'string' } } },
  },
  {
    name: 'create_task',
    description: 'Create a personal task in WorkEnvoy.',
    parameters: {
      type: 'object',
      properties: { title: { type: 'string' }, notes: { type: 'string' }, date: { type: 'string' }, category: { type: 'string' } },
      required: ['title'],
    },
  },
  {
    name: 'update_task',
    description: 'Update an existing task title, notes, category, or planned date.',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string' }, title: { type: 'string' }, notes: { type: 'string' }, category: { type: 'string' } },
      required: ['id'],
    },
  },
  {
    name: 'complete_task',
    description: 'Mark a task complete in WorkEnvoy (never submits Google Classroom coursework).',
    parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
  },
  {
    name: 'categorize_task',
    description: 'Assign a category to an existing task.',
    parameters: { type: 'object', properties: { id: { type: 'string' }, category: { type: 'string' } }, required: ['id', 'category'] },
  },
  {
    name: 'schedule_task_list',
    description: 'List the user’s saved Scheduled Tasks (routines) with frequency, timeOfDay, enabled, nextRunAt, and allowCalendarWrite.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'schedule_task_create',
    description:
      'Create a Scheduled Task (routine) on behalf of the user. Defaults allowCalendarWrite to false unless the user explicitly requested Calendar updates.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        prompt: { type: 'string' },
        frequency: { type: 'string', description: 'One of: once, hourly, daily, weekdays, weekly, monthly' },
        timeOfDay: { type: 'string', description: 'HH:MM in 24-hour format (e.g. 08:30)' },
        runDate: { type: 'string', description: 'YYYY-MM-DD (required when frequency is once)' },
        dayOfWeek: { type: 'number', description: '0 (Sun) to 6 (Sat) for weekly' },
        dayOfMonth: { type: 'number', description: '1 to 31 for monthly' },
        intervalHours: { type: 'number', description: '1 to 24 for hourly' },
        timeZone: { type: 'string', description: 'Optional IANA time zone (defaults to user settings)' },
        enabled: { type: 'boolean' },
        allowCalendarWrite: { type: 'boolean', description: 'Defaults to false; set true only when explicitly requested' },
        allowedConnectionIds: { type: 'array', items: { type: 'string' } },
      },
      required: ['title', 'prompt', 'frequency'],
    },
  },
  {
    name: 'zoho_list_messages_live',
    description: 'List recent or matching Zoho Mail messages live across allowed connected Zoho Mail accounts (read-only metadata).',
    parameters: {
      type: 'object',
      properties: {
        searchKey: { type: 'string' },
        folderId: { type: 'string' },
        limit: { type: 'number' },
        connectionIds: { type: 'array', items: { type: 'string' } },
      },
    },
  },
  {
    name: 'zoho_read_message_live',
    description: 'Read a full Zoho Mail message and attachment manifest live from an allowed Zoho account (read-only).',
    parameters: {
      type: 'object',
      properties: {
        connectionId: { type: 'string' },
        folderId: { type: 'string' },
        messageId: { type: 'string' },
      },
      required: ['connectionId', 'folderId', 'messageId'],
    },
  },
  {
    name: 'zoho_create_draft',
    description: 'Save a Zoho Mail draft using hardcoded mode="draft" for human review. Never sends email.',
    parameters: {
      type: 'object',
      properties: {
        connectionId: { type: 'string' },
        toAddress: { type: 'string' },
        ccAddress: { type: 'string' },
        subject: { type: 'string' },
        content: { type: 'string' },
        mailFormat: { type: 'string', enum: ['plaintext', 'html'] },
      },
      required: ['connectionId', 'toAddress', 'subject', 'content'],
    },
  },
  {
    name: 'outlook_list_messages_live',
    description: 'List recent or matching Outlook / Microsoft 365 messages live across allowed Microsoft accounts (read-only metadata).',
    parameters: {
      type: 'object',
      properties: {
        q: { type: 'string' },
        limit: { type: 'number' },
        connectionIds: { type: 'array', items: { type: 'string' } },
      },
    },
  },
  {
    name: 'outlook_read_message_live',
    description: 'Read a full Outlook / Microsoft 365 message and attachment metadata live from an allowed Microsoft account (read-only).',
    parameters: {
      type: 'object',
      properties: {
        connectionId: { type: 'string' },
        messageId: { type: 'string' },
      },
      required: ['connectionId', 'messageId'],
    },
  },
  {
    name: 'outlook_create_draft',
    description: 'Save an Outlook / Microsoft 365 draft for human review (draft-only; NEVER sends email).',
    parameters: {
      type: 'object',
      properties: {
        connectionId: { type: 'string' },
        to: { type: 'array', items: { type: 'string' } },
        cc: { type: 'array', items: { type: 'string' } },
        subject: { type: 'string' },
        body: { type: 'string' },
      },
      required: ['connectionId', 'to', 'subject', 'body'],
    },
  },
];

export const EDGE_AGENT_TOOLS: AiToolDefinition[] = [
  ...EDGE_AGENT_CORE_TOOLS,
  ...REMOTE_TOOLS.filter(t => WORKSPACE_TOOL_NAMES.has(t.name)).map(t => ({
    name: t.name,
    description: t.description,
    parameters: t.inputSchema,
  })),
];
