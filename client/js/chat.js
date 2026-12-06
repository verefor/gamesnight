// Chat UI: text rendered via DOM nodes only — never innerHTML for remote data.

import { sanitizeChatImage } from './host/protocol.js';

// URL detection for linkification. http(s) only, so `a.href` can never be a
// `javascript:`/`data:` URI; nodes are built with createElement, never innerHTML.
const URL_RE = /\bhttps?:\/\/[^\s"'<>]+/gi;
const IMAGE_RE = /\.(png|jpe?g|gif|webp|avif|svg|bmp)(\?|#|$)/i;

// Pasted images are downscaled and re-encoded client-side to stay well under
// the host's wire cap (sanitizeChatImage: 140k base64 chars ≈ 105KB).
const PASTE_MAX_DIM = 1024;         // longest edge before encoding
const PASTE_B64_TARGET = 100_000;   // target data URL length (≈75KB binary)

// Drop trailing sentence punctuation that was never part of the URL
// ("see https://x.com/a." -> "https://x.com/a"), keeping balanced brackets.
function trimUrl(raw) {
  let url = raw.replace(/[.,;:!?'"]+$/, '');
  while (/[)\]}]$/.test(url)) {
    const close = url.slice(-1);
    const open = close === ')' ? '(' : close === ']' ? '[' : '{';
    const opens = (url.match(new RegExp('\\' + open, 'g')) || []).length;
    const closes = (url.match(new RegExp('\\' + close, 'g')) || []).length;
    if (closes > opens) url = url.slice(0, -1);
    else break;
  }
  // Reject fragments like "https://." left after trimming.
  return /^https?:\/\/\S/.test(url) ? url : null;
}

function buildUrlNode(url) {
  const a = document.createElement('a');
  a.href = url;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  if (IMAGE_RE.test(url)) {
    const img = document.createElement('img');
    img.src = url;
    img.alt = 'shared image';
    img.loading = 'lazy';
    img.referrerPolicy = 'no-referrer';
    img.className = 'msg-img';
    a.className = 'msg-img-link';
    a.appendChild(img);
  } else {
    a.textContent = url;
  }
  return a;
}

// Append `text` to `el`, turning URLs into links (images become embeds).
function appendRichText(el, text) {
  let last = 0;
  for (const m of text.matchAll(URL_RE)) {
    const url = trimUrl(m[0]);
    if (!url) continue;
    if (m.index > last) el.appendChild(document.createTextNode(text.slice(last, m.index)));
    el.appendChild(buildUrlNode(url));
    last = m.index + url.length;
  }
  if (last < text.length) el.appendChild(document.createTextNode(text.slice(last)));
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('read failed'));
    reader.readAsDataURL(blob);
  });
}

