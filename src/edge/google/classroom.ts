import { safeHttpsLink } from '../../providers/google-calendar.js';
import { AppError, type Clock, type SourceItem } from '../../shared/contracts.js';
import { providerId, sourceConnectionId } from '../../tasks/correlate.js';
import { classroomDue } from '../../tasks/deadlines.js';
import { asObject, defaultClock, googleGetJson, runBounded } from './http.js';

// Strictly read-only Google Classroom sync (GET only; never mutates coursework or submissions).
export async function syncClassroomAsync(options: {
 connectionId: string;
 accessToken: string;
 maxCourses?: number;
 maxCourseworkPerCourse?: number;
 maxPages?: number;
 concurrency?: number;
 clock?: Clock;
 fetchImpl?: typeof fetch;
}): Promise<{ items: (SourceItem & { submissionError?: boolean })[] }> {
 sourceConnectionId(options.connectionId);
 const clock = options.clock ?? defaultClock;
 const maxCourses = Math.max(1, Math.min(Math.floor(options.maxCourses ?? 20), 50));
 const maxWork = Math.max(1, Math.min(Math.floor(options.maxCourseworkPerCourse ?? 20), 100));
 const maxPages = Math.max(1, Math.min(Math.floor(options.maxPages ?? 5), 10));
 const concurrency = options.concurrency ?? 6;

 const seenCourses = new Set<string>();
 const courseIds: string[] = [];
 let coursePageToken: string | undefined;
 for (let page = 0; page < maxPages && courseIds.length < maxCourses; page++) {
  const remaining = maxCourses - courseIds.length;
  const pageSize = Math.max(1, Math.min(remaining, 100));
  const coursesUrl =
   `https://classroom.googleapis.com/v1/courses?studentId=me&courseStates=ACTIVE&pageSize=${pageSize}` +
   (coursePageToken ? `&pageToken=${encodeURIComponent(coursePageToken)}` : '');
  const coursesData = await googleGetJson(
   coursesUrl,
   options.accessToken,
   'classroom.googleapis.com',
   options.fetchImpl
  );
  const rawCourses = Array.isArray(coursesData.courses) ? coursesData.courses : [];
  for (const raw of rawCourses) {
   if (courseIds.length >= maxCourses) break;
   const c = asObject(raw);
   if (c.courseState !== undefined && c.courseState !== 'ACTIVE') continue;
   const cid = providerId(String(c.id ?? ''));
   if (!seenCourses.has(cid)) {
    seenCourses.add(cid);
    courseIds.push(cid);
   }
  }
  const next = typeof coursesData.nextPageToken === 'string' && coursesData.nextPageToken ? coursesData.nextPageToken : undefined;
  if (!next || next === coursePageToken) break;
  coursePageToken = next;
 }

 const perCourseItems = await runBounded(courseIds, concurrency, async courseId => {
  const published: Record<string, unknown>[] = [];
  const seenWork = new Set<string>();
  let workPageToken: string | undefined;
  for (let page = 0; page < maxPages && published.length < maxWork; page++) {
   const remaining = maxWork - published.length;
   const pageSize = Math.max(1, Math.min(remaining, 100));
   const workUrl =
    `https://classroom.googleapis.com/v1/courses/${courseId}/courseWork?courseWorkStates=PUBLISHED&pageSize=${pageSize}` +
    (workPageToken ? `&pageToken=${encodeURIComponent(workPageToken)}` : '');
   const workData = await googleGetJson(
    workUrl,
    options.accessToken,
    'classroom.googleapis.com',
    options.fetchImpl
   );
   const rawWork = Array.isArray(workData.courseWork) ? workData.courseWork : [];
   for (const raw of rawWork) {
    if (published.length >= maxWork) break;
    const w = asObject(raw);
    if (w.state !== 'PUBLISHED') continue;
    const wid = providerId(String(w.id ?? ''));
    if (!seenWork.has(wid)) {
     seenWork.add(wid);
     published.push(w);
    }
   }
   const next = typeof workData.nextPageToken === 'string' && workData.nextPageToken ? workData.nextPageToken : undefined;
   if (!next || next === workPageToken) break;
   workPageToken = next;
  }

   // Batch-fetch all student submissions for the course in ONE subrequest (instead of N)
   // so Cloudflare Workers stays well inside its free-tier 50-subrequest limit.
   const submissionByWorkId = new Map<string, string>();
   let submissionError = false;
   if (published.length > 0) {
    try {
     const subData = await googleGetJson(
      `https://classroom.googleapis.com/v1/courses/${courseId}/courseWork/-/studentSubmissions?userId=me&pageSize=100`,
      options.accessToken,
      'classroom.googleapis.com',
      options.fetchImpl
     );
     const subs = Array.isArray(subData.studentSubmissions) ? subData.studentSubmissions : [];
     for (const s of subs) {
      const sub = asObject(s);
      const cwId = typeof sub.courseWorkId === 'string' ? sub.courseWorkId : '';
      if (
       cwId &&
       typeof sub.state === 'string' &&
       ['NEW', 'CREATED', 'TURNED_IN', 'RETURNED', 'RECLAIMED_BY_STUDENT'].includes(sub.state)
      ) {
       submissionByWorkId.set(cwId, sub.state);
      }
     }
    } catch (error) {
     if (error instanceof AppError && error.code === 'REAUTH_REQUIRED') throw error;
     submissionError = true;
    }
   }

   return published.map(w => {
    const id = providerId(String(w.id ?? ''));
    if (w.courseId !== undefined && w.courseId !== courseId) {
     throw new AppError('INVALID_PROVIDER_RESPONSE', 'Classroom returned coursework from another course');
    }
    if (typeof w.title !== 'string' || !w.title) {
     throw new AppError('INVALID_PROVIDER_RESPONSE', 'Classroom returned coursework without a title');
    }
    const stamp = (v: unknown) =>
     typeof v === 'string' && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : clock.iso();
    const submissionState = submissionByWorkId.get(id);
    return {
     connectionId: options.connectionId,
     id,
     type: 'classroom' as const,
     courseId,
     courseworkId: id,
     title: w.title.slice(0, 3000),
     text: typeof w.description === 'string' ? w.description.slice(0, 16000) : '',
     officialDue: classroomDue(w.dueDate, w.dueTime),
     receivedAt: stamp(w.creationTime),
     updatedAt: stamp(w.updateTime),
     ...(typeof w.alternateLink === 'string' ? { url: w.alternateLink.slice(0, 2000) } : {}),
     ...(submissionState ? { submissionState } : {}),
     ...(submissionError ? { submissionError: true } : {})
    };
   });
 });

 return { items: perCourseItems.flat() };
}

