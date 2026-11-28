'use strict';
// TikTok Warmup assistant: a 30-minute, user-controlled session in the user's own Chrome (same ChromeConnection as
// the Auto Poster, its own tab).
//
// What it does:  opens niche searches / the For You feed in a TikTok tab for the USER to watch, reads the video lists
//                TikTok loads anyway to show which videos match the account's niche, counts down 30 minutes, and
//                posts a short comment only when the user explicitly approves it.
// What it never does: scroll, watch, like, follow or comment by itself (no artificial engagement or fake viewing).

const { EventEmitter } = require('events');
const { gotoSafe, waitUntil, visible, sleep, safeClick, detectChallenge } = require('./automation/util');

const SESSION_MS = 30 * 60 * 1000;
const MIN_COMMENT_GAP_MS = 20 * 1000;
const NICHE_SEARCH_TERMS = [
  'ai automation', 'python automation', 'ai tools', 'automation scripts', 'productivity tools',
  'tech tutorials', 'python script', 'chatgpt automation', 'no code automation', 'automation workflow',
];
const NICHE_KEYWORDS = [
  'ai', 'automation', 'automate', 'automated', 'python', 'script', 'scripts', 'scripting', 'productivity', 'tutorial',
  'tutorials', 'tech', 'tools', 'chatgpt', 'gpt', 'coding', 'code', 'programming', 'developer', 'bot', 'workflow',
  'nocode', 'n8n', 'zapier', 'selenium', 'excel', 'api', 'openai', 'llm',
];
const QUICK_COMMENTS = ['🔥', '❤️', 'Great', 'Nice', 'Amazing'];

