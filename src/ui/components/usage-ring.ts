// Pure SVG usage ring, progress bar, and compact chat usage pill builders.
// Zero innerHTML/eval, zero circular imports back to main.ts.

import type { AiCurrency } from '../../shared/contracts.js';
import {
  type AiUsageSummaryLike,
  clampedPct,
  formatCapAmount,
  formatPctLabel,
  formatSpendAmount,
} from './ai-catalog.js';
import { actionButton, add, el, formatCount } from './dom-helpers.js';

export function createUsageRingSvg(
  pct: number,
  size: number,
  strokeWidth: number,
  warn: boolean
): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const clamped = clampedPct(pct);
  const visualPct = clamped === 0 ? 0 : clamped < 5 ? 5 : clamped;
  const r = (size - strokeWidth) / 2;
  const c = 2 * Math.PI * r;
  const offset = c * (1 - visualPct / 100);
  const center = size / 2;

  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', `0 0 ${size} ${size}`);
  svg.setAttribute('fill', 'none');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.setAttribute('class', warn ? 'usage-ring-svg is-warn' : 'usage-ring-svg');

  const track = document.createElementNS(ns, 'circle');
  track.setAttribute('cx', String(center));
  track.setAttribute('cy', String(center));
  track.setAttribute('r', String(r));
  track.setAttribute('stroke', 'var(--border-strong)');
  track.setAttribute('stroke-width', String(strokeWidth));
  svg.append(track);

  const arc = document.createElementNS(ns, 'circle');
  arc.setAttribute('cx', String(center));
  arc.setAttribute('cy', String(center));
  arc.setAttribute('r', String(r));
  arc.setAttribute('stroke', warn ? 'var(--tertiary)' : 'var(--primary)');
  arc.setAttribute('stroke-width', String(strokeWidth));
  arc.setAttribute('stroke-linecap', 'round');
  arc.setAttribute('stroke-dasharray', c.toFixed(3));
  arc.setAttribute('stroke-dashoffset', offset.toFixed(3));
  if (clamped === 0) {
    arc.setAttribute('stroke-opacity', '0');
  }
  arc.setAttribute('transform', `rotate(-90 ${center} ${center})`);
  arc.setAttribute('class', 'usage-ring-arc');
  svg.append(arc);

  return svg;
}

export function buildUsageBar(
  labelText: string,
  valueText: string,
  pct: number,
  barKey: string
): HTMLElement {
  const safePct = clampedPct(pct);
  const isWarn = safePct >= 85;
  const row = el('div', isWarn ? 'usage-bar-row is-warn' : 'usage-bar-row');
  row.dataset.meter = barKey;
  const meta = el('div', 'usage-bar-meta');
  add(meta, el('span', 'usage-bar-label', labelText), el('span', 'usage-bar-value', valueText));
  const track = el('div', 'usage-bar-track');
  track.setAttribute('role', 'progressbar');
  track.setAttribute('aria-label', labelText);
  track.setAttribute('aria-valuemin', '0');
  track.setAttribute('aria-valuemax', '100');
  track.setAttribute('aria-valuenow', String(Math.round(safePct)));
  const fill = el('div', isWarn ? 'usage-bar-fill is-warn' : 'usage-bar-fill');
  fill.style.width = `${safePct}%`;
  if (safePct > 0 && safePct < 1) fill.style.minWidth = '3px';
  track.append(fill);
  add(row, meta, track);
  return row;
}

export function buildChatUsagePill(
  usage: AiUsageSummaryLike,
  onOpenUsage: () => void,
  isBusy: () => boolean
): HTMLButtonElement {
  const dailyPct = clampedPct(usage.dailyRequestPct);
  const ctxPct = clampedPct(usage.contextPct);
  const weeklyPct = usage.weeklyCapEnabled ? clampedPct(usage.weeklySpendPct ?? 0) : 0;
  const ringPct = Math.max(dailyPct, ctxPct, weeklyPct);
  const isWarn = ringPct >= 85 || Boolean(usage.weeklyCapReached);
  const isPayg = usage.activeTier === 'byok_payg';
  const cur: AiCurrency = usage.currency === 'USD' ? 'USD' : 'INR';
  const fx = Number.isFinite(usage.inrPerUsd) && usage.inrPerUsd > 0 ? usage.inrPerUsd : 85;
  const spentLabel = formatSpendAmount(usage.weeklySpendUsd ?? 0, cur, fx);
  const labelText = isPayg
    ? usage.weeklyCapEnabled && usage.weeklyCapAmount !== null && usage.weeklyCapAmount !== undefined
      ? `${spentLabel} / ${formatCapAmount(usage.weeklyCapAmount, cur)} wk`
      : `${spentLabel} wk · ${formatCount(usage.requestsToday)} req`
    : `${formatCount(usage.requestsToday)} / ${formatCount(usage.dailyRequestLimit)} req · Ctx ${formatPctLabel(ctxPct)}`;
  const pill = actionButton(
    '',
    onOpenUsage,
    isBusy,
    isWarn ? 'chat-usage-pill is-warn' : 'chat-usage-pill',
    `AI usage: ${labelText}. Open usage and spending cap settings.`,
    true
  );
  pill.dataset.testid = 'chat-usage-pill';
  pill.dataset.warn = isWarn ? 'true' : 'false';
  const ringWrap = el('span', 'chat-usage-ring');
  ringWrap.append(createUsageRingSvg(ringPct, 20, 2.2, isWarn));
  add(pill, ringWrap, el('span', 'chat-usage-label', labelText));
  return pill;
}
