'use strict';

/**
 * Heading Child Indicators (CM6-safe rewrite)
 *
 * Renders breadcrumb indicators on heading lines WITHOUT EVER mutating
 * `.cm-line` DOM (the mistake that caused content duplication in v0.1).
 *
 * Architecture:
 *   • Reads the markdown source via editor.getValue() to build heading tree.
 *   • Reads fold state via .HyperMD-header-isfolded CSS class (read-only).
 *   • Renders indicators into a SINGLE overlay <div> appended to the
 *     `.cm-editor` container — NOT inside any `.cm-line`. The overlay is
 *     position:absolute and positioned per-heading via line bounding
 *     rects. CodeMirror never sees this DOM and never tries to sync it
 *     back to document state.
 *
 * What you see:
 *   • Folded heading → small colored solid diamonds along the right of
 *     the heading's top border line, one per distinct child level.
 *   • Expanded heading → a pill label on the top-right border with the
 *     PARENT heading's text in the parent's color; another pill on the
 *     bottom-right with the NEXT child heading's text in its color.
 *
 * Click any pill to navigate to that heading.
 */

const { Plugin, MarkdownView } = require('obsidian');

const HEADING_RE  = /^(#{1,6})\s+(.*)$/;
const POLL_MS     = 350;
const DEBOUNCE_MS = 60;

module.exports = class HeadingChildIndicators extends Plugin {

  async onload() {
    this._overlays  = new WeakMap();
    this._debounceT = null;
    this._rafPending = false;
    // Map editorEl → array of { el, lineEl } pairs for fast reposition
    this._pins = new WeakMap();

    this.registerEvent(this.app.workspace.on('editor-change',      () => this.schedule()));
    this.registerEvent(this.app.workspace.on('layout-change',      () => this.schedule()));
    this.registerEvent(this.app.workspace.on('active-leaf-change', () => this.schedule()));
    this.registerEvent(this.app.workspace.on('file-open',          () => this.schedule()));
    this.registerEvent(this.app.workspace.on('resize',             () => this.schedule()));
    this.registerInterval(window.setInterval(() => this.refresh(), POLL_MS));

    // Scroll → fast reposition (rAF-throttled). Does NOT rebuild content,
    // just rewrites top/height to keep indicators pinned to their line.
    this.registerDomEvent(document, 'scroll', () => this.scheduleReposition(), { capture: true, passive: true });
    this.registerDomEvent(document, 'wheel',  () => this.scheduleReposition(), { capture: true, passive: true });

    this.app.workspace.onLayoutReady(() => this.refresh());
  }

  scheduleReposition() {
    if (this._rafPending) return;
    this._rafPending = true;
    requestAnimationFrame(() => {
      this._rafPending = false;
      this.repositionAll();
    });
  }

  /**
   * Fast path: re-read each indicator's matched line bounding rect and
   * update its inline top/height. NO content rebuild, NO sig comparison,
   * NO heading parse. Runs once per animation frame during scroll.
   */
  repositionAll() {
    this.app.workspace.iterateAllLeaves(leaf => {
      const view = leaf.view;
      if (!(view instanceof MarkdownView)) return;
      const editorEl = view.contentEl.querySelector('.cm-editor');
      if (!editorEl) return;
      const pins = this._pins.get(editorEl);
      if (!pins || pins.length === 0) return;
      const editorRect = editorEl.getBoundingClientRect();
      const scrollTop = editorEl.scrollTop;
      pins.forEach(({ el, lineEl }) => {
        if (!lineEl.isConnected || !el.isConnected) return;
        if (el.matches(':hover') || el.querySelector(':hover')) return;
        const r = lineEl.getBoundingClientRect();
        const newTop = Math.round(r.top - editorRect.top + scrollTop);
        const newHeight = Math.round(r.height);
        const curTop = parseInt(el.style.top, 10) || 0;
        const curHeight = parseInt(el.style.height, 10) || 0;
        if (Math.abs(newTop - curTop) > 1)       el.style.top    = `${newTop}px`;
        if (Math.abs(newHeight - curHeight) > 1) el.style.height = `${newHeight}px`;
      });
    });
  }

  onunload() {
    document.querySelectorAll('.hci-overlay').forEach(el => el.remove());
  }

  schedule() {
    if (this._debounceT) clearTimeout(this._debounceT);
    this._debounceT = setTimeout(() => this.refresh(), DEBOUNCE_MS);
  }

  refresh() {
    this.app.workspace.iterateAllLeaves(leaf => {
      const view = leaf.view;
      if (!(view instanceof MarkdownView)) return;
      try { this.updateView(view); } catch (e) { console.warn('[HCI]', e); }
    });
  }

  parseHeadings(editor) {
    const lines = editor.getValue().split('\n');
    const out = [];
    let inCode = false;
    for (let i = 0; i < lines.length; i++) {
      if (/^\s*```/.test(lines[i])) { inCode = !inCode; continue; }
      if (inCode) continue;
      const m = lines[i].match(HEADING_RE);
      if (m) out.push({ lineNum: i, level: m[1].length, text: m[2].trim(), idx: out.length });
    }
    return out;
  }

  findParent(headings, h) {
    for (let i = h.idx - 1; i >= 0; i--) {
      if (headings[i].level < h.level) return headings[i];
    }
    return null;
  }

  findNextChild(headings, h) {
    for (let i = h.idx + 1; i < headings.length; i++) {
      if (headings[i].level <= h.level) return null;
      return headings[i];
    }
    return null;
  }

  collectChildLevels(headings, h) {
    const set = new Set();
    for (let i = h.idx + 1; i < headings.length; i++) {
      if (headings[i].level <= h.level) break;
      set.add(headings[i].level);
    }
    return Array.from(set).sort((a, b) => a - b);
  }

  ensureOverlay(editorEl) {
    let overlay = this._overlays.get(editorEl);
    if (overlay && overlay.isConnected) return overlay;
    overlay = document.createElement('div');
    overlay.className = 'hci-overlay';
    if (getComputedStyle(editorEl).position === 'static') {
      editorEl.style.position = 'relative';
    }
    editorEl.appendChild(overlay);
    this._overlays.set(editorEl, overlay);
    return overlay;
  }

  updateView(view) {
    const editor = view.editor;
    if (!editor) return;
    const editorEl = view.contentEl.querySelector('.cm-editor');
    if (!editorEl) return;

    // Zero-pad live-preview numbered list markers via a CSS custom prop.
    // Never touches .cm-line text content — only sets an inline style var.
    this.padNumberedList(editorEl);

    const headings   = this.parseHeadings(editor);
    const headingEls = editorEl.querySelectorAll('.cm-line.HyperMD-header');
    const overlay    = this.ensureOverlay(editorEl);

    const desired = [];
    const desiredLineMap = new Map(); // id → lineEl, for repositionAll() pin tracking
    const editorRect = editorEl.getBoundingClientRect();

    headingEls.forEach(lineEl => {
      const heading = this.matchHeading(lineEl, headings);
      if (!heading) return;

      const lineRect = lineEl.getBoundingClientRect();
      if (lineRect.bottom < editorRect.top - 50 || lineRect.top > editorRect.bottom + 50) return;

      const isFolded = lineEl.classList.contains('HyperMD-header-isfolded');
      const top      = lineRect.top - editorRect.top + editorEl.scrollTop;
      const id       = `h${heading.lineNum}`;
      desiredLineMap.set(id, lineEl);

      if (isFolded) {
        const childLevels = this.collectChildLevels(headings, heading);
        if (childLevels.length === 0) return;
        desired.push({ kind: 'folded', id, top, height: lineRect.height, childLevels });
      } else {
        const parent    = this.findParent(headings, heading);
        const nextChild = this.findNextChild(headings, heading);
        if (!parent && !nextChild) return;
        desired.push({ kind: 'expanded', id, top, height: lineRect.height, parent, nextChild });
      }
    });

    const existing = new Map();
    overlay.querySelectorAll('[data-hci-id]').forEach(el => existing.set(el.dataset.hciId, el));

    const seenIds = new Set();
    desired.forEach(d => {
      seenIds.add(d.id);
      const sig = this.signature(d);
      let el = existing.get(d.id);

      if (!el || el.dataset.hciKind !== d.kind || el.dataset.hciSig !== sig) {
        // State or kind changed (or element didn't exist) — rebuild contents
        if (el) el.remove();
        el = this.createIndicatorEl(d, editor);
        el.dataset.hciSig = sig;
        overlay.appendChild(el);
      }
      // Pause position updates while the indicator is being hovered/clicked
      // — sub-pixel jitter would otherwise shift the hit-area and bounce :hover.
      if (el.matches(':hover') || el.querySelector(':hover')) return;

      // Tolerance: only rewrite top/height if changed by > 2px, to ignore
      // sub-pixel rendering jitter from getBoundingClientRect().
      const newTop    = Math.round(d.top);
      const newHeight = Math.round(d.height);
      const curTop    = parseInt(el.style.top, 10) || 0;
      const curHeight = parseInt(el.style.height, 10) || 0;
      if (Math.abs(newTop    - curTop)    > 2) el.style.top    = `${newTop}px`;
      if (Math.abs(newHeight - curHeight) > 2) el.style.height = `${newHeight}px`;
    });

    existing.forEach((el, id) => { if (!seenIds.has(id)) el.remove(); });

    // Refresh the pin registry for this editor — used by repositionAll()
    // during scroll for frame-accurate tracking without parsing headings.
    const pins = [];
    overlay.querySelectorAll('[data-hci-id]').forEach(el => {
      const lineEl = desiredLineMap.get(el.dataset.hciId);
      if (lineEl) pins.push({ el, lineEl });
    });
    this._pins.set(editorEl, pins);
  }

  /**
   * Zero-pad numbered list markers in live preview by setting a CSS
   * custom property on each .cm-formatting-list-ol element. The CSS
   * snippet uses ::before with var(--hci-pad) to display the padded
   * version while hiding the original text via color: transparent.
   *
   * Safety: this ONLY writes to el.style (an attribute on the element),
   * never modifies textContent or children of any .cm-line.
   */
  padNumberedList(editorEl) {
    const tokens = editorEl.querySelectorAll('.cm-formatting-list-ol');
    tokens.forEach(tok => {
      const txt = tok.textContent.trim();           // e.g. "1." or "25."
      const m = txt.match(/^(\d+)\./);
      if (!m) return;
      const n = m[1];
      // pad to 3 digits, keep growing for 4+
      const padded = n.length >= 3 ? n : n.padStart(3, '0');
      // Drop the dot — the rounded tag IS the marker; period isn't needed.
      const desired = `"${padded}"`;
      if (tok.style.getPropertyValue('--hci-pad') !== desired) {
        tok.style.setProperty('--hci-pad', desired);
      }
    });
  }

  /**
   * State fingerprint — when this string changes, the indicator's
   * visible content needs to be rebuilt. When it's stable, no DOM
   * mutation happens, so CSS animations don't re-fire.
   */
  signature(d) {
    if (d.kind === 'folded') {
      return `folded:${d.childLevels.join(',')}`;
    }
    const p = d.parent    ? `p${d.parent.level}:${d.parent.lineNum}:${d.parent.text}`       : 'p-';
    const c = d.nextChild ? `c${d.nextChild.level}:${d.nextChild.lineNum}:${d.nextChild.text}` : 'c-';
    return `expanded|${p}|${c}`;
  }

  matchHeading(lineEl, headings) {
    const dataLine = lineEl.getAttribute('data-line');
    if (dataLine !== null) {
      const lineNum = parseInt(dataLine, 10);
      const h = headings.find(x => x.lineNum === lineNum);
      if (h) return h;
    }
    const text = lineEl.textContent.replace(/^#+\s*/, '').trim();
    if (!text) return null;
    return headings.find(h => h.text === text) || null;
  }

  createIndicatorEl(d, editor) {
    const wrap = document.createElement('div');
    wrap.className       = 'hci-indicator';
    wrap.dataset.hciId   = d.id;
    wrap.dataset.hciKind = d.kind;
    this.updateIndicatorContent(wrap, d, editor);
    return wrap;
  }

  updateIndicatorContent(wrap, d, editor) {
    wrap.replaceChildren();

    if (d.kind === 'folded') {
      const row = document.createElement('div');
      row.className = 'hci-folded-row';
      d.childLevels.forEach(lvl => {
        const dia = document.createElement('span');
        dia.className = `hci-diamond hci-level-${lvl}`;
        dia.title = `contains h${lvl} child(ren)`;
        row.appendChild(dia);
      });
      wrap.appendChild(row);
      return;
    }

    if (d.parent) {
      const top = document.createElement('button');
      top.className   = `hci-label hci-label-top hci-level-${d.parent.level}`;
      top.type        = 'button';
      top.textContent = d.parent.text;
      top.title       = `↑ parent h${d.parent.level}: ${d.parent.text}`;
      top.addEventListener('click', e => {
        e.preventDefault();
        this.jumpTo(editor, d.parent.lineNum);
      });
      wrap.appendChild(top);
    }
    if (d.nextChild) {
      const bot = document.createElement('button');
      bot.className   = `hci-label hci-label-bottom hci-level-${d.nextChild.level}`;
      bot.type        = 'button';
      bot.textContent = d.nextChild.text;
      bot.title       = `↓ next h${d.nextChild.level}: ${d.nextChild.text}`;
      bot.addEventListener('click', e => {
        e.preventDefault();
        this.jumpTo(editor, d.nextChild.lineNum);
      });
      wrap.appendChild(bot);
    }
  }

  jumpTo(editor, lineNum) {
    editor.setCursor({ line: lineNum, ch: 0 });
    editor.scrollIntoView(
      { from: { line: lineNum, ch: 0 }, to: { line: lineNum, ch: 0 } },
      true
    );
  }
};
