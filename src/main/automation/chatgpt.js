'use strict';
// ChatGPT.com automation (runs inside the user's own logged-in Chrome session).
// Selectors verified against chatgpt.com on 2026-11-25:
//   composer:  the VISIBLE .ProseMirror[contenteditable=true] (ChatGPT also renders a hidden 0x0 copy)
//   send:      button[aria-label="Send"]
//   turn:      [data-talvt-turn-state]  ("in_progress" while answering, "complete" when done)
//   reply:     [data-response-body] inside the turn
// Older/alternative markup is kept as a fallback.

const fs = require('fs');
const { toPng } = require('../png');
const { NeedsHumanError, RateLimitError, UiError, sleep, waitUntil, visible, safeClick, gotoSafe, detectChallenge } = require('./util');

// A regular chat is required: ChatGPT does not allow image generation in temporary chats.
const CHAT_URL = 'https://chatgpt.com/';
const COMPOSER = '.ProseMirror[contenteditable="true"], #prompt-textarea, textarea[name="prompt-textarea"]';
const SEND = 'button[aria-label="Send"], button[data-testid="send-button"], #composer-submit-button, button[aria-label="Send prompt"]';
const STOP = 'button[aria-label="Stop"], button[data-testid="stop-button"], button[aria-label="Stop streaming"]';
// Only real usage limits wait; a plain "something went wrong / try again" is retried right away.
// Verified 2026-11-26 on ChatGPT Free: a "You're out of images" card and "There's not enough usage available on your plan
// to create images right now, but more will be available after 5:59 PM."
const LIMIT_RE = /(you['’]ve|you have) (hit|reached) (the|your)[^.]{0,60}limit|limit (resets|will reset)|reached the current usage cap|image generation (limit|quota)|upgrade to (plus|pro|go) to (create|generate|keep)|not enough usage available|you['’]re out of images|more will be available (after|at|in)/i;

// "... available after 5:59 PM" -> milliseconds until then (+2 min). Falls back to 30 minutes.
function limitResetDelay(text, now = Date.now()) {
  const m = String(text).match(/available (?:after|at) (\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i);
  if (!m) return 30 * 60 * 1000;
  let h = Number(m[1]) % 24;
  const min = Number(m[2] || 0);
  if (m[3]) { const pm = /pm/i.test(m[3]); if (h === 12) h = pm ? 12 : 0; else if (pm) h += 12; }
  const t = new Date(now);
  t.setHours(h, min, 0, 0);
  if (t.getTime() <= now) t.setDate(t.getDate() + 1);
  return Math.min(24 * 3600e3, Math.max(5 * 60 * 1000, t.getTime() - now + 2 * 60 * 1000));
}
// ChatGPT-side glitches that should simply be regenerated.
const TRANSIENT_RE = /no response from chatgpt|check your (internet |network )?connection|something went wrong|an error occurred|error (while )?(generating|creating)|network error|(please )?try again|couldn['’]t (generate|create|finish)|failed to (generate|create)|unable to (generate|create) (the |an |your )?image|too many requests|timed out|is taking longer/i;

// ChatGPT lost the live answer stream ("No response from ChatGPT. Check your connection.") although the internet works.
// This happens mostly in background tabs that Chrome throttles/freezes, or when the page's stream connection goes stale.
// A reload brings the real result back (that is why a restart fixed it).
const CONNECTION_RE = /no response from chatgpt|check your (internet |network )?connection|network connection (was )?(lost|interrupted)|connection (was )?(lost|interrupted)|you['’]re offline|lost connection/i;

// Keeps a background ChatGPT tab running like a visible one: Chrome freezes / throttles hidden tabs, which breaks
// ChatGPT's answer stream. Uses Chrome's own DevTools settings for this tab only (the user's tabs are not touched).
const awake = new WeakSet();
async function keepTabAwake(page) {
  try {
    if (!awake.has(page)) {
      awake.add(page);
      await page.addInitScript(() => {
        try {
          Object.defineProperty(Document.prototype, 'visibilityState', { configurable: true, get: () => 'visible' });
          Object.defineProperty(Document.prototype, 'hidden', { configurable: true, get: () => false });
          document.addEventListener('visibilitychange', (e) => e.stopImmediatePropagation(), true);
          window.addEventListener('freeze', (e) => e.stopImmediatePropagation(), true);
        } catch (_) { /* ignore */ }
      });
    }
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Page.enable').catch(() => {});
    await cdp.send('Page.setWebLifecycleState', { state: 'active' }).catch(() => {});
    await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
    await cdp.detach().catch(() => {});
  } catch (_) { /* not critical */ }
}

async function ensureLoggedIn(page) {
  const loginBtn = page.getByRole('button', { name: /^log in$/i }).or(page.getByRole('link', { name: /^log in$/i }));
  if (await visible(loginBtn)) {
    throw new NeedsHumanError('ChatGPT is not logged in in your Chrome profile. Please log in to chatgpt.com in Chrome.', { site: 'ChatGPT', page });
  }
}

// Closes ChatGPT popups (upgrade offers, feature announcements, ...) that can cover the message box.
const DISMISS_RE = /^(close|dismiss|not now|maybe later|no thanks|stay on (the )?free( plan)?|got it|okay|ok|skip)$/i;
async function dismissOverlays(page) {
  for (let i = 0; i < 3; i++) {
    const dlg = page.locator('[role="dialog"]:visible, [data-testid="modal"]:visible').first();
    if (!(await visible(dlg))) return;
    const btn = dlg.getByRole('button', { name: DISMISS_RE }).first();
    if (await visible(btn)) await btn.click({ timeout: 5000 }).catch(() => {});
    else await page.keyboard.press('Escape').catch(() => {});
    await sleep(800);
  }
}

// Opens a NEW, empty chat (every post gets its own chat).
async function openChat(page, opts = {}) {
  await keepTabAwake(page);
  await gotoSafe(page, CHAT_URL);
  await waitUntil(page, () => visible(page.locator(COMPOSER).filter({ visible: true })), { timeout: 180000, label: 'ChatGPT message box', site: 'ChatGPT', shouldAbort: opts.shouldAbort });
  await sleep(1500);
  await ensureLoggedIn(page);
  await dismissOverlays(page);
  if ((await lastTurn(page)).count > 0) {
    // An old conversation is showing: start a new chat explicitly.
    const newChat = page.getByRole('link', { name: /^new chat$/i }).or(page.getByRole('button', { name: /^new chat$/i })).first();
    await safeClick(page, newChat, 'ChatGPT "New chat"', dismissOverlays);
    await waitUntil(page, async () => (await lastTurn(page)).count === 0, { timeout: 60000, label: 'a new empty ChatGPT chat', site: 'ChatGPT' });
  }
}

// Read-only check used by "Check Chrome" and the startup check. Sends nothing.
async function checkChatGPT(page) {
  await gotoSafe(page, 'https://chatgpt.com/');
  try {
    await waitUntil(page, () => visible(page.locator(COMPOSER).filter({ visible: true })), { timeout: 120000, label: 'ChatGPT message box', site: 'ChatGPT' });
  } catch (e) {
    const ch = await detectChallenge(page);
    return { ok: false, detail: ch ? `${ch} - solve it in Chrome` : `page did not load normally (${e.message})` };
  }
  await sleep(2000);
  const loginBtn = page.getByRole('button', { name: /^log in$/i }).or(page.getByRole('link', { name: /^log in$/i }));
  if (await visible(loginBtn)) return { ok: false, detail: 'reachable, but NOT logged in - log in to chatgpt.com in this Chrome' };
  return { ok: true, detail: 'reachable and logged in' };
}

async function lastTurn(page) {
  return page.evaluate(() => {
    const turns = document.querySelectorAll('[data-talvt-turn-state]');
    let turn = turns[turns.length - 1] || null;
    let state = turn ? turn.getAttribute('data-talvt-turn-state') : null;
    let body = null;
    if (turn) {
      const bodies = turn.querySelectorAll('[data-response-body]');
      body = bodies[bodies.length - 1] || null;
    } else {
      // Fallback for older ChatGPT markup.
      const a = [...document.querySelectorAll('[data-message-author-role="assistant"]')].pop() || null;
      turn = a ? (a.closest('article') || a) : null;
      body = a;
      state = null;
    }
    // An image card in the reply: "Loading images…" placeholder, then a card with Edit / "Share generated image"
    // buttons; the full-resolution file can take minutes to download on slow connections.
    const imageLabel = !!turn && (
      !!(body && body.querySelector('button[aria-label*="generated image" i]'))
      || /loading images/i.test(body ? body.innerText : '')
      || [...turn.querySelectorAll('span,div,p')].some((e) => e.children.length === 0 && /^(image generated|image created)$/i.test((e.textContent || '').trim())));
    // Error bubbles ("Something went wrong ... Try again") can sit outside the normal reply text, with a
    // Retry / Try again / Regenerate button.
    const retryButton = !!turn && [...turn.querySelectorAll('button')]
      .some((b) => /^(retry|try again|regenerate)$/i.test(((b.innerText || '') + ' ' + (b.getAttribute('aria-label') || '')).trim()));
    // Assistant side only: the user's own prompt may contain words like "try again".
    let turnText = turn ? turn.innerText : '';
    if (turn) turn.querySelectorAll('[data-user-message-bubble]').forEach((u) => { turnText = turnText.replace(u.innerText, ''); });
    // Toasts / banners outside the chat ("No response from ChatGPT. Check your connection.").
    const alertText = [...document.querySelectorAll('[role="alert"], [role="status"], [data-testid*="toast" i], [class*="toast" i], [class*="banner" i]')]
      .map((e) => e.innerText || '').join(' ').slice(0, 600);
    return { count: turns.length || document.querySelectorAll('[data-message-author-role="assistant"]').length, state, hasBody: !!body, text: body ? body.innerText : '', imageLabel, retryButton, turnText: turnText.slice(-600), alertText };
  });
}

async function typeIntoComposer(page, text) {
  const box = page.locator(COMPOSER).filter({ visible: true }).first();
  await dismissOverlays(page);
  await safeClick(page, box, 'the ChatGPT message box', dismissOverlays);
  await page.keyboard.press('Control+A');
  await page.keyboard.press('Backspace');
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]) await page.keyboard.insertText(lines[i]);
    if (i < lines.length - 1) await page.keyboard.press('Shift+Enter');
  }
  await sleep(500);
  const typed = (await box.innerText()).replace(/\s+/g, ' ');
  const probe = text.replace(/\s+/g, ' ').slice(0, 40);
  if (!typed.includes(probe)) throw new UiError('Could not type the message into ChatGPT');
}

// Clicks ChatGPT's own Retry / Try again / Regenerate button on the last answer. Returns false if there is none.
async function clickRetry(page) {
  const btn = page.locator('[data-talvt-turn-state]').last()
    .getByRole('button', { name: /^(retry|try again|regenerate)$/i }).first();
  if (!(await visible(btn))) return false;
  await safeClick(page, btn, 'ChatGPT "Retry"', dismissOverlays);
  return true;
}

const connLost = (t) => CONNECTION_RE.test(`${t.turnText || ''} ${t.alertText || ''}`) && !t.imageLabel;

// Reloads the chat after a lost connection. The conversation (and an answer ChatGPT finished meanwhile) comes back.
async function reloadChat(page, shouldAbort) {
  await keepTabAwake(page);
  await gotoSafe(page, page.url());
  await waitUntil(page, () => visible(page.locator(COMPOSER).filter({ visible: true })), { timeout: 180000, label: 'ChatGPT message box', site: 'ChatGPT', shouldAbort });
  await sleep(3000);
  await dismissOverlays(page);
}

// Waits until the current answer is complete (or clearly failed). idleExitMs: ChatGPT is not working and shows
// nothing at all for that long -> treated as "no response" instead of waiting for the full timeout.
async function waitForAnswer(page, { timeout = 600000, expectImage = false, imageReady = () => false, shouldAbort, idleExitMs = 90000 } = {}) {
  let lastSig = '';
  let stableSince = Date.now();
  let connSince = 0;
  return waitUntil(page, async () => {
    const t = await lastTurn(page);
    const ready = expectImage && imageReady();
    const conn = !ready && connLost(t);
    connSince = conn ? (connSince || Date.now()) : 0;
    const errorShown = !ready && !t.imageLabel && (conn || t.retryButton || (!t.text.trim() && TRANSIENT_RE.test(t.turnText)));
    const sig = `${t.text.length}|${t.imageLabel}|${ready}|${errorShown}`;
    if (sig !== lastSig) { lastSig = sig; stableSince = Date.now(); }
    // "No response / check your connection": the stream is dead even if the Stop button is still shown.
    if (conn && Date.now() - connSince > 8000) return { ...t, error: true, connectionError: true };
    const busy = t.state === 'in_progress' || (await visible(page.locator(STOP)));
    if (busy) return null;
    const stableFor = Date.now() - stableSince;
    if (errorShown && stableFor > 5000) return { ...t, error: true, connectionError: conn }; // ChatGPT error: caller regenerates
    if (!ready && !t.imageLabel && !t.text.trim() && stableFor > idleExitMs) return { ...t, error: true, connectionError: true, noResponse: true };
    if (expectImage) {
      if (ready && stableFor > 3000) return t;
      // "Image generated" shown but the file is still loading (slow connections): keep waiting.
      if (!t.imageLabel && t.text && stableFor > 30000) return t; // finished without an image (refusal / "try again" text)
      return null;
    }
    return t.hasBody && t.text.trim() && stableFor > 2500 ? t : null;
  }, { timeout, interval: 1000, label: expectImage ? 'ChatGPT image generation' : 'ChatGPT answer', site: 'ChatGPT', shouldAbort });
}

// Sends a message (or, with text = null, presses ChatGPT's Retry button) and waits for the complete answer.
// A lost connection is repaired on the spot: the chat is reloaded and the answer read again; a text question
// is sent again if its answer was lost. (Image requests are re-asked by the caller with the "generate anyway" message.)
async function ask(page, text, opts = {}) {
  const { expectImage = false, shouldAbort, onProblem = () => {} } = opts;
  let result = null;
  for (let round = 0; round < 3; round++) {
    if (round === 0 || !expectImage) {
      // eslint-disable-next-line no-await-in-loop
      result = await sendAndWait(page, round === 0 ? text : (text === null ? FORCE_IMAGE_MESSAGE : text), opts);
    }
    if (!result.connectionError) break;
    onProblem('ChatGPT: "No response / check your connection" - reloading the chat to recover the answer');
    // eslint-disable-next-line no-await-in-loop
    await reloadChat(page, shouldAbort);
    // eslint-disable-next-line no-await-in-loop
    const after = await waitForAnswer(page, { ...opts, idleExitMs: 20000, timeout: expectImage ? 15 * 60 * 1000 : 5 * 60 * 1000 }).catch(() => null);
    if (after && !after.error && (expectImage ? (opts.imageReady && opts.imageReady()) || after.imageLabel : after.text.trim())) { result = after; break; }
    result = { ...(after || result), error: true, connectionError: true, retryButton: false };
    if (expectImage) break; // the caller sends the "Please generate the image anyway" message right away
  }
  const shown = `${result.text} ${result.turnText || ''}`;
  if (LIMIT_RE.test(shown)) {
    throw new RateLimitError(`ChatGPT image/usage limit reached: ${shown.replace(/\s+/g, ' ').trim().slice(0, 160)}`, limitResetDelay(shown));
  }
  if (!result.error && !expectImage && TRANSIENT_RE.test(result.text) && result.text.length < 300) result.error = true;
  return result;
}

async function sendAndWait(page, text, opts) {
  const { shouldAbort } = opts;
  const before = await lastTurn(page);
  if (text === null && (await clickRetry(page))) {
    before.count = -1; // the answer is replaced in place, the turn count does not grow
    // Wait until ChatGPT has really started again, so the old error is not read as a new one.
    await waitUntil(page, async () => {
      const t = await lastTurn(page);
      return t.state === 'in_progress' || !t.retryButton || (await visible(page.locator(STOP)));
    }, { timeout: 60000, label: 'ChatGPT to restart the answer', site: 'ChatGPT', shouldAbort }).catch(() => {});
  } else {
    await typeIntoComposer(page, text === null ? FORCE_IMAGE_MESSAGE : text);
    const send = page.locator(SEND).filter({ visible: true }).first();
    if (await visible(send)) {
      await waitUntil(page, () => send.isEnabled(), { timeout: 30000, label: 'ChatGPT send button', site: 'ChatGPT' });
      await safeClick(page, send, 'the ChatGPT send button', dismissOverlays);
    } else {
      await page.keyboard.press('Enter');
    }
  }
  // Wait for the answer to start (or for ChatGPT's "No response" error).
  let connSince = 0;
  const started = await waitUntil(page, async () => {
    const t = await lastTurn(page);
    if (connLost(t)) { connSince = connSince || Date.now(); if (Date.now() - connSince > 5000) return 'lost'; } else connSince = 0;
    return t.count > before.count || (t.state === 'in_progress') || (await visible(page.locator(STOP)));
  }, { timeout: 180000, label: 'ChatGPT to start answering', site: 'ChatGPT', shouldAbort }).catch((e) => {
    if (e instanceof UiError) return 'lost'; // never started: handled like a lost connection (reload + retry)
    throw e;
  });
  if (started === 'lost') {
    const t = await lastTurn(page);
    return { ...t, error: true, connectionError: true, retryButton: false };
  }
  return waitForAnswer(page, opts);
}

function extractJson(text) {
  const candidates = [...String(text).matchAll(/```(?:json)?\s*([\s\S]*?)```/g)].map((m) => m[1]);
  candidates.push(String(text));
  for (const c of candidates) {
    const s = c.indexOf('{'); const e = c.lastIndexOf('}');
    if (s >= 0 && e > s) {
      const raw = c.slice(s, e + 1).replace(/[“”]/g, '"');
      try { return JSON.parse(raw); } catch (_) { /* try next */ }
    }
  }
  return null;
}

const asList = (v) => (Array.isArray(v) ? v : String(v || '').split(/[,\n]+/)).map((x) => String(x).trim()).filter(Boolean);

function normalizeContent(j) {
  if (!j || typeof j !== 'object') throw new UiError('ChatGPT did not return the expected JSON');
  const str = (v, max) => String(v || '').replace(/\s+/g, ' ').trim().slice(0, max);
  const stripTags = (s) => s.replace(/#[\p{L}\p{N}_]+/gu, '').replace(/\s+/g, ' ').trim();
  const hashtags = [...new Set(asList(j.hashtags).flatMap((t) => t.split(/\s+/))
    .map((t) => `#${t.replace(/^#+/, '').replace(/[^\p{L}\p{N}_]/gu, '')}`)
    .filter((t) => t.length > 2)
    .map((t) => t.toLowerCase()))].slice(0, 8);
  const c = {
    idea: str(j.idea, 400),
    title: stripTags(str(j.title, 200)).slice(0, 85),
    caption: stripTags(str(j.caption, 1500)),
    hashtags,
    music_keywords: asList(j.music_keywords).map((k) => k.slice(0, 40)).slice(0, 4),
    topic_keywords: asList(j.topic_keywords).map((k) => k.slice(0, 40)).slice(0, 6),
  };
  if (!c.idea || !c.caption || c.hashtags.length < 3 || !c.music_keywords.length) {
    throw new UiError('ChatGPT returned incomplete post details (missing description/caption/hashtags/music keywords)');
  }
  if (!c.title) c.title = c.caption.slice(0, 80);
  return c;
}

// Asked AFTER the image exists, in the same chat, so caption and hashtags match the actual image.
function buildDetailsPrompt(recent) {
  const avoid = recent.slice(0, 15).map((r) => `- "${(r.caption || '').slice(0, 90)}" | ${r.hashtags || ''}`).join('\n');
  return [
    'Now write the TikTok photo post details for the image you just created.',
    'If my instructions above say anything about the caption, hashtags, language or style, follow them exactly.',
    avoid ? `Do not repeat these earlier captions or hashtag sets:\n${avoid}` : '',
    '',
    'Reply with ONLY one JSON object inside a ```json code block with exactly these keys:',
    '{"idea": "one sentence describing exactly what the image shows (including any text on it)", "title": "catchy hook, max 80 characters, no hashtags", "caption": "engaging TikTok description, 1-3 short sentences, max 300 characters, no hashtags", "hashtags": ["5 to 8 relevant hashtags popular on TikTok for this topic"], "music_keywords": ["3 short search phrases for the mood/genre of fitting background music, e.g. calm piano"], "topic_keywords": ["3-5 topic keywords"]}',
  ].filter((l) => l !== '').join('\n');
}

function imageType(buf) {
  if (buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png';
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8) return 'jpg';
  if (buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  return null;
}

// Pixel size of a PNG / JPEG / WEBP buffer (null if unknown).
function imageSize(buf) {
  const type = imageType(buf);
  try {
    if (type === 'png') return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
    if (type === 'jpg') {
      let i = 2;
      while (i < buf.length - 9) {
        if (buf[i] !== 0xff) { i++; continue; }
        const marker = buf[i + 1];
        const len = buf.readUInt16BE(i + 2);
        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { w: buf.readUInt16BE(i + 7), h: buf.readUInt16BE(i + 5) };
        i += 2 + len;
      }
    }
    if (type === 'webp') {
      const chunk = buf.toString('ascii', 12, 16);
      if (chunk === 'VP8X') return { w: 1 + buf.readUIntLE(24, 3), h: 1 + buf.readUIntLE(27, 3) };
      if (chunk === 'VP8 ') return { w: buf.readUInt16LE(26) & 0x3fff, h: buf.readUInt16LE(28) & 0x3fff };
      if (chunk === 'VP8L') { const b = buf.readUInt32LE(21); return { w: (b & 0x3fff) + 1, h: ((b >> 14) & 0x3fff) + 1 }; }
    }
  } catch (_) { /* fall through */ }
  return null;
}


const GENERATED_IMAGE_URL = /\/backend-api\/estuary\/content\?id=file_|files\.oaiusercontent\.com\//;
// The file id of a generated image ("file_..."), so an older image in a reused chat is never taken for the new one.
const imageFileId = (url) => (String(url).match(/(file[_-][A-Za-z0-9]+)/) || [])[1] || null;
async function imageIdsInPage(page) {
  const ids = await page.evaluate(() => (document.documentElement.innerHTML.match(/file[_-][A-Za-z0-9]+/g) || [])).catch(() => []);
  return new Set(ids);
}

// Sends `message` exactly as given and waits for a generated image. Returns { image, text }, image = null if none.
// The image bytes come from the response the ChatGPT page itself loads to display the picture.
async function sendAndCaptureImage(page, message, { shouldAbort, onProblem } = {}) {
  const captured = [];
  const old = await imageIdsInPage(page); // images already in this chat (earlier posts)
  const onResponse = async (r) => {
    if (!GENERATED_IMAGE_URL.test(r.url()) || !/^image\//.test(r.headers()['content-type'] || '')) return;
    const fid = imageFileId(r.url());
    if (fid && old.has(fid)) return;
    try {
      const body = await r.body();
      const size = imageSize(body);
      if (size && size.w >= 512 && size.h >= 512) captured.push({ body, size });
    } catch (_) { /* response body unavailable */ }
  };
  page.on('response', onResponse);
  let result;
  try {
    result = await ask(page, message, { expectImage: true, imageReady: () => captured.length > 0, timeout: 20 * 60 * 1000, shouldAbort, onProblem });
  } finally {
    page.off('response', onResponse);
  }
  let best = captured[captured.length - 1] || null; // the final image loads last (after any previews)
  if (!best && result.imageLabel) {
    // Fallback: the image URL is in the page; fetch it from within the page itself.
    const data = await page.evaluate(async (oldIds) => {
      // Only the newest answer (in a reused chat the earlier images are on the page too).
      const turns = document.querySelectorAll('[data-talvt-turn-state]');
      const scope = turns[turns.length - 1] || [...document.querySelectorAll('[data-message-author-role="assistant"]')].pop() || document.documentElement;
      const urls = (scope.innerHTML.match(/https:\/\/chatgpt\.com\/backend-api\/estuary\/content\?id=file_[^"'\s)<>]+/g) || [])
        .filter((u) => !oldIds.some((id) => u.includes(id)));
      const url = urls.length ? urls[urls.length - 1].replace(/&amp;/g, '&') : null;
      if (!url) return null;
      const r = await fetch(url, { credentials: 'include' });
      if (!r.ok) return null;
      const bytes = new Uint8Array(await r.arrayBuffer());
      let s = '';
      for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      return btoa(s);
    }, [...old]).catch(() => null);
    if (data) {
      const body = Buffer.from(data, 'base64');
      const size = imageSize(body);
      if (size && size.w >= 512) best = { body, size };
    }
  }
  return {
    image: best,
    text: result.text,
    // After a lost connection the "Please generate the image anyway" message is sent (not ChatGPT's Retry button).
    retryButton: !!result.retryButton && !result.connectionError,
    connectionError: !best && !!result.connectionError,
    error: !!result.error || (!best && TRANSIENT_RE.test(`${result.text} ${result.turnText || ''}`)),
  };
}

// Always saved as PNG (a JPEG / WEBP from ChatGPT is converted first).
async function saveImage(best, fileBase, page) {
  const png = await toPng(best.body, page);
  const body = png || best.body;
  const file = `${fileBase}.${png ? 'png' : imageType(best.body)}`;
  fs.writeFileSync(file, body);
  return { file, buffer: body, width: best.size.w, height: best.size.h };
}

/**
 * Creates one post:
 *  1. sends the creator's prompt to ChatGPT (in a new chat exactly as written; in the tab's reused chat as written
 *     plus "create a completely new concept") and captures the image,
 *  2. in the same chat asks for title, caption, hashtags and music keywords that match that image.
 * `isDuplicate(details)` returns a reason when the post repeats earlier ones; `isDuplicateImage(buffer)` for images.
 */
// ---------- one conversation per tab, reused for image after image ----------
// Each tab keeps its own ChatGPT conversation. After an image is done, the next post's prompt is sent in the SAME
// chat with the instruction to create a completely new concept. A new chat is only opened for the first image of a
// tab, after a failed post (that chat may be stuck on a refusal / error), when the chat is gone, or after
// MAX_IMAGES_PER_CHAT images (very long chats make ChatGPT's page slow and eventually hit its length limit).
const MAX_IMAGES_PER_CHAT = 30;
const chats = new WeakMap(); // page -> { url, images, broken }
const chatOf = (page) => { if (!chats.has(page)) chats.set(page, { url: null, images: 0, broken: false }); return chats.get(page); };

// True when the tab still shows this worker's conversation and ChatGPT is idle (waits for a leftover answer).
async function chatReady(page, { shouldAbort } = {}) {
  const st = chatOf(page);
  if (!st.url || page.isClosed()) return false;
  const conv = (u) => (String(u).match(/\/c\/([\w-]+)/) || [])[1] || null;
  if (!conv(page.url()) || conv(page.url()) !== conv(st.url)) return false;
  if (await detectChallenge(page)) return false; // openChat shows it to the user
  const idle = await waitUntil(page, async () => {
    const t = await lastTurn(page);
    const busy = t.state === 'in_progress' || (await visible(page.locator(STOP)));
    return !busy && (await visible(page.locator(COMPOSER).filter({ visible: true })));
  }, { timeout: 5 * 60 * 1000, label: 'the ChatGPT chat to be ready', site: 'ChatGPT', shouldAbort }).catch(() => false);
  if (!idle) return false;
  await dismissOverlays(page);
  return true;
}

// The message for the next image in a reused chat: the creator's prompt exactly as written + "new concept".
function nextImagePrompt(userPrompt, recent = []) {
  const ideas = [...new Set(recent.map((r) => (r.idea || '').replace(/\s+/g, ' ').trim()).filter(Boolean))].slice(0, 15);
  return [
    'Now create the NEXT image. Follow these instructions exactly as written:',
    '',
    userPrompt,
    '',
    'It must be a completely NEW and original concept: a different idea, design, composition, colours, headline/text and visual elements than every image already created in this chat'
      + (ideas.length ? ' and than these earlier posts:' : '.'),
    ...ideas.map((i) => `- ${i.slice(0, 140)}`),
    '',
    'Generate the actual image now.',
  ].join('\n');
}

// Sent when the AI answers with text (or fails) instead of an image.
const FORCE_IMAGE_MESSAGE = 'Please generate the image anyway. Generate the actual image NOW. Do not provide explanations, suggestions, or text. I need the actual image output. Try again using a new original creative concept.';

async function generatePostWith(d, page, opts) {
  const st = chatOf(page);
  try {
    const res = await generateInChat(d, page, st, opts);
    st.images += 1;
    st.broken = false;
    st.url = page.url();
    return res;
  } catch (e) {
    st.broken = true; // the next post starts a fresh chat
    throw e;
  }
}

async function generateInChat(d, page, st, { userPrompt, recent = [], isDuplicate, isDuplicateImage, fileBase, log, shouldAbort }) {
  const reuse = !!st.url && !st.broken && st.images < MAX_IMAGES_PER_CHAT && !!d.chatReady && (await d.chatReady(page, { shouldAbort }));
  if (!reuse) {
    await d.openChat(page, { shouldAbort });
    Object.assign(st, { url: null, images: 0, broken: false });
  }
  const firstMessage = reuse ? nextImagePrompt(userPrompt, recent) : userPrompt;
  let img = null;
  let lastProblem = '';
  let retryButton = false;
  let connErrors = 0; // "No response from ChatGPT" in a row
  const onProblem = (m) => log.warn(m);
  for (let attempt = 0; attempt < 6 && !img; attempt++) {
    // First the prompt exactly as written. If no image comes back: regenerate - with ChatGPT's own Retry button
    // when it shows one, otherwise by asking for it - and check again whether an image was created.
    // After the connection was lost twice in a row the chat itself is replaced by a fresh one (like a restart).
    const freshChat = connErrors >= 2;
    const message = attempt === 0 ? firstMessage : freshChat ? userPrompt : (retryButton ? null : FORCE_IMAGE_MESSAGE);
    if (attempt === 0) log.info(reuse ? `Same ${d.name} chat (image ${st.images + 1}): sending your prompt with "new concept" for the next image` : `New ${d.name} chat: sending your prompt exactly as written`);
    else if (freshChat) log.warn(`${d.name} connection keeps dropping - opening a fresh chat and sending your prompt again (attempt ${attempt + 1}/6)`);
    else log.warn(`No image (${lastProblem || 'no image in the reply'}) - ${retryButton ? `pressing ${d.name} Retry` : `sending "${FORCE_IMAGE_MESSAGE.slice(0, 40)}..."`} (attempt ${attempt + 1}/6)`);
    if (freshChat) {
      connErrors = 0;
      // eslint-disable-next-line no-await-in-loop
      await d.openChat(page, { shouldAbort });
      Object.assign(st, { url: null, images: 0, broken: false });
    }
    if (attempt > 0) {
      // eslint-disable-next-line no-await-in-loop
      await sleep(Math.min(attempt * 3000, 10000));
    }
    // eslint-disable-next-line no-await-in-loop
    const r = await d.sendAndCaptureImage(page, message, { shouldAbort, onProblem });
    connErrors = r.connectionError ? connErrors + 1 : 0;
    lastProblem = r.connectionError ? `"No response from ${d.name}" (connection to the chat lost)` : r.error ? `${d.name} showed an error` : r.text.replace(/\s+/g, ' ').trim().slice(0, 80);
    retryButton = r.retryButton;
    if (r.image) {
      if (isDuplicateImage && isDuplicateImage(r.image.body)) {
        log.warn('Image is identical to an earlier post; asking for a new one.');
        // eslint-disable-next-line no-await-in-loop
        const again = await d.sendAndCaptureImage(page, 'This exact image was already posted. Create a new, different image following my instructions above exactly.', { shouldAbort, onProblem });
        if (again.image && !isDuplicateImage(again.image.body)) img = again.image;
        else throw new UiError(`${d.name} returned an image that was already posted`);
      } else {
        img = r.image;
      }
    }
    // No image (text answer, refusal or error): the next round asks for the actual image with a new concept.
    // Only a real image file counts - text is never saved as an image.
  }
  if (!img) {
    const err = new UiError(`${d.name} did not create an image after 6 tries (${lastProblem})`);
    if (connErrors) err.chatConnection = true; // the worker opens a brand-new tab for the next try
    throw err;
  }
  let saved = await saveImage(img, fileBase, page);
  log.info(`Image saved: ${saved.file} (${saved.width}x${saved.height})`);

  let reply = await d.ask(page, buildDetailsPrompt(recent), { shouldAbort, onProblem });
  let newImageAsked = false;
  for (let i = 0; i < 4; i++) {
    let details = null;
    let problem = null;
    try {
      details = normalizeContent(extractJson(reply.text));
      problem = isDuplicate(details);
    } catch (e) {
      problem = e.message;
    }
    // A new image was already made for this post: a similar description is expected for a fixed-theme prompt.
    if (!problem || (newImageAsked && /idea is too similar/.test(problem))) return { ...details, image: saved, prompt_sent: userPrompt };
    log.warn(`Post details rejected (${problem}).`);
    if (/idea is too similar/.test(problem) && !newImageAsked) {
      // Same concept as an earlier post: get a different image (same instructions), then new details.
      newImageAsked = true;
      // eslint-disable-next-line no-await-in-loop
      const again = await d.sendAndCaptureImage(page, 'This is too similar to something I already posted. Create a new, clearly different image following my original instructions above exactly.', { shouldAbort, onProblem });
      if (!again.image) throw new UiError(`${d.name} did not create a replacement image`);
      fs.rmSync(saved.file, { force: true });
      saved = await saveImage(again.image, fileBase, page);
      // eslint-disable-next-line no-await-in-loop
      reply = await d.ask(page, buildDetailsPrompt(recent), { shouldAbort, onProblem });
      continue;
    }
    // eslint-disable-next-line no-await-in-loop
    reply = await d.ask(page, `That does not work: ${problem}. Write different details for the same image. Reply with ONLY the JSON object in a \`\`\`json code block, same keys as before.`, { shouldAbort, onProblem });
  }
  throw new UiError(`${d.name} kept returning invalid or repeated post details`);
}

// The ChatGPT implementation of the post flow.
const CHATGPT_DRIVER = { name: 'ChatGPT', openChat, chatReady, sendAndCaptureImage, ask };
const generatePost = (page, opts) => generatePostWith(CHATGPT_DRIVER, page, opts);

// ---------- daily posting times from ChatGPT ----------
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const FALLBACK_TIMES = ['20:00', '13:00', '22:00', '18:00', '09:00', '15:00', '23:00', '11:00', '17:00', '21:00', '12:00', '19:00', '08:00', '16:00', '14:00', '10:00', '00:00', '07:00', '01:00', '06:00'];
const toMin = (t) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };

// Cleans ChatGPT's list: "HH:MM" 24h, unique, at least 30 minutes apart, exactly qty (filled sensibly if short).
function normalizeTimes(list, qty) {
  const out = [];
  const add = (raw) => {
    const m = String(raw).trim().match(/^(\d{1,2})[:.](\d{2})\s*(am|pm)?$/i);
    if (!m) return;
    let h = Number(m[1]);
    const min = Number(m[2]);
    if (m[3] ? (h < 1 || h > 12) : h > 23) return;
    if (m[3]) { const pm = /pm/i.test(m[3]); if (h === 12) h = pm ? 12 : 0; else if (pm) h += 12; }
    if (min > 59) return;
    const t = `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
    if (out.some((x) => Math.min(Math.abs(toMin(x) - toMin(t)), 1440 - Math.abs(toMin(x) - toMin(t))) < 30)) return;
    out.push(t);
  };
  (Array.isArray(list) ? list : []).forEach(add);
  for (const t of FALLBACK_TIMES) { if (out.length >= qty) break; add(t); }
  return out.slice(0, qty).sort();
}

// Asks ChatGPT for the best TikTok posting times (PKT) for the given dates. Returns { days: {day: [times]}, reason }.
async function askPostingTimes(page, { days, qty, niche, shouldAbort }) {
  await openChat(page, { shouldAbort });
  const list = days.map((d) => { const [y, m, dd] = d.split('-').map(Number); return `${d} (${WEEKDAYS[new Date(y, m - 1, dd).getDay()]})`; }).join(', ');
  const prompt = [
    `I publish ${qty} TikTok posts per day. My audience is in Pakistan (Pakistan Standard Time, PKT, UTC+5).`,
    niche ? `Content niche: ${niche}` : '',
    `For each date below, give the ${qty} best times to publish so each post reaches the most viewers in Pakistan, spread sensibly over the day (at least 45 minutes apart). Consider the weekday.`,
    `Dates: ${list}`,
    'Reply with ONLY a JSON object in a ```json code block, 24-hour PKT times:',
    `{"days": {"${days[0]}": ["HH:MM"]}, "reason": "one short sentence"}`,
  ].filter(Boolean).join('\n');
  const reply = await ask(page, prompt, { shouldAbort });
  const json = extractJson(reply.text);
  if (!json || typeof json.days !== 'object') throw new UiError('ChatGPT did not return posting times');
  const out = {};
  for (const d of days) {
    const raw = json.days[d] || json.days[d.replace(/^\d{4}-/, '')];
    if (Array.isArray(raw) && raw.length) out[d] = normalizeTimes(raw, qty);
  }
  if (!Object.keys(out).length) throw new UiError('ChatGPT did not return posting times for the requested dates');
  return { days: out, reason: String(json.reason || '').slice(0, 200) };
}

module.exports = { nextImagePrompt, MAX_IMAGES_PER_CHAT, ask, CONNECTION_RE, askPostingTimes, normalizeTimes, FORCE_IMAGE_MESSAGE, generatePostWith, saveImage, limitResetDelay, checkChatGPT, openChat, generatePost, extractJson, normalizeContent, buildDetailsPrompt, imageType, imageSize };
