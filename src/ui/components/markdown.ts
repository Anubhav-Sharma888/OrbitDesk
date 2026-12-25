// Pure DOM-safe markdown helpers for OrbitDesk UI.
// Zero innerHTML; external links strictly limited to HTTPS without embedded userinfo.

function createEl<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls = '',
  text?: string
): HTMLElementTagNameMap[K] {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}

export function safeHttpsUrl(raw?: string): string | undefined {
  if (!raw || typeof raw !== 'string') return undefined;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'https:') return undefined;
    if (parsed.username || parsed.password) return undefined;
    return parsed.href;
  } catch {
    return undefined;
  }
}

export function appendInlineMarkdown(parent: HTMLElement, text: string): void {
  const pattern =
    /(\[([^\]\n]+)\]\(((?:[^()\s]+|\([^()\s]*\))+)\)|`([^`\n]+)`|\*\*([^*\n]+)\*\*|\*(?!\s)([^*\n]+?)(?<!\s)\*)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parent.append(document.createTextNode(text.slice(lastIndex, match.index)));
    }
    if (match[2] !== undefined && match[3] !== undefined) {
      const safeHref = safeHttpsUrl(match[3]);
      if (safeHref) {
        const a = createEl('a', 'md-link', match[2]);
        a.href = safeHref;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        parent.append(a);
      } else {
        parent.append(document.createTextNode(match[2]));
      }
    } else if (match[4] !== undefined) {
      parent.append(createEl('code', 'inline-code', match[4]));
    } else if (match[5] !== undefined) {
      parent.append(createEl('strong', '', match[5]));
    } else if (match[6] !== undefined) {
      parent.append(createEl('em', '', match[6]));
    }
    lastIndex = pattern.lastIndex;
  }
  if (lastIndex < text.length) {
    parent.append(document.createTextNode(text.slice(lastIndex)));
  }
}

export function appendMarkdownContent(parent: HTMLElement, text: string): void {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i += 1;
      continue;
    }
    const headingMatch = /^(#{1,3})\s+(.+)$/.exec(line.trim());
    if (headingMatch) {
      const level = headingMatch[1].length;
      const h = createEl(level === 1 ? 'h3' : 'h4', `md-h${level}`);
      appendInlineMarkdown(h, headingMatch[2].trim());
      parent.append(h);
      i += 1;
      continue;
    }
    if (/^\s*[-*•]\s+/.test(line)) {
      const ul = createEl('ul', 'md-list');
      while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i])) {
        const li = createEl('li');
        appendInlineMarkdown(li, lines[i].replace(/^\s*[-*•]\s+/, ''));
        ul.append(li);
        i += 1;
      }
      parent.append(ul);
      continue;
    }
    if (/^\s*\d+\.\s+/.test(line)) {
      const ol = createEl('ol', 'md-list');
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        const li = createEl('li');
        appendInlineMarkdown(li, lines[i].replace(/^\s*\d+\.\s+/, ''));
        ol.append(li);
        i += 1;
      }
      parent.append(ol);
      continue;
    }
    const p = createEl('p', 'prewrap md-p');
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !/^#{1,3}\s+/.test(lines[i].trim()) &&
      !/^\s*[-*•]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i])
    ) {
      paraLines.push(lines[i]);
      i += 1;
    }
    paraLines.forEach((pl, idx) => {
      if (idx > 0) p.append(document.createElement('br'));
      appendInlineMarkdown(p, pl);
    });
    parent.append(p);
  }
}

export function renderRichText(text: string): HTMLElement {
  const rootDiv = createEl('div', 'rich-text');
  appendMarkdownContent(rootDiv, text);
  return rootDiv;
}
