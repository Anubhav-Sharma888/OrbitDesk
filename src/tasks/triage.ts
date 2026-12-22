import type {Category,CategoryRule} from '../shared/contracts.js';

export interface TriageResult {
 category: Category;
 flagReason: string;
 confidence: 'clear' | 'review';
}

const PATTERNS: {category: Category; regex: RegExp; titleRegex?: RegExp; reason: string}[] = [
 {
  category: 'exam',
  regex: /\b(exam|examination|midterm|mid-sem|end-sem|final\s+exam|quiz|viva|(?:class|unit|lab|mock|online|aptitude|coding|written)\s+test|(?:internal|graded|continuous|final|online)\s+assessment)\b/i,
  titleRegex: /\b(test|assessment)\b/i,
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

const DIGEST_OR_NEWSLETTER = /\b(newsletter|summary\s+digest|daily\s+digest|weekly\s+digest|(?:morning|evening)\s+edition|edition\s+[ivxlcdm\d]+)\b/i;
const MARKETING_FOOTER = /\b(unsubscribe|manage\s+(?:your\s+)?(?:email\s+)?preferences|email\s+preferences|view\s+(?:this\s+email\s+)?in\s+browser)\b/i;
const DIRECT_TITLE_ACTION = /\b(exam|examination|midterm|mid-sem|end-sem|final\s+exam|quiz|viva|test|assessment|interview|technical\s+round|hr\s+round|library|book\s+return|overdue\s+book|assignment|homework|coursework|problem\s+set|lab\s+report|project\s+submission|meeting|consultation|office\s+hours|reminder|action\s+required|deadline|due|pending|submit)\b/i;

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

 // Skip newsletters, automated digests, and promotional bulk mail whose subject has no direct task cue
 if (
  DIGEST_OR_NEWSLETTER.test(title) ||
  (DIGEST_OR_NEWSLETTER.test(text) && !DIRECT_TITLE_ACTION.test(title)) ||
  (MARKETING_FOOTER.test(text) && !DIRECT_TITLE_ACTION.test(title))
 ) {
  return null;
 }

 // Check standard category patterns
 for (const p of PATTERNS) {
  if (p.regex.test(content) || (p.titleRegex && p.titleRegex.test(title))) {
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
