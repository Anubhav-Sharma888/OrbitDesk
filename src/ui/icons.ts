// Crisp inline SVG icons matching the WorkEnvoy · Haven v3.0 design system.
// Built exclusively via createElementNS (zero innerHTML, zero external requests).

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
  | 'close'
  | 'cap'
  | 'spark'
  | 'book'
  | 'bot'
  | 'key'
  | 'shield'
  | 'wrench'
  | 'copy'
  | 'send'
  | 'chevron'
  | 'folder'
  | 'doc'
  | 'table'
  | 'contacts'
  | 'slides'
  | 'sun'
  | 'moon'
  | 'menu'
  | 'external'
  | 'clock'
  | 'logout'
  | 'server'
  | 'arrowUp'
  | 'arrowDown'
  | 'stop'
  | 'edit'
  | 'trash'
  | 'alert'
  | 'search'
  | 'download';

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
    { d: 'M7.5 5H16.7M7.5 10H16.7M7.5 15H16.7M3.2 5L4.3 6.1L6 4.2M3.2 10L4.3 11.1L6 9.2M3.2 15L4.3 16.1L6 14.2', linecap: 'round', linejoin: 'round' },
  ],
  chat: [
    { d: 'M17.5 10C17.5 13.7 14.5 16.5 10.8 16.5H4.2L6 14.2C4.7 12.9 4 11.5 4 9.8C4 6 7 3.2 10.8 3.2C14.6 3.2 17.5 6.2 17.5 10Z', linejoin: 'round' },
  ],
  replies: [
    { d: 'M3.3 6.2C3.3 5 4.2 4.1 5.4 4.1H14.6C15.8 4.1 16.7 5 16.7 6.2V13.8C16.7 15 15.8 15.9 14.6 15.9H5.4C4.2 15.9 3.3 15 3.3 13.8V6.2Z' },
    { d: 'M4.2 5.9L10 10.1L15.8 5.9', linecap: 'round' },
  ],
  accounts: [
    { d: 'M12.9 6.7C12.9 8.3 11.6 9.6 10 9.6C8.4 9.6 7.1 8.3 7.1 6.7C7.1 5.1 8.4 3.8 10 3.8C11.6 3.8 12.9 5.1 12.9 6.7Z' },
    { d: 'M4.2 16.2C5.4 13.8 7.5 12.5 10 12.5C12.5 12.5 14.6 13.8 15.8 16.2', linecap: 'round' },
  ],
  routing: [
    { d: 'M3.4 5.8H12.5M10 3.4L12.5 5.8L10 8.3M16.6 14.2H7.5M10 11.7L7.5 14.2L10 16.6', linecap: 'round', linejoin: 'round' },
  ],
  activity: [
    { d: 'M2.5 10H5.8L7.9 4.9L11.3 15.1L13.4 10H17.5', linecap: 'round', linejoin: 'round' },
  ],
  settings: [
    { d: 'M3 5H5.2M9.2 5H17M7.2 3A2 2 0 1 0 7.2 7A2 2 0 1 0 7.2 3Z', linecap: 'round' },
    { d: 'M3 10H10.8M14.8 10H17M12.8 8A2 2 0 1 0 12.8 12A2 2 0 1 0 12.8 8Z', linecap: 'round' },
    { d: 'M3 15H6.2M10.2 15H17M8.2 13A2 2 0 1 0 8.2 17A2 2 0 1 0 8.2 13Z', linecap: 'round' },
  ],
  sync: [
    { d: 'M16.6 10A6.6 6.6 0 0 1 5.3 14.6M3.4 10A6.6 6.6 0 0 1 14.7 5.4', linecap: 'round' },
    { d: 'M16.6 5.8V10H12.5M3.4 14.2V10H7.5', linecap: 'round', linejoin: 'round' },
  ],
  bell: [
    { d: 'M5 8.4C5 5.6 7.2 3.3 10 3.3C12.8 3.3 15 5.6 15 8.4C15 11.7 16.3 12.9 16.7 13.3H3.3C3.7 12.9 5 11.7 5 8.4Z', linejoin: 'round' },
    { d: 'M8.3 15.8C8.6 16.8 9.2 17.5 10 17.5C10.8 17.5 11.4 16.8 11.7 15.8', linecap: 'round' },
  ],
  calendar: [
    { d: 'M4.5 4.2H15.5C16.6 4.2 17.5 5.1 17.5 6.2V15.4C17.5 16.5 16.6 17.5 15.5 17.5H4.5C3.4 17.5 2.5 16.5 2.5 15.4V6.2C2.5 5.1 3.4 4.2 4.5 4.2Z' },
    { d: 'M2.5 8.3H17.5M6.7 2.5V5.8M13.3 2.5V5.8', linecap: 'round' },
  ],
  check: [
    { d: 'M4.2 10.4L7.7 13.9L15.8 5.8', strokeWidth: '1.9', linecap: 'round', linejoin: 'round' },
  ],
  restore: [
    { d: 'M3.4 7.5H11.7C14 7.5 15.8 9.3 15.8 11.6C15.8 13.9 14 15.8 11.7 15.8H7.5', linecap: 'round' },
    { d: 'M6.7 4.2L3.4 7.5L6.7 10.8', linecap: 'round', linejoin: 'round' },
  ],
  plus: [
    { d: 'M10 4.1V15.9M4.1 10H15.9', strokeWidth: '2', linecap: 'round' },
  ],
  back: [
    { d: 'M12.5 15L7.5 10L12.5 5', strokeWidth: '1.8', linecap: 'round', linejoin: 'round' },
  ],
  more: [
    { d: 'M5 11.4C5.8 11.4 6.4 10.8 6.4 10C6.4 9.2 5.8 8.6 5 8.6C4.2 8.6 3.6 9.2 3.6 10C3.6 10.8 4.2 11.4 5 11.4Z', fill: true },
    { d: 'M10 11.4C10.8 11.4 11.4 10.8 11.4 10C11.4 9.2 10.8 8.6 10 8.6C9.2 8.6 8.6 9.2 8.6 10C8.6 10.8 9.2 11.4 10 11.4Z', fill: true },
    { d: 'M15 11.4C15.8 11.4 16.4 10.8 16.4 10C16.4 9.2 15.8 8.6 15 8.6C14.2 8.6 13.6 9.2 13.6 10C13.6 10.8 14.2 11.4 15 11.4Z', fill: true },
  ],
  close: [
    { d: 'M5.5 5.5L14.5 14.5M14.5 5.5L5.5 14.5', strokeWidth: '1.7', linecap: 'round' },
  ],
  cap: [
    { d: 'M2.5 8L10 4.2L17.5 8L10 11.8L2.5 8Z', linejoin: 'round' },
    { d: 'M5.5 9.8V13.8C5.5 14.8 7.5 16 10 16C12.5 16 14.5 14.8 14.5 13.8V9.8', linecap: 'round' },
  ],
  spark: [
    { d: 'M10 2.5L11.9 8.1L17.5 10L11.9 11.9L10 17.5L8.1 11.9L2.5 10L8.1 8.1L10 2.5Z', linejoin: 'round' },
  ],
  book: [
    { d: 'M4 4.2C4 3.5 4.6 3 5.3 3H15.5V16.8H5.3C4.6 16.8 4 16.2 4 15.5V4.2Z' },
    { d: 'M7.5 3V16.8M10 7.2H13.2', linecap: 'round' },
  ],
  bot: [
    { d: 'M4.2 8.2C4.2 6.8 5.3 5.8 6.6 5.8H13.4C14.7 5.8 15.8 6.8 15.8 8.2V13.6C15.8 15 14.7 16 13.4 16H6.6C5.3 16 4.2 15 4.2 13.6V8.2Z' },
    { d: 'M10 3.2V5.8M2.5 10.6H4.2M15.8 10.6H17.5M7.8 10.5H7.9M12.1 10.5H12.2M7.8 13.3C8.5 13.8 11.5 13.8 12.2 13.3', linecap: 'round', linejoin: 'round' },
  ],
  key: [
    { d: 'M7.6 14.2A3.6 3.6 0 1 1 10.6 8.3L16.7 8.3V10.6H14.6V12.5H12.5L10.6 11.3', linecap: 'round', linejoin: 'round' },
    { d: 'M6.8 10.6H6.9', strokeWidth: '2.2', linecap: 'round' },
  ],
  shield: [
    { d: 'M10 2.5L16.2 5V9.6C16.2 13.5 13.5 16.3 10 17.5C6.5 16.3 3.8 13.5 3.8 9.6V5L10 2.5Z', linejoin: 'round' },
    { d: 'M7.4 10.1L9.2 11.9L12.9 8.2', strokeWidth: '1.7', linecap: 'round', linejoin: 'round' },
  ],
  wrench: [
    { d: 'M12.9 3.6A3.8 3.8 0 0 0 8.2 8.7L3.5 13.4A1.5 1.5 0 0 0 5.6 15.5L10.3 10.8A3.8 3.8 0 0 0 15.4 6.1L13.2 8.3L11.7 6.8L13.9 4.6Z', linejoin: 'round' },
  ],
  copy: [
    { d: 'M7.5 6.8H14.2C15 6.8 15.8 7.5 15.8 8.3V15.2C15.8 16 15 16.8 14.2 16.8H7.5C6.7 16.8 5.9 16 5.9 15.2V8.3C5.9 7.5 6.7 6.8 7.5 6.8Z' },
    { d: 'M4.2 13.2V5C4.2 4.1 4.9 3.3 5.8 3.3H12.5', linecap: 'round' },
  ],
  send: [
    { d: 'M3.3 9.7L16.7 3.5L13.1 16.5L9.5 11.5L3.3 9.7Z', linejoin: 'round' },
    { d: 'M9.5 11.5L16.7 3.5', linecap: 'round' },
  ],
  chevron: [
    { d: 'M7.5 5.2L12.5 10L7.5 14.8', strokeWidth: '1.8', linecap: 'round', linejoin: 'round' },
  ],
  folder: [
    { d: 'M2.8 6C2.8 5 3.6 4.2 4.6 4.2H8L9.6 6H15.4C16.4 6 17.2 6.8 17.2 7.8V14.2C17.2 15.2 16.4 16 15.4 16H4.6C3.6 16 2.8 15.2 2.8 14.2V6Z', linejoin: 'round' },
  ],
  doc: [
    { d: 'M5.2 2.8H12L15.6 6.4V16C15.6 16.8 15 17.4 14.2 17.4H5.2C4.4 17.4 3.8 16.8 3.8 16V4.2C3.8 3.4 4.4 2.8 5.2 2.8Z', linejoin: 'round' },
    { d: 'M11.6 2.8V6.8H15.6M6.8 10.4H12.6M6.8 13.4H10.8', linecap: 'round', linejoin: 'round' },
  ],
  table: [
    { d: 'M3.2 4.4C3.2 3.6 3.8 3 4.6 3H15.4C16.2 3 16.8 3.6 16.8 4.4V15.6C16.8 16.4 16.2 17 15.4 17H4.6C3.8 17 3.2 16.4 3.2 15.6V4.4Z' },
    { d: 'M3.2 7.6H16.8M3.2 12.2H16.8M8.8 7.6V17', linecap: 'round' },
  ],
  contacts: [
    { d: 'M4.2 3.2H15.8C16.6 3.2 17.2 3.8 17.2 4.6V15.4C17.2 16.2 16.6 16.8 15.8 16.8H4.2C3.4 16.8 2.8 16.2 2.8 15.4V4.6C2.8 3.8 3.4 3.2 4.2 3.2Z' },
    { d: 'M12.2 8.2A2.2 2.2 0 1 1 7.8 8.2A2.2 2.2 0 0 1 12.2 8.2ZM6.4 14.2C7.2 12.6 8.5 11.8 10 11.8C11.5 11.8 12.8 12.6 13.6 14.2', linecap: 'round' },
  ],
  slides: [
    { d: 'M2.8 4.2H17.2V13.4H2.8V4.2Z', linejoin: 'round' },
    { d: 'M10 13.4V16.6M7 16.6H13M6.8 7.6H13.2M6.8 10.4H11', linecap: 'round' },
  ],
  sun: [
    { d: 'M10 6.5A3.5 3.5 0 1 1 10 13.5A3.5 3.5 0 0 1 10 6.5Z' },
    { d: 'M10 2.5V4.2M10 15.8V17.5M2.5 10H4.2M15.8 10H17.5M4.7 4.7L5.9 5.9M14.1 14.1L15.3 15.3M15.3 4.7L14.1 5.9M5.9 14.1L4.7 15.3', linecap: 'round' },
  ],
  moon: [
    { d: 'M15.4 12.1A5.8 5.8 0 0 1 7.9 4.6A6.2 6.2 0 1 0 15.4 12.1Z', linejoin: 'round' },
  ],
  menu: [
    { d: 'M3 5.5H17M3 10H17M3 14.5H17', strokeWidth: '1.8', linecap: 'round' },
  ],
  external: [
    { d: 'M11.5 3.5H16.5V8.5M16.5 3.5L9.5 10.5M14.5 11.2V15.2C14.5 16 13.9 16.6 13.1 16.6H4.8C4 16.6 3.4 16 3.4 15.2V6.9C3.4 6.1 4 5.5 4.8 5.5H8.8', strokeWidth: '1.6', linecap: 'round', linejoin: 'round' },
  ],
  clock: [
    { d: 'M10 2.8A7.2 7.2 0 1 0 10 17.2A7.2 7.2 0 1 0 10 2.8Z' },
    { d: 'M10 6.1V10L12.9 11.8', linecap: 'round', linejoin: 'round' },
  ],
  logout: [
    { d: 'M8 3.5H5C4.2 3.5 3.5 4.2 3.5 5V15C3.5 15.8 4.2 16.5 5 16.5H8', linecap: 'round', linejoin: 'round' },
    { d: 'M12.8 6.5L16.3 10L12.8 13.5M7.5 10H16', linecap: 'round', linejoin: 'round' },
  ],
  server: [
    { d: 'M4.5 3.2H15.5C16.2 3.2 16.8 3.8 16.8 4.5V7.7C16.8 8.4 16.2 9 15.5 9H4.5C3.8 9 3.2 8.4 3.2 7.7V4.5C3.2 3.8 3.8 3.2 4.5 3.2Z' },
    { d: 'M4.5 11H15.5C16.2 11 16.8 11.6 16.8 12.3V15.5C16.8 16.2 16.2 16.8 15.5 16.8H4.5C3.8 16.8 3.2 16.2 3.2 15.5V12.3C3.2 11.6 3.8 11 4.5 11Z' },
    { d: 'M6.2 6.1H6.3M6.2 13.9H6.3', strokeWidth: '2.2', linecap: 'round' },
  ],
  arrowUp: [
    { d: 'M10 15.6V4.4M5.4 9L10 4.4L14.6 9', strokeWidth: '1.9', linecap: 'round', linejoin: 'round' },
  ],
  arrowDown: [
    { d: 'M10 4.4V15.6M5.4 11L10 15.6L14.6 11', strokeWidth: '1.8', linecap: 'round', linejoin: 'round' },
  ],
  stop: [
    { d: 'M6.6 5.6H13.4C13.95 5.6 14.4 6.05 14.4 6.6V13.4C14.4 13.95 13.95 14.4 13.4 14.4H6.6C6.05 14.4 5.6 13.95 5.6 13.4V6.6C5.6 6.05 6.05 5.6 6.6 5.6Z', fill: true },
  ],
  edit: [
    { d: 'M13.6 3.7L16.3 6.4L7.4 15.3L4.2 16L4.9 12.8L13.6 3.7Z', linecap: 'round', linejoin: 'round' },
  ],
  trash: [
    { d: 'M4.2 5.8H15.8M7.8 3.3H12.2M6 5.8V15.2C6 16 6.6 16.6 7.4 16.6H12.6C13.4 16.6 14 16 14 15.2V5.8M8.5 9V13.6M11.5 9V13.6', linecap: 'round', linejoin: 'round' },
  ],
  download: [
    { d: 'M10 3.2V12.2M6.4 8.8L10 12.4L13.6 8.8M3.8 14.5V15.6C3.8 16.2 4.3 16.7 4.9 16.7H15.1C15.7 16.7 16.2 16.2 16.2 15.6V14.5', linecap: 'round', linejoin: 'round' },
  ],
  alert: [
    { d: 'M10 2.8A7.2 7.2 0 1 0 10 17.2A7.2 7.2 0 1 0 10 2.8Z' },
    { d: 'M10 6.5V10.6', strokeWidth: '1.8', linecap: 'round' },
    { d: 'M10 13.5H10.05', strokeWidth: '2.2', linecap: 'round' },
  ],
  search: [
    { d: 'M8.8 3.6A5.2 5.2 0 1 0 8.8 14A5.2 5.2 0 1 0 8.8 3.6Z' },
    { d: 'M12.6 12.6L16.4 16.4', strokeWidth: '1.8', linecap: 'round' },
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
      'stroke-width': spec.strokeWidth ?? '1.6',
    };
    if (spec.linecap) attrs['stroke-linecap'] = spec.linecap;
    if (spec.linejoin) attrs['stroke-linejoin'] = spec.linejoin;
    svg.appendChild(svgEl('path', attrs));
  });
  return svg;
}

