import MarkdownIt from 'markdown-it';
import { useEffect, useMemo, useState } from 'react';
import type { MarkdownImages } from '../../markdown-images';

/**
 * Full CommonMark + GFM tables/strikethrough. Raw HTML is escaped (`html: false`), so agent text can't inject
 * markup. Links: web links open in the browser, file links (`file:///…`, `D:\…`, `/…`, `src/x.ts:12`) open in
 * the editor — both through the extension, which checks them.
 */
const md = new MarkdownIt({ html: false, linkify: true, breaks: false });
// markdown-it refuses file: links by default; agents cite files that way. Script URLs stay refused.
md.validateLink = (url) => !/^\s*(javascript|vbscript|data):/i.test(url);
const renderImage = md.renderer.rules.image!;
md.renderer.rules.image = (tokens, index, options, env, renderer) => {
  const token = tokens[index];
  const src = token.attrGet('src') ?? '';
  const local = (env as { images?: MarkdownImages } | undefined)?.images?.[src];
  if (local) {
    token.attrSet('src', local.uri);
    token.attrSet('data-local-file', local.file);
    token.attrSet('role', 'button');
    token.attrSet('tabindex', '0');
    token.attrSet('loading', 'lazy');
  } else {
    // An unresolved local path cannot load in a webview. Keep it usable as a
    // file link instead of rendering a broken image icon. Remote images also
    // remain links; the webview's existing content security policy stays intact.
    const label = renderer.renderInlineAsText(token.children ?? [], options, env) || 'Open image';
    return `<a href="${md.utils.escapeHtml(src)}">${md.utils.escapeHtml(label)}</a>`;
  }
  return renderImage(tokens, index, options, env, renderer);
};

/**
 * An absolute file or folder path written as inline code (`C:\a\b`, `/home/a/b`, `~/a`, `\\server\share`): agents
 * cite paths that way as often as with links, so it is clickable too (the extension opens it only if it exists).
 */
export function looksLikePath(text: string): boolean {
  const s = text.trim();
  if (!s || s.length > 1000 || /[\r\n<>"|?*]/.test(s)) return false;
  return /^[a-z]:[\\/]/i.test(s) || /^\\\\[^\\\s]+\\/.test(s) || /^~?\/[^\s/]+\//.test(s) || /^file:\/\//i.test(s);
}
const renderCode = md.renderer.rules.code_inline!;
md.renderer.rules.code_inline = (tokens, index, options, env, renderer) => {
  const code = renderCode(tokens, index, options, env, renderer);
  const text = tokens[index].content;
  // Not inside a link already (markdown-it renders link_open before the code).
  const inLink = tokens.slice(0, index).reduce((n, t) => n + (t.type === 'link_open' ? 1 : t.type === 'link_close' ? -1 : 0), 0) > 0;
  return looksLikePath(text) && !inLink ? `<a href="${md.utils.escapeHtml(text.trim())}" class="path-link" title="Open">${code}</a>` : code;
};

export function renderMarkdown(text: string, images: MarkdownImages = {}): string {
  return md.render(text, { images });
}
// Every code block gets a copy icon (as in Codex), fenced or indented; it turns into a check once copied.
const COPY_ICON =
  '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 5.5V3.5a1.5 1.5 0 0 0-1.5-1.5H3.5A1.5 1.5 0 0 0 2 3.5V9a1.5 1.5 0 0 0 1.5 1.5h2"/></svg>';
const CHECK_ICON =
  '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M3 8.5l3.2 3L13 4.5"/></svg>';
for (const rule of ['fence', 'code_block'] as const) {
  const render = md.renderer.rules[rule]!;
  md.renderer.rules[rule] = (...args) => `<div class="code-block"><button class="copy-code" type="button" title="Copy" aria-label="Copy">${COPY_ICON}</button>${render(...args)}</div>`;
}

/** Puts text on the clipboard (with the selection-based fallback older webviews need). */
export async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const area = document.createElement('textarea');
    area.value = text;
    document.body.appendChild(area);
    area.select();
    document.execCommand('copy');
    area.remove();
  }
}

/** Copies a code block's text, and says so on its button for a moment. */
async function copyBlock(button: HTMLElement): Promise<void> {
  await copyText(button.parentElement?.querySelector('pre')?.textContent ?? '');
  button.innerHTML = CHECK_ICON;
  button.title = 'Copied';
  button.classList.add('done');
  setTimeout(() => {
    button.innerHTML = COPY_ICON;
    button.title = 'Copy';
    button.classList.remove('done');
  }, 1500);
}

/** A message's copy icon (next to its time, shown on hover); it turns into a check once copied. */
export function CopyButton({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (!done) return;
    const t = setTimeout(() => setDone(false), 1500);
    return () => clearTimeout(t);
  }, [done]);
  return (
    <button
      type="button"
      className={done ? 'copy-msg done' : 'copy-msg'}
      title={done ? 'Copied' : 'Copy'}
      aria-label={done ? 'Copied' : 'Copy message'}
      onClick={() => void copyText(text).then(() => setDone(true))}
      dangerouslySetInnerHTML={{ __html: done ? CHECK_ICON : COPY_ICON }}
    />
  );
}

export function Markdown({ text, onLink, images }: { text: string; onLink?: (url: string) => void; images?: MarkdownImages }) {
  const html = useMemo(() => renderMarkdown(text, images), [text, images]);
  return (
    <div
      className="md"
      dangerouslySetInnerHTML={{ __html: html }}
      onClick={(e) => {
        const copy = (e.target as HTMLElement).closest<HTMLElement>('.copy-code');
        if (copy) return void copyBlock(copy);
        const image = (e.target as HTMLElement).closest<HTMLElement>('img[data-local-file]');
        if (image) { e.preventDefault(); e.stopPropagation(); return onLink?.(image.dataset.localFile!); }
        const a = (e.target as HTMLElement).closest('a');
        if (!a) return;
        e.preventDefault();
        // VS Code also opens anchor clicks at window level, even when default
        // navigation was prevented. Keep our extension handler as the only opener.
        e.stopPropagation();
        const url = a.getAttribute('href') ?? '';
        if (url && !url.startsWith('#')) onLink?.(url);
      }}
      onKeyDown={(e) => {
        const image = (e.target as HTMLElement).closest<HTMLElement>('img[data-local-file]');
        if (image && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); onLink?.(image.dataset.localFile!); }
      }}
    />
  );
}
