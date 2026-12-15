// Crisp inline SVG icons exported directly from the OrbitDesk Figma Foundations
// page (01 · Foundations & Components). Built via createElementNS so zero
// innerHTML is used and zero external network requests are made.

const SVG_NS = 'http://www.w3.org/2000/svg';

export type IconName =
  | 'dashboard'
  | 'tasks'
  | 'chat'
  | 'replies'
  | 'accounts'
  | 'routing'
  | 'activity'
  | 'settings'
  | 'sync'
  | 'bell'
  | 'calendar'
  | 'check'
  | 'restore'
  | 'plus'
  | 'back'
  | 'more'
  | 'close';

interface PathSpec {
  d: string;
  strokeWidth?: string;
  linecap?: 'round';
  linejoin?: 'round';
  fill?: boolean;
}

const ICON_PATHS: Record<IconName, PathSpec[]> = {
  dashboard: [
    { d: 'M3.75 2.5H7.08333C7.77369 2.5 8.33333 3.05964 8.33333 3.75V7.08333C8.33333 7.77369 7.77369 8.33333 7.08333 8.33333H3.75C3.05964 8.33333 2.5 7.77369 2.5 7.08333V3.75C2.5 3.05964 3.05964 2.5 3.75 2.5Z' },
    { d: 'M12.9167 2.5H16.25C16.9404 2.5 17.5 3.05964 17.5 3.75V7.08333C17.5 7.77369 16.9404 8.33333 16.25 8.33333H12.9167C12.2263 8.33333 11.6667 7.77369 11.6667 7.08333V3.75C11.6667 3.05964 12.2263 2.5 12.9167 2.5Z' },
    { d: 'M3.75 11.6667H7.08333C7.77369 11.6667 8.33333 12.2263 8.33333 12.9167V16.25C8.33333 16.9404 7.77369 17.5 7.08333 17.5H3.75C3.05964 17.5 2.5 16.9404 2.5 16.25V12.9167C2.5 12.2263 3.05964 11.6667 3.75 11.6667Z' },
    { d: 'M12.9167 11.6667H16.25C16.9404 11.6667 17.5 12.2263 17.5 12.9167V16.25C17.5 16.9404 16.9404 17.5 16.25 17.5H12.9167C12.2263 17.5 11.6667 16.9404 11.6667 16.25V12.9167C11.6667 12.2263 12.2263 11.6667 12.9167 11.6667Z' },
  ],
  tasks: [
    { d: 'M7.49999 4.99998H16.6667M7.49999 9.99998H16.6667M7.49999 15H16.6667M3.33333 4.99998L4.33333 5.99998L5.83333 4.33331M3.33333 9.99998L4.33333 11L5.83333 9.33331M3.33333 15L4.33333 16L5.83333 14.3333', linecap: 'round', linejoin: 'round' },
  ],
  chat: [
    { d: 'M17.5 9.99998C17.5 11.7681 16.7976 13.4638 15.5474 14.714C14.2971 15.9643 12.6014 16.6667 10.8333 16.6667H4.16667L6 14.25C5.24198 13.4492 4.69444 12.4728 4.40642 11.4084C4.1184 10.344 4.0989 9.22477 4.34967 8.15098C4.60044 7.07718 5.11365 6.08236 5.84332 5.25562C6.57299 4.42888 7.49634 3.79605 8.53065 3.4138C9.56497 3.03155 10.6779 2.91183 11.7699 3.06537C12.8618 3.2189 13.8987 3.64089 14.7875 4.29354C15.6763 4.94618 16.3893 5.80911 16.8627 6.805C17.3361 7.8009 17.5551 8.89867 17.5 9.99998Z', linejoin: 'round' },
  ],
  replies: [
    { d: 'M3.33333 6.25002C3.33333 5.69749 3.55282 5.16758 3.94352 4.77688C4.33422 4.38618 4.86413 4.16669 5.41666 4.16669H14.5833C15.1359 4.16669 15.6658 4.38618 16.0565 4.77688C16.4472 5.16758 16.6667 5.69749 16.6667 6.25002V13.75C16.6667 14.3026 16.4472 14.8325 16.0565 15.2232C15.6658 15.6139 15.1359 15.8334 14.5833 15.8334H5.41666C4.86413 15.8334 4.33422 15.6139 3.94352 15.2232C3.55282 14.8325 3.33333 14.3026 3.33333 13.75V6.25002Z' },
    { d: 'M4.16667 5.83331L10 9.99998L15.8333 5.83331', linecap: 'round' },
  ],
  accounts: [
    { d: 'M12.9167 6.66667C12.9167 8.2775 11.6108 9.58333 10 9.58333C8.38918 9.58333 7.08334 8.2775 7.08334 6.66667C7.08334 5.05584 8.38918 3.75 10 3.75C11.6108 3.75 12.9167 5.05584 12.9167 6.66667Z' },
    { d: 'M4.16666 16.25C5.41666 13.75 7.49999 12.5 9.99999 12.5C12.5 12.5 14.5833 13.75 15.8333 16.25', linecap: 'round' },
  ],
  routing: [
    { d: 'M3.33334 5.83331H12.5M10 8.33331L12.5 5.83331L10 3.33331M16.6667 14.1666H7.50001M10 16.6666L7.50001 14.1666L10 11.6666', linecap: 'round', linejoin: 'round' },
  ],
  activity: [
    { d: 'M2.5 10H5.83333L7.91667 5L11.25 15L13.3333 10H17.5', linecap: 'round', linejoin: 'round' },
  ],
  settings: [
    { d: 'M12.5 10C12.5 11.3807 11.3807 12.5 10 12.5C8.61929 12.5 7.5 11.3807 7.5 10C7.5 8.61929 8.61929 7.5 10 7.5C11.3807 7.5 12.5 8.61929 12.5 10Z' },
    { d: 'M10 2.5V4.58333M10 15.4167V17.5M3.5 6.25L5.33333 7.33333M14.6667 12.6667L16.5 13.75M3.5 13.75L5.33333 12.6667M14.6667 7.33333L16.5 6.25', linecap: 'round' },
  ],
  sync: [
    { d: 'M16.6667 10C16.6645 11.322 16.2693 12.6134 15.5314 13.7102C14.7935 14.807 13.7461 15.6597 12.5225 16.1599C11.2988 16.6601 9.95408 16.7852 8.65915 16.5193C7.36423 16.2534 6.17758 15.6086 5.25001 14.6667M3.33334 10C3.33555 8.67807 3.73072 7.38663 4.46863 6.28981C5.20654 5.19299 6.25387 4.3403 7.47754 3.84012C8.7012 3.33994 10.0459 3.21484 11.3409 3.48072C12.6358 3.7466 13.8224 4.39146 14.75 5.33335', linecap: 'round' },
    { d: 'M16.6667 5.83331V9.99998H12.5M3.33334 14.1666V9.99998H7.50001', linecap: 'round', linejoin: 'round' },
  ],
  bell: [
    { d: 'M5.00001 8.33331C5.00001 7.00723 5.52679 5.73546 6.46448 4.79778C7.40216 3.8601 8.67393 3.33331 10 3.33331C11.3261 3.33331 12.5979 3.8601 13.5355 4.79778C14.4732 5.73546 15 7.00723 15 8.33331C15 11.6666 16.25 12.9166 16.6667 13.3333H3.33334C3.75001 12.9166 5.00001 11.6666 5.00001 8.33331Z', linejoin: 'round' },
    { d: 'M8.33334 15.8333C8.33334 16.2753 8.50894 16.6993 8.8215 17.0118C9.13406 17.3244 9.55798 17.5 10 17.5C10.442 17.5 10.866 17.3244 11.1785 17.0118C11.4911 16.6993 11.6667 16.2753 11.6667 15.8333', linecap: 'round' },
  ],
  calendar: [
    { d: 'M4.58333 4.16669H15.4167C16.5673 4.16669 17.5 5.09943 17.5 6.25002V15.4167C17.5 16.5673 16.5673 17.5 15.4167 17.5H4.58333C3.43274 17.5 2.5 16.5673 2.5 15.4167V6.25002C2.5 5.09943 3.43274 4.16669 4.58333 4.16669Z' },
    { d: 'M2.5 8.33333H17.5M6.66667 2.5V5.83333M13.3333 2.5V5.83333', linecap: 'round' },
  ],
  check: [
    { d: 'M4.16669 10.4166L7.66669 13.9166L15.8334 5.83331', strokeWidth: '1.7', linecap: 'round', linejoin: 'round' },
  ],
  restore: [
    { d: 'M3.33331 7.5H11.6666C12.7717 7.5 13.8315 7.93899 14.6129 8.72039C15.3943 9.50179 15.8333 10.5616 15.8333 11.6667C15.8333 12.7717 15.3943 13.8315 14.6129 14.6129C13.8315 15.3943 12.7717 15.8333 11.6666 15.8333H7.49998', linecap: 'round' },
    { d: 'M6.66665 4.16669L3.33331 7.50002L6.66665 10.8334', linecap: 'round', linejoin: 'round' },
  ],
  plus: [
    { d: 'M10 4.16669V15.8334M4.16669 10H15.8334', strokeWidth: '1.85', linecap: 'round' },
  ],
  back: [
    { d: 'M12.5 15L7.5 10L12.5 5', strokeWidth: '1.7', linecap: 'round', linejoin: 'round' },
  ],
  more: [
    { d: 'M5.00002 11.3334C5.7364 11.3334 6.33335 10.7364 6.33335 10C6.33335 9.26364 5.7364 8.66669 5.00002 8.66669C4.26364 8.66669 3.66669 9.26364 3.66669 10C3.66669 10.7364 4.26364 11.3334 5.00002 11.3334Z', fill: true },
    { d: 'M10 11.3334C10.7364 11.3334 11.3334 10.7364 11.3334 10C11.3334 9.26364 10.7364 8.66669 10 8.66669C9.26364 8.66669 8.66669 9.26364 8.66669 10C8.66669 10.7364 9.26364 11.3334 10 11.3334Z', fill: true },
    { d: 'M15 11.3334C15.7364 11.3334 16.3334 10.7364 16.3334 10C16.3334 9.26364 15.7364 8.66669 15 8.66669C14.2636 8.66669 13.6667 9.26364 13.6667 10C13.6667 10.7364 14.2636 11.3334 15 11.3334Z', fill: true },
  ],
  close: [
    { d: 'M5.5 5.5L14.5 14.5M14.5 5.5L5.5 14.5', strokeWidth: '1.65', linecap: 'round' },
  ],
};