export function orbitMark(size = 24): SVGSVGElement {
  const svg = svgEl('svg', {
    width: String(size),
    height: String(size),
    viewBox: '0 0 24 24',
    fill: 'none',
    'aria-hidden': 'true',
    focusable: 'false',
    class: 'orbit-svg',
  });
  svg.appendChild(
    svgEl('circle', {
      cx: '12',
      cy: '12',
      r: '8.25',
      stroke: 'currentColor',
      'stroke-width': '1.6',
      'stroke-opacity': '0.32',
    })
  );
  svg.appendChild(
    svgEl('path', {
      d: 'M12 3.75A8.25 8.25 0 0 1 19.65 15.1',
      stroke: 'currentColor',
      'stroke-width': '2.15',
      'stroke-linecap': 'round',
    })
  );
  svg.appendChild(
    svgEl('circle', {
      cx: '12',
      cy: '12',
      r: '2.75',
      fill: 'currentColor',
    })
  );
  return svg;
}

export function googleMark(size = 18): SVGSVGElement {
  const svg = svgEl('svg', {
    width: String(size),
    height: String(size),
    viewBox: '0 0 24 24',
    fill: 'none',
    'aria-hidden': 'true',
    focusable: 'false',
    class: 'google-mark-svg',
  });
  svg.appendChild(
    svgEl('path', {
      d: 'M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z',
      fill: '#4285F4',
    })
  );
  svg.appendChild(
    svgEl('path', {
      d: 'M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z',
      fill: '#34A853',
    })
  );
  svg.appendChild(
    svgEl('path', {
      d: 'M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z',
      fill: '#FBBC05',
    })
  );
  svg.appendChild(
    svgEl('path', {
      d: 'M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z',
      fill: '#EA4335',
    })
  );
  return svg;
}

export function momentumRing(percent: number, size = 84): SVGSVGElement {
  const clamped = Math.max(0, Math.min(100, Math.round(percent)));
  const visualPct = clamped === 0 ? 0 : clamped < 5 ? 5 : clamped;
  const r = 34;
  const c = 2 * Math.PI * r;
  const offset = c * (1 - visualPct / 100);
  const svg = svgEl('svg', {
    width: String(size),
    height: String(size),
    viewBox: '0 0 84 84',
    fill: 'none',
    'aria-hidden': 'true',
    class: 'momentum-ring-svg',
  });
  svg.appendChild(svgEl('circle', { cx: '42', cy: '42', r: String(r), stroke: 'var(--border)', 'stroke-width': '6' }));
  const arcAttrs: Record<string, string> = {
    cx: '42',
    cy: '42',
    r: String(r),
    stroke: 'var(--primary)',
    'stroke-width': '6',
    'stroke-linecap': 'round',
    'stroke-dasharray': String(c),
    'stroke-dashoffset': String(offset),
    transform: 'rotate(-90 42 42)',
    class: 'momentum-arc',
  };
  if (clamped === 0) arcAttrs['stroke-opacity'] = '0';
  svg.appendChild(svgEl('circle', arcAttrs));
  return svg;
}