const words = (s) => String(s || '').toLowerCase().replace(/[#@]/g, ' ').split(/[^a-z0-9]+/).filter(Boolean);

// Which niche keywords a video's description / hashtags contain.
function nicheMatches(text) {
  const w = new Set(words(text));
  return NICHE_KEYWORDS.filter((k) => w.has(k));
}

// Videos from any TikTok JSON response (search results, For You feed): objects with an id, description and author.
function extractVideos(json, source, out = []) {
  const seen = new Set();
  const walk = (node, depth) => {
    if (!node || typeof node !== 'object' || depth > 7) return;
    if (Array.isArray(node)) { node.forEach((n) => walk(n, depth + 1)); return; }
    const author = node.author && (node.author.uniqueId || node.author.unique_id);
    const id = node.id || node.aweme_id;
    if (id && typeof node.desc === 'string' && author && !seen.has(String(id))) {
      seen.add(String(id));
      const tags = (node.challenges || node.textExtra || []).map((c) => c.title || c.hashtagName || c.hashtag_name || '').filter(Boolean);
      out.push({
        id: String(id),
        author: String(author),
        desc: node.desc.slice(0, 220),
        tags,
        url: `https://www.tiktok.com/@${author}/video/${id}`,
        views: Number((node.stats && (node.stats.playCount || node.stats.play_count)) || (node.statistics && node.statistics.play_count) || 0),
        source,
      });
      return;
    }
    for (const v of Object.values(node)) walk(v, depth + 1);
  };
  walk(json, 0);
  return out;
}

class Warmup extends EventEmitter {
  constructor({ chrome, log, now = () => Date.now() }) {
    super();
    this.chrome = chrome;
    this.log = log;
    this.now = now;
    this.page = null;
    this.timer = null;
    this.termIndex = 0;
    this.lastCommentAt = 0;
    this.commented = new Set();
    this.reset();
    this.state = 'idle';
  }

  reset() {
    this.state = 'idle'; // idle | running | paused | completed | stopped
    this.startedAt = null;
    this.elapsedMs = 0;
    this.runningSince = null;
    this.videos = new Map();
    this.errors = [];
    this.comments = [];
    this.searches = [];
    this.message = '';
  }

  change() { this.emit('change'); }

  addError(msg) {
    this.errors.unshift({ at: this.now(), message: String(msg).split('\n')[0].slice(0, 220) });
    this.errors = this.errors.slice(0, 20);
    this.log.warn(`[warmup] ${msg}`);
    this.change();
  }

  remainingMs() {
    const running = this.runningSince ? this.now() - this.runningSince : 0;
    return Math.max(0, SESSION_MS - this.elapsedMs - running);
  }

  // ---------- session control ----------
  async start() {
    if (this.state === 'running') return { ok: true };
    this.reset();
    this.state = 'running';
    this.startedAt = this.now();
    this.runningSince = this.now();
    this.log.info('[warmup] Session started (30 minutes).');
    this.startClock();
    this.change();
    try {
      await this.openSearch();
    } catch (e) {
      this.addError(`Could not open TikTok: ${e.message}`);
    }
    return { ok: true };
  }

  pause(reason) {
    if (this.state !== 'running') return { ok: false };
    this.elapsedMs += this.now() - this.runningSince;
    this.runningSince = null;
    this.state = 'paused';
    this.message = reason || '';
    this.log.info(`[warmup] Paused${reason ? `: ${reason}` : ''}.`);
    this.change();
    return { ok: true };
  }

  async resume() {
    if (this.state !== 'paused') return { ok: false };
    this.state = 'running';
    this.runningSince = this.now();
    this.message = '';
    this.change();
    if (!this.page || this.page.isClosed()) {
      try { await this.openSearch(); } catch (e) { this.addError(`Could not reopen TikTok: ${e.message}`); }
    }
    return { ok: true };
  }

  // Manual stop (switch OFF) or automatic end after 30 minutes. The TikTok tab is left open for the user.
  stop(completed = false) {
    if (this.state === 'idle' || this.state === 'completed' || this.state === 'stopped') return { ok: true };
    if (this.runningSince) this.elapsedMs += this.now() - this.runningSince;
    this.runningSince = null;
    this.state = completed ? 'completed' : 'stopped';
    this.stopClock();
    this.detachPage();
    this.log.info(`[warmup] Session ${completed ? 'completed' : 'stopped'} after ${Math.round(this.elapsedMs / 60000)} min, ${this.relevantCount()} relevant videos discovered.`);
    this.change();
    return { ok: true };
  }

  startClock() {
    this.stopClock();
    this.timer = setInterval(() => this.onTick(), 1000);
  }

  stopClock() {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }

  onTick() {
    if (this.state !== 'running') return;
    if (this.remainingMs() <= 0) { this.stop(true); return; }
    // The user closed the warmup tab: pause instead of reopening it on its own.
    if (this.page && this.page.isClosed()) {
      this.page = null;
      this.pause('the warmup tab was closed - press Resume to reopen it');
      return;
    }
    this.change();
  }

  // ---------- tab + discovery (reads only what TikTok loads anyway) ----------
  async ensurePage() {
    if (this.page && !this.page.isClosed()) return this.page;
    const page = await this.chrome.newPage();
    this.onResponse = async (r) => {
      const u = r.url();
      if (!/\/api\/(search\/(item|general|video)\/full|recommend\/item_list|post\/item_list|related\/item_list)/.test(u)) return;
      try {
        const source = u.includes('/recommend/') ? 'For You' : u.includes('/search/') ? 'Search' : 'Related';
        this.addVideos(extractVideos(await r.json(), source));
      } catch (_) { /* not JSON */ }
    };
    page.on('response', this.onResponse);
    this.page = page;
    return page;
  }

  detachPage() {
    if (this.page && this.onResponse) {
      try { this.page.off('response', this.onResponse); } catch (_) { /* closed */ }
    }
    this.page = null;
  }

  addVideos(list) {
    let added = 0;
    for (const v of list) {
      if (this.videos.has(v.id)) continue;
      const matches = nicheMatches(`${v.desc} ${v.tags.join(' ')}`);
      this.videos.set(v.id, { ...v, matches, relevant: matches.length > 0, foundAt: this.now() });
      added++;
    }
    if (added) this.change();
  }

  async openSearch(term) {
    if (this.state !== 'running') return { ok: false, message: 'Start the warmup first' };
    const q = term || NICHE_SEARCH_TERMS[this.termIndex++ % NICHE_SEARCH_TERMS.length];
    const page = await this.ensurePage();
    await gotoSafe(page, `https://www.tiktok.com/search/video?q=${encodeURIComponent(q)}`);
    await page.bringToFront().catch(() => {});
    this.searches.unshift({ term: q, at: this.now() });
    this.log.info(`[warmup] Opened niche search "${q}" - watch the videos you like.`);
    this.change();
    await this.checkLogin(page);
    return { ok: true, term: q };
  }

  async openForYou() {
    if (this.state !== 'running') return { ok: false, message: 'Start the warmup first' };
    const page = await this.ensurePage();
    await gotoSafe(page, 'https://www.tiktok.com/foryou');
    await page.bringToFront().catch(() => {});
    this.log.info('[warmup] Opened the For You feed.');
    this.change();
    await this.checkLogin(page);
    return { ok: true };
  }

  async openVideo(url) {
    if (!/^https:\/\/www\.tiktok\.com\/@[^/]+\/video\/\d+/.test(url || '')) return { ok: false, message: 'Not a TikTok video link' };
    const page = await this.ensurePage();
    await gotoSafe(page, url);
    await page.bringToFront().catch(() => {});
    return { ok: true };
  }

  async checkLogin(page) {
    await sleep(3000);
    if (/tiktok\.com\/login/i.test(page.url())) this.addError('TikTok is not logged in in this Chrome - log in to see your own For You feed.');
    const ch = await detectChallenge(page).catch(() => null);
    if (ch) this.addError(`${ch} on TikTok - please solve it in Chrome.`);
  }

  // ---------- comments: only with the user's explicit approval ----------
  // target: a video URL from the list, or 'current' = the video open in the warmup tab.
  async comment(target, text, { approved } = {}) {
    if (!approved) return { ok: false, message: 'A comment is only posted after you approve it.' };
    if (!QUICK_COMMENTS.includes(text)) return { ok: false, message: 'Choose one of the short comments.' };
    const wait = this.lastCommentAt + MIN_COMMENT_GAP_MS - this.now();
    if (wait > 0) return { ok: false, message: `Please wait ${Math.ceil(wait / 1000)} s before the next comment.` };
    try {
      const page = await this.ensurePage();
      let url = target === 'current' ? page.url() : target;
      if (target !== 'current' && page.url().split('?')[0] !== String(target).split('?')[0]) await this.openVideo(target);
      url = page.url();
      const m = url.match(/\/video\/(\d+)/);
      if (!m) return { ok: false, message: 'Open a video first (click it in TikTok), then comment.' };
      const key = `${m[1]}|${text}`;
      if (this.commented.has(key)) return { ok: false, message: 'You already posted this comment on this video.' };

      const input = page.locator('[data-e2e="comment-input"] [contenteditable="true"], div[contenteditable="true"][data-e2e*="comment"], [data-e2e="comment-input"] div[contenteditable]').filter({ visible: true }).first();
      await waitUntil(page, () => visible(input), { timeout: 30000, label: 'TikTok comment box', site: 'TikTok' });
      await safeClick(page, input, 'TikTok comment box');
      await page.keyboard.insertText(text);
      await sleep(600);
      const post = page.locator('[data-e2e="comment-post"]').or(page.getByRole('button', { name: /^post$/i })).filter({ visible: true }).first();
      await safeClick(page, post, 'TikTok comment "Post" button');
      // Confirm it appears in the comment list.
      const posted = await waitUntil(page, async () => (await page.locator('[data-e2e^="comment-level"], [data-e2e="comment-list"]').filter({ hasText: text }).count()) > 0,
        { timeout: 20000, label: 'posted comment', site: 'TikTok' }).then(() => true).catch(() => false);
      if (!posted) return { ok: false, message: 'TikTok did not show the comment - it may not have been posted.' };
      this.lastCommentAt = this.now();
      this.commented.add(key);
      this.comments.unshift({ at: this.now(), text, url });
      this.log.info(`[warmup] Comment "${text}" posted (approved by you) on ${url}`);
      this.change();
      return { ok: true };
    } catch (e) {
      this.addError(`Comment failed: ${e.message}`);
      return { ok: false, message: e.message.split('\n')[0] };
    }
  }

  relevantCount() { return [...this.videos.values()].filter((v) => v.relevant).length; }

  snapshot() {
    const vids = [...this.videos.values()];
    const relevant = vids.filter((v) => v.relevant).sort((a, b) => b.matches.length - a.matches.length || b.views - a.views);
    return {
      state: this.state,
      on: this.state === 'running' || this.state === 'paused',
      message: this.message,
      durationMs: SESSION_MS,
      remainingMs: this.state === 'idle' ? SESSION_MS : this.remainingMs(),
      elapsedMs: SESSION_MS - (this.state === 'idle' ? SESSION_MS : this.remainingMs()),
      startedAt: this.startedAt,
      discovered: vids.length,
      relevant: relevant.length,
      videos: relevant.slice(0, 15).map(({ id, author, desc, url, matches, source, views }) => ({ id, author, desc, url, matches: matches.slice(0, 4), source, views })),
      searches: this.searches.slice(0, 5),
      comments: this.comments.slice(0, 10),
      quickComments: QUICK_COMMENTS,
      errors: this.errors.slice(0, 8),
    };
  }
}

module.exports = { Warmup, extractVideos, nicheMatches, NICHE_SEARCH_TERMS, QUICK_COMMENTS, SESSION_MS };
