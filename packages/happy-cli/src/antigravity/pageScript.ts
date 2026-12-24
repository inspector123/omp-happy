/**
 * Script evaluated inside the Antigravity web UI iframe
 * (`antigravity.static.usercontent.goog/web/cli-<version>/`). It installs
 * `window.__agyBridge` once per document and reads the conversation the way a
 * person sees it. Selectors are the UI's own `data-testid` attributes
 * (verified against cli-1.6.1 on 2026-12-20):
 *
 * - `conversation-row-sidebar` rows carry `data-cascade-id` and `data-selected`.
 * - `conversation-view` holds `user-message` (text in `user-message-content`) and
 *   `agent-response` blocks. An agent response is an `H6` label plus one `DIV`
 *   whose children are its segments: the "Worked for" header with the tool steps
 *   (`worked-for-collapsible`), text segments, and task notices (`system-message-row`).
 * - While the agent works, `input-cancel-button` replaces `send-button`.
 * - `load-older-messages-button` is screen-reader only; its aria-label reads
 *   "Load older messages, showing N of M" until everything is loaded.
 */
export const PAGE_SCRIPT = String.raw`
(() => {
  // Bump when this script changes, so a page that has an older copy installed replaces it.
  const VERSION = 7;
  if (window.__agyBridge && window.__agyBridge.version === VERSION) return;

  const md = (root) => {
    const render = (node, depth) => {
      if (node.nodeType === 3) return node.nodeValue.replace(/\s+/g, ' ');
      if (node.nodeType !== 1) return '';
      const el = node;
      const tag = el.tagName;
      if (tag === 'STYLE' || tag === 'SCRIPT' || tag === 'svg' || tag === 'SVG') return '';
      if (el.classList && el.classList.contains('sr-only')) return '';
      if (tag === 'BDI') {
        const text = el.innerText.trim();
        return text ? '\u0060' + text + '\u0060' : '';
      }
      if (tag === 'BUTTON') return '';
      const kids = (d) => [...el.childNodes].map((n) => render(n, d)).join('');
      switch (tag) {
        case 'BR': return '\n';
        case 'HR': return '\n\n---\n\n';
        case 'PRE': {
          const code = el.querySelector('code');
          const lang = ((code && code.className.match(/language-(\S+)/)) || [])[1] || '';
          const fence = '\u0060\u0060\u0060';
          return '\n\n' + fence + lang + '\n' + (code || el).innerText.replace(/\n$/, '') + '\n' + fence + '\n\n';
        }
        case 'CODE': return '\u0060' + el.innerText + '\u0060';
        case 'STRONG': case 'B': { const t = kids(depth).trim(); return t ? '**' + t + '**' : ''; }
        case 'EM': case 'I': { const t = kids(depth).trim(); return t ? '*' + t + '*' : ''; }
        case 'A': {
          const t = kids(depth).trim();
          const href = el.getAttribute('href') || '';
          return /^https?:/.test(href) && t && t !== href ? '[' + t + '](' + href + ')' : t;
        }
        case 'H1': case 'H2': case 'H3': case 'H4': case 'H5': case 'H6':
          return '\n\n' + '#'.repeat(Number(tag[1])) + ' ' + kids(depth).trim() + '\n\n';
        case 'UL': case 'OL': {
          let n = 0;
          const lines = [...el.children].filter((c) => c.tagName === 'LI').map((li) => {
            n += 1;
            const bullet = tag === 'OL' ? n + '. ' : '- ';
            const body = [...li.childNodes].map((c) => render(c, depth + 1)).join('').trim().replace(/\n{2,}/g, '\n');
            return '  '.repeat(depth) + bullet + body;
          });
          return '\n\n' + lines.join('\n') + '\n\n';
        }
        case 'BLOCKQUOTE':
          return '\n\n' + kids(depth).trim().split('\n').map((l) => '> ' + l).join('\n') + '\n\n';
        case 'TABLE': {
          const rows = [...el.querySelectorAll('tr')].map((tr) => [...tr.children].map((c) => c.innerText.trim().replace(/\|/g, '\\|').replace(/\n/g, ' ')));
          if (rows.length === 0) return '';
          const head = '| ' + rows[0].join(' | ') + ' |';
          const sep = '| ' + rows[0].map(() => '---').join(' | ') + ' |';
          const body = rows.slice(1).map((r) => '| ' + r.join(' | ') + ' |');
          return '\n\n' + [head, sep, ...body].join('\n') + '\n\n';
        }
        case 'P': case 'DIV': case 'SECTION': case 'ARTICLE': case 'DETAILS': case 'SUMMARY': case 'LI':
          return '\n\n' + kids(depth) + '\n\n';
        default:
          return kids(depth);
      }
    };
    return render(root, 0)
      .split('\n').map((line) => line.replace(/[ \t]+$/g, '')).join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  };

  const q = (selector) => document.querySelector(selector);

  // The step rows of a turn ("Ran …", "Analyzed …") carry data-step-index, which stays the
  // same for a step across renders. Groups are collapsed unless opened, so snapshot() opens them.
  const stepsIn = (seg) => [...seg.querySelectorAll('[data-step-index]')]
    .filter((row) => !row.querySelector('[data-step-index]'))
    .map((row) => {
      const lines = row.innerText.split('\n').map((s) => s.trim()).filter(Boolean);
      const titled = row.querySelector('[title]');
      return {
        kind: 'step',
        id: row.dataset.stepIndex,
        verb: lines[0] || '',
        text: (titled && titled.getAttribute('title')) || lines.slice(1).join(' '),
      };
    });

  const segments = (response) => {
    const inner = [...response.children].find((c) => c.tagName === 'DIV' && c.dataset.testid !== 'turn-cards-container');
    if (!inner) return [];
    return [...inner.children].flatMap((seg) => {
      if (seg.dataset.testid === 'agent-loading' || seg.querySelector('[data-testid=worked-for-collapsible],[data-testid=agent-loading]')) {
        return [...stepsIn(seg), { kind: 'progress', text: '' }];
      }
      // Task notices render as a clickable row (a button), which md() skips.
      const notice = seg.querySelector('[data-testid=system-message-row]');
      if (notice) {
        const text = notice.innerText.trim();
        return [text ? { kind: 'system', text, id: seg.dataset.stepIndex || '' } : { kind: 'progress', text: '' }];
      }
      const text = md(seg);
      if (!text || text === 'Thinking' || text === 'Agent working') return [{ kind: 'progress', text: '' }];
      return [{ kind: 'agent', text, id: seg.dataset.stepIndex || '' }];
    });
  };

  const center = (el) => {
    if (!el) return null;
    el.scrollIntoView({ block: 'center' });
    const b = el.getBoundingClientRect();
    return [b.x + b.width / 2, b.y + b.height / 2];
  };

  window.__agyBridge = {
    version: VERSION,
    snapshot() {
      const rows = [...document.querySelectorAll('[data-testid=conversation-row-sidebar]')].map((e) => ({
        id: e.dataset.cascadeId || '',
        title: (e.innerText.split('\n')[0] || '').trim(),
        selected: e.dataset.selected === 'true',
      }));
      const view = q('[data-testid=conversation-view]');
      const items = [];
      if (view) {
        for (const b of view.querySelectorAll('[data-testid=worked-for-collapsible][aria-expanded=false],[data-testid=tool-group-collapsible][aria-expanded=false]')) {
          b.click();
        }
        for (const el of view.querySelectorAll('[data-testid=user-message],[data-testid=agent-response]')) {
          if (el.dataset.testid === 'user-message') {
            // User messages are plain text shown with pre-wrap; innerText keeps their line breaks.
            const text = (el.querySelector('[data-testid=user-message-content]') || el).innerText.trim();
            if (text) items.push({ kind: 'user', text });
          } else {
            items.push(...segments(el));
          }
        }
      }
      const older = q('[data-testid=load-older-messages-button]');
      return {
        rows,
        sidebarReady: !!q('[data-testid=conversation-list-sidebar]'),
        running: !!q('[data-testid=input-cancel-button]'),
        // Messages sent while the agent works wait in "Queued Messages" until it finishes.
        queued: [...document.querySelectorAll('[data-testid=queued-messages-list] [data-queued-msg-id]')].map((e) => e.innerText.trim()),
        hasInput: !!q('[aria-label="Message input"]'),
        olderLabel: older ? older.getAttribute('aria-label') || '' : '',
        buttons: [...document.querySelectorAll('button')].map((b) => b.innerText.trim()).filter(Boolean).slice(0, 40),
        items,
        connectionLost: document.body.innerText.includes('Lost connection to the remote instance'),
      };
    },
    loadOlder() {
      const b = q('[data-testid=load-older-messages-button]');
      if (b) b.click();
    },
    rowCenter(id) {
      return center(document.querySelector('[data-cascade-id="' + id + '"]'));
    },
    buttonCenter(text) {
      return center([...document.querySelectorAll('button')].find((b) => b.innerText.trim() === text));
    },
    inputCenter() {
      return center(q('[aria-label="Message input"]'));
    },
    inputText() {
      const el = q('[aria-label="Message input"]');
      return el ? el.innerText : null;
    },
    sendCenter() {
      const b = q('[data-testid=send-button]');
      return b && !b.disabled ? center(b) : null;
    },
    cancelCenter() {
      return center(q('[data-testid=input-cancel-button]'));
    },
    /** "Send now" on the queued message whose lower-cased letters and digits equal loose. */
    queuedSendNowCenter(loose) {
      const item = [...document.querySelectorAll('[data-testid=queued-messages-list] [data-queued-msg-id]')]
        .find((e) => e.innerText.toLowerCase().replace(/[^a-z0-9]+/g, '') === loose);
      if (!item) return null;
      return center([...item.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') || '').startsWith('Send now')));
    },
  };
})()
`;
