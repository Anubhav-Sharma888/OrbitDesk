import type {Category,CategoryRule} from '../shared/contracts.js';

export interface TriageResult {
 category: Category;
 flagReason: string;
 confidence: 'clear' | 'review';
}

const PATTERNS: {category: Category; regex: RegExp; reason: string}[] = [
 {
  category: 'exam',
  regex: /\b(exam|examination|midterm|final\s+exam|quiz|test|assessment|viva)\b/i,
  reason: 'Upcoming examination or evaluation date'
 },
 {
  category: 'interview',
  regex: /\b(interview|screening|technical\s+round|hr\s+round|placement|hiring\s+assessment)\b/i,
  reason: 'Scheduled interview or assessment'
 },
 {
  category: 'book_return',
  regex: /\b(library|book\s+return|renew\s+book|book\s+due|circulation\s+desk|overdue\s+book)\b/i,
  reason: 'Library book return or renewal deadline'
 },
 {
  category: 'assignment',
  regex: /\b(assignment|homework|coursework|problem\s+set|lab\s+report|project\s+submission|submit\s+by)\b/i,
  reason: 'Assignment or coursework deadline'
 },
 {
  category: 'meeting',
  regex: /\b(meeting|sync|consultation|office\s+hours|discussion\s+session|advisor\s+meeting|conference)\b/i,
  reason: 'Scheduled meeting or consultation'
 }
];

const ACTION_INDICATOR = /\b(submit|complete|assignment|homework|deadline|due|action required|please\s+(?:review|send|finish|respond|verify|confirm)|response\s+needed|important\s+date)\b/i;

export function classifyItem(title: string, text: string, rules: CategoryRule[] = []): TriageResult | null {
 const content = (title + '\n' + text).trim();
 if (!content) return null;

 // Check owner-defined keywords and phrases first
 for (const rule of rules) {
  if (rule.phrase && content.toLowerCase().includes(rule.phrase.toLowerCase())) {
   return {
    category: rule.category,
    flagReason: 'Matched keyword rule: ' + rule.phrase,
    confidence: 'clear'
   };
  }
 }

 // Check standard category patterns
 for (const p of PATTERNS) {
  if (p.regex.test(content)) {
   return {
    category: p.category,
    flagReason: p.reason,
    confidence: 'clear'
   };
  }
 }

 // Check if general action is required but category is ambiguous
 if (ACTION_INDICATOR.test(content)) {
  return {
   category: 'other',
   flagReason: 'Action or response required (category unspecified)',
   confidence: 'review'
  };
 }

 return null;
}