// Turn a pasted image file into a compact data URL. GIFs keep their raw bytes
// (canvas re-encoding would kill the animation); everything else is drawn to
// a canvas — downscaled, then re-encoded webp/jpeg with quality fallbacks.
async function fileToPasteDataUrl(file) {
  if (file.type === 'image/gif') {
    const raw = await blobToDataUrl(file);
    if (raw.length > PASTE_B64_TARGET) throw new Error('too large');
    return raw;
  }
  const bitmap = await createImageBitmap(file);
  try {
    const scale = Math.min(1, PASTE_MAX_DIM / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    // webp is much smaller; some browsers can't encode it and fall back to png
    let out = canvas.toDataURL('image/webp', 0.85);
    if (!out.startsWith('data:image/webp')) out = canvas.toDataURL('image/jpeg', 0.85);
    if (out.length > PASTE_B64_TARGET) out = canvas.toDataURL('image/jpeg', 0.6);
    if (out.length > PASTE_B64_TARGET) {
      // last resort: quarter the pixel area
      canvas.width = Math.max(1, canvas.width >> 1);
      canvas.height = Math.max(1, canvas.height >> 1);
      canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      out = canvas.toDataURL('image/jpeg', 0.6);
    }
    if (out.length > PASTE_B64_TARGET) throw new Error('too large');
    return out;
  } finally {
    bitmap.close?.();
  }
}

export class ChatUi {
  constructor({ logEl, formEl, inputEl, nameOf, colorOf, onSend }) {
    this.log = logEl;
    this.input = inputEl;
    this.sendBtn = formEl.querySelector('button');
    this.nameOf = nameOf || (() => null);
    this.colorOf = colorOf;
    this.entries = []; // chat history in render order, re-rendered on profile updates
    this.pendingImage = null; // attached paste, data URL
    formEl.addEventListener('submit', (e) => {
      e.preventDefault();
      const text = inputEl.value.trim();
      const image = this.pendingImage;
      if (!text && !image) return;
      onSend(text, image);
      inputEl.value = '';
      this.clearPendingImage();
      inputEl.focus();
    });
    // Paste an image straight from the clipboard.
    inputEl.addEventListener('paste', (e) => {
      const file = [...(e.clipboardData?.files ?? [])].find((f) => f.type.startsWith('image/'));
      if (!file) return;
      e.preventDefault();
      this.setPendingImage(file);
    });
    // Attachment strip between log and form.
    this.previewEl = document.createElement('div');
    this.previewEl.className = 'chat-paste';
    this.previewEl.hidden = true;
    formEl.before(this.previewEl);
    // True while the view should stay glued to the newest message. A scroll
    // event only fires when scrollTop changes — the user scrolling away clears
    // this, but image loads growing the log do NOT, so pending images can
    // re-pin without yanking a user who scrolled up.
    this.pinned = false;
    this.log.addEventListener('scroll', () => { this.pinned = this.isNearBottom_(); });
  }

  reset(entries) {
    this.entries = [];
    this.log.textContent = '';
    this.clearPendingImage();
    for (const e of entries ?? []) this.append(e);
  }

  clear() {
    this.entries = [];
    this.log.textContent = '';
    this.clearPendingImage();
  }

  // The log counts as "at the bottom" when within this many pixels of it.
  static NEAR_BOTTOM_PX = 48;

  isNearBottom_() {
    return this.log.scrollHeight - this.log.scrollTop - this.log.clientHeight < ChatUi.NEAR_BOTTOM_PX;
  }

  // Images load after the row is in the DOM and grow the log — re-pin the
  // scroll on load. By the time `load` fires, layout has already absorbed the
  // image's height, so the near-bottom check would wrongly see the user as
  // scrolled up; use the pinned flag instead (user scrolls clear it, image
  // growth does not).
  pinImages_(row) {
    for (const img of row.querySelectorAll('img')) {
      if (img.complete) continue;
      img.addEventListener('load', () => {
        if (this.pinned) this.log.scrollTop = this.log.scrollHeight;
      }, { once: true });
    }
  }

  // Re-render all rows so renamed/recolored players update their past messages.
  refresh() {
    const atBottom = this.isNearBottom_();
    const scrollTop = this.log.scrollTop;
    this.log.textContent = '';
    for (const e of this.entries) this.renderRow(e, { keepScroll: true });
    if (atBottom) {
      this.log.scrollTop = this.log.scrollHeight;
      this.pinned = true;
      for (const row of this.log.children) this.pinImages_(row);
    } else {
      this.log.scrollTop = scrollTop;
    }
  }

  append(entry) {
    this.entries.push(entry);
    this.renderRow(entry);
  }

  // Attach a pasted file: process it, then show a removable preview.
  async setPendingImage(file) {
    this.showPreview_('Processing image…');
    try {
      const dataUrl = await fileToPasteDataUrl(file);
      this.pendingImage = dataUrl;
      this.previewEl.textContent = '';
      const img = document.createElement('img');
      img.src = dataUrl;
      img.alt = 'attached image';
      const label = document.createElement('span');
      label.textContent = 'Image attached';
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'chat-paste-remove';
      remove.textContent = '×';
      remove.title = 'Remove image';
      remove.addEventListener('click', () => {
        this.clearPendingImage();
        this.input.focus();
      });
      this.previewEl.append(img, label, remove);
      this.previewEl.hidden = false;
    } catch {
      this.showPreview_('Image too large or unreadable.', { error: true });
    }
    this.input.focus();
  }

  showPreview_(text, { error = false } = {}) {
    this.pendingImage = null;
    this.previewEl.textContent = text;
    this.previewEl.hidden = false;
    this.previewEl.classList.toggle('chat-paste-error', error);
    if (error) setTimeout(() => this.clearPendingImage(), 3000);
  }

  clearPendingImage() {
    this.pendingImage = null;
    this.previewEl.hidden = true;
    this.previewEl.textContent = '';
    this.previewEl.classList.remove('chat-paste-error');
  }

  renderRow(entry, { keepScroll = false } = {}) {
    const nearBottom = this.isNearBottom_();
    const row = document.createElement('div');
    if (entry.system) {
      row.className = 'msg system';
      appendRichText(row, entry.text);
    } else {
      row.className = 'msg';
      const head = document.createElement('div');
      head.className = 'msg-head';
      const name = document.createElement('span');
      name.className = 'msg-name';
      // Prefer the player's current name; fall back to the snapshot for players who left.
      name.textContent = this.nameOf(entry.id) || entry.name;
      name.style.color = this.colorOf(entry.id) || '#9aa4b2';
      const time = document.createElement('span');
      time.className = 'msg-time';
      time.textContent = new Date(entry.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      head.append(name, time);
      row.append(head);
      // Embedded image (pasted). Re-validated here — the host is just another peer.
      const image = sanitizeChatImage(entry.image);
      if (image) {
        const img = document.createElement('img');
        img.className = 'msg-img';
        img.alt = 'shared image';
        img.loading = 'lazy';
        img.src = image;
        row.append(img);
      }
      if (entry.text) {
        const body = document.createElement('div');
        body.className = 'msg-text';
        appendRichText(body, entry.text);
        row.append(body);
      }
    }
    this.log.appendChild(row);
    if (!keepScroll && nearBottom) {
      this.log.scrollTop = this.log.scrollHeight;
      this.pinned = true;
      this.pinImages_(row);
    }
  }

  setEnabled(on) {
    this.input.disabled = !on;
    this.sendBtn.disabled = !on;
  }
}