function svgEl<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string>): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG_NS, tag);
  Object.keys(attrs).forEach(key => node.setAttribute(key, attrs[key]));
  return node;
}

export function icon(name: IconName, size = 18, cls = ''): SVGSVGElement {
  const svg = svgEl('svg', {
    width: String(size),
    height: String(size),
    viewBox: '0 0 20 20',
    fill: 'none',
    'aria-hidden': 'true',
    focusable: 'false',
  });
  if (cls) svg.setAttribute('class', cls);
  ICON_PATHS[name].forEach(spec => {
    if (spec.fill) {
      svg.appendChild(svgEl('path', { d: spec.d, fill: 'currentColor' }));
      return;
    }
    const attrs: Record<string, string> = {
      d: spec.d,
      stroke: 'currentColor',
      'stroke-width': spec.strokeWidth ?? '1.5',
    };
    if (spec.linecap) attrs['stroke-linecap'] = spec.linecap;
    if (spec.linejoin) attrs['stroke-linejoin'] = spec.linejoin;
    svg.appendChild(svgEl('path', attrs));
  });
  return svg;
}

export function orbitMark(size = 28): SVGSVGElement {
  const svg = svgEl('svg', {
    width: String(size),
    height: String(size),
    viewBox: '0 0 32 32',
    fill: 'none',
    'aria-hidden': 'true',
    focusable: 'false',
    class: 'orbit-svg',
  });
  svg.appendChild(svgEl('path', {
    d: 'M26 16C26 21.5228 21.5228 26 16 26C10.4772 26 6 21.5228 6 16C6 10.4772 10.4772 6 16 6C21.5228 6 26 10.4772 26 16Z',
    stroke: '#7EDBC6',
    'stroke-width': '2',
  }));
  svg.appendChild(svgEl('path', {
    d: 'M28.5574 8.75002C30.0761 11.3806 25.6852 16.7591 18.75 20.7632C11.8148 24.7672 4.96141 25.8806 3.44263 23.25C1.92384 20.6194 6.31475 15.2409 13.25 11.2369C20.1852 7.23281 27.0386 6.11941 28.5574 8.75002Z',
    stroke: '#7EDBC6',
    'stroke-width': '1.3',
    'stroke-opacity': '0.8',
  }));
  svg.appendChild(svgEl('path', {
    d: 'M25.5 13.7C27.2673 13.7 28.7 12.2673 28.7 10.5C28.7 8.73268 27.2673 7.29999 25.5 7.29999C23.7327 7.29999 22.3 8.73268 22.3 10.5C22.3 12.2673 23.7327 13.7 25.5 13.7Z',
    fill: '#7EDBC6',
  }));
  return svg;
}

