// Calm human-friendly SSE step labels and Workspace write capability map.
import type { Capability } from '../../shared/contracts.js';

export const WORKSPACE_WRITE_TOOL_CAPABILITY: Readonly<Record<string, Capability>> = {
  workenvoy_create_doc: 'docs.write',
  workenvoy_append_sheet_row: 'sheets.write',
  workenvoy_create_google_task: 'tasks.write',
  workenvoy_complete_google_task: 'tasks.write',
};

/**
 * Calm, human-friendly progress labels emitted as `event: step` SSE frames
 * alongside existing `event: trace` events.
 */

export function getCalmStepLabel(toolName: string, gated = false): string {
  switch (toolName) {
    case 'gmail_list_live':
    case 'gmail_read_live':
    case 'gmail_read_attachment':
      return 'Checking Gmail...';
    case 'gmail_read_thread_live':
      return 'Reading email thread...';
    case 'gmail_create_draft':
    case 'zoho_create_draft':
    case 'outlook_create_draft':
      return 'Preparing draft...';
    case 'zoho_list_messages_live':
    case 'zoho_read_message_live':
      return 'Checking Zoho Mail...';
    case 'outlook_list_messages_live':
    case 'outlook_read_message_live':
      return 'Checking Outlook...';
    case 'calendar_list_events_live':
    case 'list_calendars':
      return 'Checking Calendar...';
    case 'calendar_upsert_event_live':
      return gated ? 'Preparing calendar approval...' : 'Updating Calendar...';
    case 'classroom_list_live':
      return 'Checking Classroom...';
    case 'list_accounts':
      return 'Checking connected accounts...';
    case 'list_tasks':
      return 'Checking tasks...';
    case 'create_task':
    case 'update_task':
    case 'complete_task':
    case 'categorize_task':
      return 'Updating tasks...';
    case 'search_messages':
      return 'Searching conversation...';
    case 'preview_route':
      return 'Checking calendar routing...';
    case 'schedule_task_list':
      return 'Checking scheduled routines...';
    case 'schedule_task_create':
      return gated ? 'Preparing routine approval...' : 'Creating scheduled routine...';
    case 'workenvoy_search_drive':
      return 'Searching Google Drive...';
    case 'workenvoy_read_doc':
      return 'Checking Google Docs...';
    case 'workenvoy_create_doc':
      return gated ? 'Preparing Google Doc approval...' : 'Creating Google Doc...';
    case 'workenvoy_read_sheet':
      return 'Checking Google Sheets...';
    case 'workenvoy_append_sheet_row':
      return gated ? 'Preparing Google Sheets approval...' : 'Updating Google Sheets...';
    case 'workenvoy_read_slides':
      return 'Checking Google Slides...';
    case 'workenvoy_list_google_tasks':
      return 'Checking Google Tasks...';
    case 'workenvoy_create_google_task':
    case 'workenvoy_complete_google_task':
      return gated ? 'Preparing Google Tasks approval...' : 'Updating Google Tasks...';
    default:
      return 'Working on your request...';
  }
}