export interface ClassroomMaterial {
 kind: 'driveFile' | 'link' | 'form' | 'youtubeVideo';
 title: string;
 url?: string;
 id?: string;
}

export interface LiveClassroomItem {
 connectionId: string;
 courseId: string;
 courseName: string;
 courseworkId: string;
 title: string;
 description: string;
 due?: { kind: 'unknown' } | { kind: 'date'; date: string } | { kind: 'instant'; at: string; zone: string };
 materials: ClassroomMaterial[];
 submissionState?: 'NEW' | 'CREATED' | 'TURNED_IN' | 'RETURNED' | 'RECLAIMED_BY_STUDENT';
 late?: boolean;
 url: string;
}

const CLASSROOM_SUBMISSION_STATES = new Set<
 'NEW' | 'CREATED' | 'TURNED_IN' | 'RETURNED' | 'RECLAIMED_BY_STUDENT'
>(['NEW', 'CREATED', 'TURNED_IN', 'RETURNED', 'RECLAIMED_BY_STUDENT']);

function extractClassroomMaterials(raw: unknown): ClassroomMaterial[] {
 if (!Array.isArray(raw)) return [];
 const out: ClassroomMaterial[] = [];
 for (const entry of raw.slice(0, 50)) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
  const item = entry as Record<string, unknown>;
  if (item.driveFile && typeof item.driveFile === 'object' && !Array.isArray(item.driveFile)) {
   const shared = item.driveFile as Record<string, unknown>;
   const file =
    shared.driveFile && typeof shared.driveFile === 'object' && !Array.isArray(shared.driveFile)
     ? (shared.driveFile as Record<string, unknown>)
     : undefined;
   if (!file) continue;
   const url = safeHttpsLink(file.alternateLink);
   const id = typeof file.id === 'string' && file.id ? file.id.slice(0, 500) : undefined;
   const title = typeof file.title === 'string' && file.title.trim() ? file.title.trim().slice(0, 500) : 'Drive file';
   out.push({ kind: 'driveFile', title, ...(id ? { id } : {}), ...(url ? { url } : {}) });
  } else if (item.link && typeof item.link === 'object' && !Array.isArray(item.link)) {
   const link = item.link as Record<string, unknown>;
   const url = safeHttpsLink(link.url);
   const title = typeof link.title === 'string' && link.title.trim() ? link.title.trim().slice(0, 500) : url ?? 'Link';
   out.push({ kind: 'link', title, ...(url ? { url } : {}) });
  } else if (item.form && typeof item.form === 'object' && !Array.isArray(item.form)) {
   const form = item.form as Record<string, unknown>;
   const url = safeHttpsLink(form.formUrl);
   const title = typeof form.title === 'string' && form.title.trim() ? form.title.trim().slice(0, 500) : 'Form';
   out.push({ kind: 'form', title, ...(url ? { url } : {}) });
  } else if (item.youtubeVideo && typeof item.youtubeVideo === 'object' && !Array.isArray(item.youtubeVideo)) {
   const video = item.youtubeVideo as Record<string, unknown>;
   const url = safeHttpsLink(video.alternateLink);
   const id = typeof video.id === 'string' && video.id ? video.id.slice(0, 500) : undefined;
   const title =
    typeof video.title === 'string' && video.title.trim() ? video.title.trim().slice(0, 500) : 'YouTube video';
   out.push({ kind: 'youtubeVideo', title, ...(id ? { id } : {}), ...(url ? { url } : {}) });
  }
 }
 return out;
}

