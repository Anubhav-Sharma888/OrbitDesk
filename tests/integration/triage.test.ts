import {it,expect} from 'vitest';
import {classifyItem} from '../../src/tasks/triage.js';
import {TaskService} from '../../src/tasks/task-service.js';
import {MemoryRecordStore} from '../../src/storage/record-store.js';
import type {SourceItem,CategoryRule} from '../../src/shared/contracts.js';

const clock={now:()=>Date.parse('2026-11-24T12:00:00Z'),iso:()=>'2026-11-24T12:00:00.000Z'};
const ids=()=>{let n=0;return {next:()=>'id-'+(++n),hash:(v:string)=>v}};

it('classifiesExamsAndEvaluationsWithShortReason',()=>{
 const res=classifyItem('Midterm Examination Schedule','The ECE 201 exam will take place on 2026-12-05 in Hall B.');
 expect(res).toMatchObject({
  category:'exam',
  flagReason:'Upcoming examination or evaluation date',
  confidence:'clear'
 });
});

it('classifiesInterviewsWithShortReason',()=>{
 const res=classifyItem('Invitation to Technical Interview','Your screening technical round has been scheduled for tomorrow.');
 expect(res).toMatchObject({
  category:'interview',
  flagReason:'Scheduled interview or assessment',
  confidence:'clear'
 });
});

it('classifiesLibraryBookReturnsWithShortReason',()=>{
 const res=classifyItem('Library Circulation Notice','Your borrowed book is due on 2026-11-30. Please return or renew book.');
 expect(res).toMatchObject({
  category:'book_return',
  flagReason:'Library book return or renewal deadline',
  confidence:'clear'
 });
});

it('classifiesAssignmentsWithShortReason',()=>{
 const res=classifyItem('Homework 3 Assigned','Submit by 2026-12-01 on portal.');
 expect(res).toMatchObject({
  category:'assignment',
  flagReason:'Assignment or coursework deadline',
  confidence:'clear'
 });
});

it('classifiesMeetingsWithShortReason',()=>{
 const res=classifyItem('Advisor Consultation','Let us have a sync consultation during office hours on Friday.');
 expect(res).toMatchObject({
  category:'meeting',
  flagReason:'Scheduled meeting or consultation',
  confidence:'clear'
 });
});

it('putsAmbiguousActionItemsInReviewQueue',()=>{
 const res=classifyItem('Important update regarding student account','Action required: please review the updated policy and confirm.');
 expect(res).toMatchObject({
  category:'other',
  flagReason:'Action or response required (category unspecified)',
  confidence:'review'
 });
});

it('ignoresNonActionableGeneralEmails',()=>{
 const res=classifyItem('Weekly campus newsletter','Here is what happened on campus this week. Have a great weekend!');
 expect(res).toBeNull();
});

it('ignoresNewslettersAndDigestsContainingGenericTestOrAssessmentWords',()=>{
 expect(
  classifyItem(
   '1 phrase is killing your resume opening',
   'Naukri Minis: Put your resume opening to the test with recruiters. Unsubscribe or manage preferences anytime.'
  )
 ).toBeNull();
 expect(
  classifyItem(
   'Mailbox Summary Digest — December 22, 2026 — Evening Edition (18:00 IST)',
   'Executive Snapshot: 11 new emails including a quiz app promo and general test notifications.'
  )
 ).toBeNull();
 expect(
  classifyItem(
   'A lamp, a protest site and a warning label: November at the Court | The Margin Note, Edition VII',
   'The Margin Note — Edition VII. A Newsletter on constitutional proportionality test and assessment.'
  )
 ).toBeNull();
 // Real academic tests/assessments still classify as exam
 expect(
  classifyItem('ECE 204 Class Test 2', 'Scheduled in Room 302 on Friday.')
 ).toMatchObject({ category: 'exam', confidence: 'clear' });
});

it('prioritizesOwnerDefinedKeywordMemoryRules',()=>{
 const rules:CategoryRule[]=[
  {id:'rule-1',category:'exam',phrase:'quizlet check',createdAt:clock.iso()}
 ];
 const res=classifyItem('Review Quizlet Check','Make sure you complete the quizlet check before Monday.',rules);
 expect(res).toMatchObject({
  category:'exam',
  flagReason:'Matched keyword rule: quizlet check',
  confidence:'clear'
 });
});

it('taskServiceIntegratesTriageAndOwnerKeywordTraining',()=>{
 const store=new MemoryRecordStore(clock);
 const tasks=new TaskService(store,clock,ids());
 
 // Train owner rule
 tasks.trainCategoryRule('lab checkout','assignment');
 
 const source:SourceItem={
  connectionId:'acc-1',
  id:'msg-1',
  type:'gmail',
  title:'Lab checkout instructions',
  text:'Please finish your lab checkout by 2026-11-28.',
  receivedAt:clock.iso(),
  updatedAt:clock.iso()
 };
 
 const task=tasks.importSource(source);
 expect(task).not.toBeNull();
 expect(task?.category).toBe('assignment');
 expect(task?.flagReason).toContain('Matched keyword rule: lab checkout');
 expect(task?.confidence).toBe('clear');
});