export function heroOrbitGraphic(): SVGSVGElement {
  const svg = svgEl('svg', {
    width: '180',
    height: '132',
    viewBox: '0 0 180 132',
    fill: 'none',
    'aria-hidden': 'true',
    focusable: 'false',
    class: 'hero-orbit-svg',
  });
  svg.appendChild(svgEl('circle', { cx: '90', cy: '66', r: '58', stroke: '#7EDBC6', 'stroke-opacity': '0.09', 'stroke-width': '1' }));
  svg.appendChild(svgEl('circle', { cx: '90', cy: '66', r: '42', stroke: '#7EDBC6', 'stroke-opacity': '0.28', 'stroke-width': '1.2' }));
  svg.appendChild(svgEl('ellipse', {
    cx: '90',
    cy: '66',
    rx: '68',
    ry: '24',
    transform: 'rotate(-26 90 66)',
    stroke: '#7EDBC6',
    'stroke-opacity': '0.48',
    'stroke-width': '1.2',
  }));
  svg.appendChild(svgEl('circle', { cx: '132', cy: '44', r: '6', fill: '#7EDBC6' }));
  svg.appendChild(svgEl('circle', { cx: '132', cy: '44', r: '10', fill: '#7EDBC6', 'fill-opacity': '0.16' }));
  svg.appendChild(svgEl('circle', { cx: '52', cy: '84', r: '4', fill: '#91BAFA' }));
  return svg;
}