// Strictly read-only full-context Classroom query (GET only; never mutates coursework or submissions).
export async function listClassroomLiveAsync(options: {
 accessToken: string;
 connectionId: string;
 maxCourses?: number;
 maxCourseworkPerCourse?: number;
 courseQuery?: string;
 fetchImpl?: typeof fetch;
}): Promise<LiveClassroomItem[]> {
 sourceConnectionId(options.connectionId);
 const maxCourses = Math.max(1, Math.min(Math.floor(Number.isFinite(options.maxCourses) ? options.maxCourses! : 10), 25));
 const maxWork = Math.max(1, Math.min(Math.floor(Number.isFinite(options.maxCourseworkPerCourse) ? options.maxCourseworkPerCourse! : 15), 50));
 const courseQuery = options.courseQuery?.trim().toLowerCase() ?? '';
 const maxPages = 3;

 const seenCourses = new Set<string>();
 const courses: { id: string; name: string }[] = [];
 let coursePageToken: string | undefined;
 for (let page = 0; page < maxPages && courses.length < maxCourses; page++) {
  const pageSize = courseQuery ? 100 : Math.max(1, Math.min(maxCourses - courses.length, 100));
  const coursesUrl =
   `https://classroom.googleapis.com/v1/courses?studentId=me&courseStates=ACTIVE&pageSize=${pageSize}` +
   (coursePageToken ? `&pageToken=${encodeURIComponent(coursePageToken)}` : '');
  const coursesData = await googleGetJson(
   coursesUrl,
   options.accessToken,
   'classroom.googleapis.com',
   options.fetchImpl
  );
  const rawCourses = Array.isArray(coursesData.courses) ? coursesData.courses : [];
  for (const raw of rawCourses) {
   if (courses.length >= maxCourses) break;
   const c = asObject(raw);
   if (c.courseState !== undefined && c.courseState !== 'ACTIVE') continue;
   const cid = providerId(String(c.id ?? ''));
   if (seenCourses.has(cid)) continue;
   const courseName = typeof c.name === 'string' && c.name.trim() ? c.name.trim().slice(0, 500) : cid;
   if (courseQuery && !courseName.toLowerCase().includes(courseQuery)) continue;
   seenCourses.add(cid);
   courses.push({ id: cid, name: courseName });
  }
  const next =
   typeof coursesData.nextPageToken === 'string' && coursesData.nextPageToken
    ? coursesData.nextPageToken
    : undefined;
  if (!next || next === coursePageToken) break;
  coursePageToken = next;
 }

 const perCourse = await runBounded(courses, 4, async course => {
  const published: Record<string, unknown>[] = [];
  const seenWork = new Set<string>();
  let workPageToken: string | undefined;
  for (let page = 0; page < maxPages && published.length < maxWork; page++) {
   const pageSize = Math.max(1, Math.min(maxWork - published.length, 100));
   const workUrl =
    `https://classroom.googleapis.com/v1/courses/${course.id}/courseWork?courseWorkStates=PUBLISHED&pageSize=${pageSize}` +
    (workPageToken ? `&pageToken=${encodeURIComponent(workPageToken)}` : '');
   const workData = await googleGetJson(
    workUrl,
    options.accessToken,
    'classroom.googleapis.com',
    options.fetchImpl
   );
   const rawWork = Array.isArray(workData.courseWork) ? workData.courseWork : [];
   for (const raw of rawWork) {
    if (published.length >= maxWork) break;
    const w = asObject(raw);
    if (w.state !== 'PUBLISHED') continue;
    const wid = providerId(String(w.id ?? ''));
    if (!seenWork.has(wid)) {
     seenWork.add(wid);
     published.push(w);
    }
   }
   const next =
    typeof workData.nextPageToken === 'string' && workData.nextPageToken
     ? workData.nextPageToken
     : undefined;
   if (!next || next === workPageToken) break;
   workPageToken = next;
  }

  const submissionByWorkId = new Map<
   string,
   { state?: LiveClassroomItem['submissionState']; late?: boolean }
  >();
  if (published.length > 0) {
   try {
    const subData = await googleGetJson(
     `https://classroom.googleapis.com/v1/courses/${course.id}/courseWork/-/studentSubmissions?userId=me&pageSize=100`,
     options.accessToken,
     'classroom.googleapis.com',
     options.fetchImpl
    );
    const subs = Array.isArray(subData.studentSubmissions) ? subData.studentSubmissions : [];
    for (const rawSub of subs) {
     const sub = asObject(rawSub);
     const cwId = typeof sub.courseWorkId === 'string' ? sub.courseWorkId : '';
     if (!cwId) continue;
     const stateRaw = typeof sub.state === 'string' ? sub.state : undefined;
     const state =
      stateRaw &&
      CLASSROOM_SUBMISSION_STATES.has(stateRaw as NonNullable<LiveClassroomItem['submissionState']>)
       ? (stateRaw as NonNullable<LiveClassroomItem['submissionState']>)
       : undefined;
     const late = typeof sub.late === 'boolean' ? sub.late : undefined;
     if (state !== undefined || late !== undefined) {
      submissionByWorkId.set(cwId, {
       ...(state !== undefined ? { state } : {}),
       ...(late !== undefined ? { late } : {})
      });
     }
    }
   } catch (error) {
    if (error instanceof AppError && (error.code === 'REAUTH_REQUIRED' || error.code === 'AGENT_BUDGET_REACHED')) {
     throw error;
    }
   }
  }

  return published.map((w): LiveClassroomItem => {
   const id = providerId(String(w.id ?? ''));
   if (w.courseId !== undefined && w.courseId !== course.id) {
    throw new AppError('INVALID_PROVIDER_RESPONSE', 'Classroom returned coursework from another course');
   }
   if (typeof w.title !== 'string' || !w.title) {
    throw new AppError('INVALID_PROVIDER_RESPONSE', 'Classroom returned coursework without a title');
   }
   const submission = submissionByWorkId.get(id);
   return {
    connectionId: options.connectionId,
    courseId: course.id,
    courseName: course.name,
    courseworkId: id,
    title: w.title.slice(0, 3000),
    description: typeof w.description === 'string' ? w.description.slice(0, 8000) : '',
    due: classroomDue(w.dueDate, w.dueTime),
    materials: extractClassroomMaterials(w.materials),
    ...(submission?.state ? { submissionState: submission.state } : {}),
    ...(submission?.late !== undefined ? { late: submission.late } : {}),
    url: safeHttpsLink(w.alternateLink) ?? ''
   };
  });
 });

 return perCourse.flat();
}
