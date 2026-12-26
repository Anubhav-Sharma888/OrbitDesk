// Domain-decomposed Google & AI edge clients — barrel re-export preserving full public API.
export {
 buildGoogleAuthUrl,
 edgeOutboundUrlAllowed,
 exchangeGoogleCode,
 fetchGoogleIdentity,
 refreshGoogleToken,
 revokeGoogleTokenAsync
} from './google/http.js';
export * from './google/gmail.js';
export * from './google/classroom.js';
export * from './google/calendar.js';
export * from './google/ai.js';
export * from './google/workspace.js';
