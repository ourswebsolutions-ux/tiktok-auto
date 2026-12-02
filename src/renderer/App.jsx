import React, { useCallback, useEffect, useState } from 'react';

const api = window.api;

// Post status shown in the schedule list (real states from the two workers - nothing invented).
function postLabel(h, mode) {
  const retry = !!h.error;
  switch (h.status) {
    case 'scheduled': return retry ? ['Temporarily failed - retrying', 'retry'] : ['Waiting for image', 'scheduled'];
    case 'generating': return ['Generating image', 'generating'];
    case 'ready': return retry ? ['Retrying upload', 'retry'] : ['Image ready - waiting for upload', 'ready'];
    case 'uploading': return ['Uploading to TikTok', 'uploading'];
    case 'posting': return [mode === 'tiktok' ? 'Scheduling on TikTok' : 'Publishing', 'uploading'];
    case 'unverified': return ['Uploading again', 'retry'];
    case 'tiktok_scheduled': return ['Successfully scheduled', 'tiktok_scheduled'];
    case 'published': return ['Published', 'published'];
    case 'failed': return ['Failed', 'failed'];
    case 'missed': return ['Missed', 'missed'];
    case 'cancelled': return ['Cancelled', 'cancelled'];
    default: return [h.status, h.status];
  }
}

const fmtDate = (t) => (t ? new Date(t).toLocaleDateString(undefined, { day: '2-digit', month: 'short', year: 'numeric' }) : '');
const fmtTime = (t) => (t ? new Date(t).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }) : '');

function statusLine(state) {
  const s = state.status;
  if (s.phase === 'attention') return { tone: 'warn', title: 'Needs your attention', text: s.message || 'Action needed in Chrome' };
  if (s.phase === 'chrome') return { tone: 'warn', title: 'Waiting for Chrome', text: s.message || 'Chrome is not reachable' };
  if (s.phase === 'connecting') return { tone: 'busy', title: 'Connecting', text: s.step || 'Connecting to your Chrome...' };
  if (s.phase === 'stopping') return { tone: 'busy', title: 'Stopping', text: 'Finishing the current step...' };
  if (state.running) {
    const sw = state.switches || {};
    const what = sw.generate && sw.upload ? 'Generating and uploading' : sw.generate ? 'Generating and saving images only (upload is off)' : 'Uploading already generated posts only (generation is off)';
    const mode = state.schedulingMode === 'tiktok' ? 'TikTok-Based scheduling' : 'Software-Based scheduling';
    return { tone: 'ok', title: 'Running', text: `${what} · ${mode}` };
  }
  return { tone: 'off', title: 'Paused', text: 'Both switches are off - turn on Generate images and/or Auto upload to TikTok' };
}

// Large on/off switch used for the two automation switches.
function Switch({ label, on, onChange, disabled }) {
  return (
    <button type="button" role="switch" aria-checked={on} disabled={disabled} title={disabled ? 'Controlled by the automation cycle' : ''} className={`switch ${on ? 'on' : ''}`} onClick={() => onChange(!on)}>
      <span className="track"><span className="knob" /></span>
      <span className="switch-label">{label}<small>{on ? 'ON' : 'OFF'}</small></span>
    </button>
  );
}

const fmtClock = (ms) => {
  const t = Math.max(0, Math.round(ms / 1000));
  return `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`;
};

const WARMUP_STATE = {
  idle: ['Not started', 'off'],
  running: ['Running', 'ok'],
  paused: ['Paused', 'warn'],
  completed: ['Completed', 'busy'],
  stopped: ['Stopped', 'off'],
};

// TikTok Warmup: the user watches; the app opens niche searches, shows matching videos, counts down 30 minutes and
// posts a short comment only after the user confirms it.
function WarmupCard({ w, onNotice, refresh }) {
  const [pick, setPick] = useState({});
  const [label, tone] = WARMUP_STATE[w.state] || ['Not started', 'off'];
  const active = w.state === 'running' || w.state === 'paused';
  const pct = Math.min(100, (w.elapsedMs / w.durationMs) * 100);
  const act = async (p) => { const r = await p; if (r && r.ok === false && r.message) onNotice({ tone: 'warn', title: r.message }); refresh(); };
  const comment = async (target, text, who) => {
    if (!window.confirm(`Post the comment "${text}" on ${who}? It is posted from your TikTok account.`)) return;
    const r = await window.api.warmupComment(target, text, true);
    onNotice(r.ok ? { tone: 'ok', title: `Comment "${text}" posted` } : { tone: 'warn', title: r.message || 'Comment not posted' });
    refresh();
  };
  return (
    <section className="card warmup">
      <div className="warmup-head">
        <div>
          <h2>TikTok Warmup <span className={`pill ${tone}`}>{label}</span></h2>
          <p className="hint">You watch the videos yourself - the app opens niche searches, shows matching videos and posts a short comment only when you approve it. Nothing is liked, watched or commented automatically.</p>
        </div>
        <div className="countdown">
          <span className="clock">{fmtClock(w.remainingMs)}</span>
          <span className="muted">remaining of {Math.round(w.durationMs / 60000)} min</span>
        </div>
      </div>
      <div className="bar"><span style={{ width: `${pct}%` }} /></div>
      <div className="warmup-stats">
        <span><strong>{w.relevant}</strong> relevant videos discovered</span>
        <span><strong>{w.discovered}</strong> videos seen in TikTok's lists</span>
        <span>Session: <strong>{fmtClock(w.elapsedMs)}</strong> of {fmtClock(w.durationMs)}</span>
        {w.state === 'completed' && <span className="ok-text">Session completed ✓</span>}
        {w.message && <span className="muted">{w.message}</span>}
      </div>
      {active && (
        <div className="warmup-actions">
          {w.state === 'running'
            ? <button className="btn small" onClick={() => act(window.api.warmupPause())}>Pause</button>
            : <button className="btn small primary" onClick={() => act(window.api.warmupResume())}>Resume</button>}
          <button className="btn small" disabled={w.state !== 'running'} onClick={() => act(window.api.warmupSearch())}>Next niche search</button>
          <button className="btn small" disabled={w.state !== 'running'} onClick={() => act(window.api.warmupForYou())}>Open For You feed</button>
          <span className="comment-current">
            Comment on the video open in TikTok:
            {w.quickComments.map((c) => <button key={c} className="chip" onClick={() => comment('current', c, 'the video open in your TikTok tab')}>{c}</button>)}
          </span>
        </div>
      )}
      {w.videos.length > 0 && (
        <ul className="warmup-videos">
          {w.videos.map((v) => (
            <li key={v.id}>
              <div className="vid-text">
                <strong>@{v.author}</strong> <span className="muted">· {v.source}{v.views ? ` · ${v.views.toLocaleString()} views` : ''}</span>
                <span className="vid-desc">{v.desc || '(no description)'}</span>
                <span className="tags">{v.matches.map((m) => `#${m}`).join(' ')}</span>
              </div>
              <div className="vid-actions">
                <button className="btn small" onClick={() => act(window.api.warmupOpen(v.url))}>Open</button>
                <select value={pick[v.id] || ''} onChange={(e) => setPick({ ...pick, [v.id]: e.target.value })}>
                  <option value="">Comment...</option>
                  {w.quickComments.map((c) => <option key={c} value={c}>{c}</option>)}
                </select>
                <button className="btn small" disabled={!pick[v.id]} onClick={() => comment(v.url, pick[v.id], `@${v.author}'s video`)}>Post</button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {w.errors.length > 0 && (
        <details className="warmup-errors">
          <summary>Error log ({w.errors.length})</summary>
          <ul>{w.errors.map((e, i) => <li key={i}><span className="muted">{new Date(e.at).toLocaleTimeString()}</span> {e.message}</li>)}</ul>
        </details>
      )}
    </section>
  );
}

// Automation cycle: schedule on TikTok until TikTok's schedule is full, then generate new images, then schedule again.
function CycleBar({ state, onNotice, refresh }) {
  const c = state.cycle || { state: 'off', phase: '' };
  const cap = state.capacity || {};
  const run = async (p) => { const r = await p; if (r && r.ok === false && r.message) onNotice({ tone: 'warn', title: r.message, text: r.instructions }); refresh(); };
  const phaseText = c.state === 'off' ? 'Off - use Start for the automatic cycle, or the switches below for manual control'
    : c.state === 'paused' ? 'Paused'
      : c.phase === 'scheduling' ? 'Phase A: scheduling ready posts on TikTok' : 'Phase B: generating new images in ChatGPT';
  return (
    <div className="cycle">
      <div className="cycle-info">
        <strong>Automation cycle</strong>
        <span className={`pill ${c.state === 'running' ? 'ok' : c.state === 'paused' ? 'warn' : 'off'}`}>{c.state === 'running' ? 'Running' : c.state === 'paused' ? 'Paused' : 'Off'}</span>
        <span className="muted">{phaseText}</span>
        <span className={cap.full ? 'warn-text' : 'muted'}>
          TikTok capacity: {cap.full ? `full (${cap.message || 'limit reached'}) - re-check ${cap.recheckAt ? new Date(cap.recheckAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : ''}` : `available · ${cap.scheduled || 0} scheduled`}
        </span>
      </div>
      <div className="cycle-actions">
        {c.state === 'off' && <button className="btn primary" onClick={() => run(window.api.cycleStart())}>Start</button>}
        {c.state === 'running' && <button className="btn" onClick={() => run(window.api.cyclePause())}>Pause</button>}
        {c.state === 'paused' && <button className="btn primary" onClick={() => run(window.api.cycleResume())}>Resume</button>}
        {c.state !== 'off' && <button className="btn stop" onClick={() => run(window.api.cycleStop())}>Stop</button>}
      </div>
    </div>
  );
}

// TikTok account (reset for a new account), Gemini clean-up and recommended posting times (PKT).
function AccountCard({ state, onNotice, refresh }) {
  const [busy, setBusy] = useState('');
  const [proposal, setProposal] = useState(null);
  const acct = state.account || { name: 'default' };
  const pt = state.postingTimes;
  const times = (pt && pt.times) || [];
  const shown = acct.name === 'default' ? 'first account' : /^account-\d+$/.test(acct.name) ? 'new account (after reset)' : `@${acct.name}`;

  const reset = async () => {
    // Resets at once: no TikTok check and no confirmation. Posts go to whatever account is logged in in Chrome.
    setBusy('reset');
    try {
      const r = await window.api.resetAccount('');
      onNotice(r.ok ? { tone: 'ok', title: `Reset done: ${r.requeued} post(s) queued again, ${r.pending} pending post(s) re-planned - publishing starts now.` } : { tone: 'warn', title: r.message });
    } finally { setBusy(''); refresh(); }
  };

  const removeGemini = async () => {
    if (!window.confirm(`Remove ${state.geminiRemovable} Gemini-generated post(s)?\n\nOnly posts made by Gemini that are not on TikTok are removed (with their image files). ChatGPT posts are not touched.`)) return;
    const r = await window.api.removeGeminiPosts();
    onNotice({ tone: 'ok', title: `${r.removed} Gemini post(s) removed` });
    refresh();
  };

  const deleteAll = async () => {
    const n = (state.overview && state.overview.imagesGenerated) || 0;
    if (!window.confirm(`Delete ALL generated images (${n})?\n\nAll image files and all posts that are not on TikTok yet are deleted. You can then generate new ones with ChatGPT and upload them again.\n\nKept: history of posts already on TikTok, prompts, settings.\n\nThis cannot be undone.`)) return;
    const withExport = window.confirm('Also delete the copies in your Export folder (Documents/TikTok Auto Poster Export)?\n\nOK = delete them too, Cancel = keep the Export copies.');
    const r = await window.api.deleteAllImages(withExport);
    onNotice(r.ok ? { tone: 'ok', title: `All generated images deleted: ${r.removed} post(s), ${r.files} file(s). Turn on Generate images to create new ones.` } : { tone: 'warn', title: r.message });
    refresh();
  };

  const findTimes = async () => {
    setBusy('times');
    try { setProposal(await window.api.recommendTimes()); } finally { setBusy(''); }
  };

  return (
    <section className="card account">
      <h2>TikTok account &amp; posting times</h2>
      <div className="account-grid">
        <div>
          <label>Current TikTok account</label>
          <p><strong>{shown}</strong>{acct.detected && acct.detected !== acct.name ? <span className="muted"> · last detected in Chrome: @{acct.detected}</span> : null}</p>
          <button className="btn small" disabled={!!busy} onClick={reset}>{busy === 'reset' ? 'Resetting...' : 'Reset for New TikTok Account'}</button>
        </div>
        <div>
          <label>Clean-up</label>
          <p><strong>{state.geminiRemovable || 0}</strong> <span className="muted">not on TikTok (removable)</span></p>
          <button className="btn small danger" disabled={!state.geminiRemovable} onClick={removeGemini}>Remove Gemini-generated Posts</button>
          <p className="muted small-text">Start completely fresh (e.g. for a new account):</p>
          <button className="btn small danger" onClick={deleteAll}>Delete All Generated Images</button>
        </div>
        <div>
          <label>Posting times (Pakistan time, PKT)</label>
          <Switch
            label="Ask ChatGPT every day"
            on={!!(pt && pt.fromChatGPT)}
            onChange={async (v) => { await window.api.setTimesFromChatGPT(v); refresh(); }}
          />
          {pt && pt.fromChatGPT ? (
            <div className="chatgpt-times">
              {pt.asking && <p className="muted">Asking ChatGPT for the best times...</p>}
              {pt.byDay.length ? pt.byDay.map((d) => (
                <p key={d.day}><span className="muted">{d.day}:</span> {d.times.map((t) => <span key={t} className="chip static">{t}</span>)}</p>
              )) : !pt.asking && <p className="muted">ChatGPT is asked before the day's posts are scheduled{times.length ? ' (until then: your saved times)' : ''}.</p>}
              {pt.reason && <p className="muted small-text">ChatGPT: {pt.reason}</p>}
            </div>
          ) : (
            <p>{times.length ? times.map((t) => <span key={t} className="chip static">{t}</span>) : <span className="muted">Automatic (spread over 24 hours)</span>}</p>
          )}
          <button className="btn small" disabled={!!busy} onClick={findTimes}>{busy === 'times' ? 'Checking TikTok analytics...' : 'Recommended Posting Times'}</button>
        </div>
      </div>
      {proposal && (
        <div className={`banner ${proposal.source === 'analytics' ? 'ok' : 'info'} proposal`}>
          <div>
            <strong>Suggested {proposal.times.length} daily posting times (PKT): {proposal.times.join(', ')}</strong>
            <p>{proposal.label}</p>
          </div>
          <div className="proposal-actions">
            <button className="btn primary small" onClick={async () => { await window.api.applyTimes(proposal.times, proposal.source); setProposal(null); onNotice({ tone: 'ok', title: `Posting times set: ${proposal.times.join(', ')} (PKT)` }); refresh(); }}>Apply</button>
            <button className="btn small" onClick={() => setProposal(null)}>Cancel</button>
            {times.length > 0 && <button className="btn small" onClick={async () => { await window.api.applyTimes([], 'manual'); setProposal(null); refresh(); }}>Use automatic spread</button>}
          </div>
        </div>
      )}
    </section>
  );
}

const WORKER_STATE = {
  working: ['Working', 'busy'],
  idle: ['Idle', 'ok'],
  waiting: ['Waiting', 'off'],
  paused: ['Paused', 'warn'],
  attention: ['Needs you', 'warn'],
};

// One live status card per worker (image generation / TikTok upload). A progress bar only appears when the website
// itself reports a percentage.
function WorkerCard({ icon, title, worker, running, footer, tabs }) {
  const [label, tone] = running ? (WORKER_STATE[worker.state] || ['Idle', 'ok']) : ['Off', 'off'];
  const pct = (worker.text || '').match(/(\d{1,3})%/);
  return (
    <div className={`worker ${running ? tone : 'off'}`}>
      <div className="worker-head">
        <span className="worker-icon" aria-hidden>{icon}</span>
        <strong>{title}</strong>
        <span className={`pill ${running ? tone : 'off'}`}>{label}</span>
      </div>
      <p className="worker-text">
        {running ? (worker.text || (worker.state === 'idle' ? 'Nothing to do right now' : '...')) : 'Switched off'}
        {worker.postId ? <span className="muted"> · post #{worker.postId}</span> : null}
      </p>
      {running && pct && <div className="bar"><span style={{ width: `${Math.min(100, Number(pct[1]))}%` }} /></div>}
      {running && tabs && tabs.length > 1 && (
        <ul className="tabs-list">
          {tabs.map((t) => {
            const [tl, tt] = WORKER_STATE[t.state] || ['Idle', 'ok'];
            return (
              <li key={t.key}>
                <span className={`pill ${tt}`}>{tl}</span>
                <span className="tab-name">Tab {Number(t.key.slice(4)) + 1}</span>
                <span className="tab-text">{t.text || 'Waiting for the next post'}{t.postId ? ` · post #${t.postId}` : ''}</span>
              </li>
            );
          })}
        </ul>
      )}
      <p className="worker-foot">{footer}</p>
    </div>
  );
}

function updateText(appInfo) {
  if (!appInfo) return '';
  const u = appInfo.update;
  const v = `v${appInfo.version}`;
  if (!u) return v;
  if (u.status === 'checking') return `${v} · checking for updates...`;
  if (u.status === 'up-to-date') return `${v} · up to date`;
  if (u.status === 'downloading') return `${v} · downloading update ${u.version || ''} ${u.progress != null ? `(${u.progress}%)` : ''}`;
  if (u.status === 'ready') return `${v} · update ${u.version} installs automatically when idle`;
  if (u.status === 'error') return `${v} · update check failed`;
  return v;
}

// Local image file -> URL the dashboard can display (Windows and Linux paths).
const fileUrl = (p) => encodeURI(`file://${p.startsWith('/') ? '' : '/'}${p.replace(/\\/g, '/')}`).replace(/#/g, '%23');

// Errors are shown short (internal details, screenshot paths stay in the tooltip and logs).
const shortError = (e) => {
  const clean = String(e).replace(/\s*\[screenshot:[^\]]*\]/, '').replace(/\s*\(waiting for [^)]*\)/, '');
  return clean.length > 140 ? `${clean.slice(0, 140)}…` : clean;
};

function PromptItem({ prompt, onSave, onDelete }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(prompt.text);
  useEffect(() => setText(prompt.text), [prompt.text]);
  if (editing) {
    return (
      <li className="prompt editing">
        <textarea value={text} onChange={(e) => setText(e.target.value)} rows={3} autoFocus />
        <div className="row-actions">
          <button className="btn primary small" onClick={async () => { await onSave(prompt.id, text); setEditing(false); }}>Save</button>
          <button className="btn small" onClick={() => { setText(prompt.text); setEditing(false); }}>Cancel</button>
        </div>
      </li>
    );
  }
  return (
    <li className="prompt">
      <p className="prompt-text" title="Click Edit to see or change the full prompt">{prompt.text}</p>
      <div className="row-actions">
        <button className="btn small" onClick={() => setEditing(true)}>Edit</button>
        <button className="btn small danger" onClick={() => { if (confirm('Delete this prompt?')) onDelete(prompt.id); }}>Delete</button>
      </div>
    </li>
  );
}

// Full-size view of a post's image: click outside / Esc closes, arrows go to the previous / next image.
function ImageViewer({ posts, id, onChange, onClose }) {
  const withImg = posts.filter((p) => p.image_path);
  const i = withImg.findIndex((p) => p.id === id);
  const p = withImg[i];
  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') onClose();
      if (e.key === 'ArrowLeft' && i > 0) onChange(withImg[i - 1].id);
      if (e.key === 'ArrowRight' && i < withImg.length - 1) onChange(withImg[i + 1].id);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });
  if (!p) return null;
  const t = p.published_at || p.slot_at || p.scheduled_at;
  return (
    <div className="viewer" role="dialog" aria-modal="true" aria-label="Post image" onClick={onClose}>
      <div className="viewer-body" onClick={(e) => e.stopPropagation()}>
        <button type="button" className="viewer-close" aria-label="Close" onClick={onClose}>×</button>
        <div className="viewer-stage">
          <button type="button" className="viewer-nav" aria-label="Previous image" disabled={i <= 0} onClick={() => onChange(withImg[i - 1].id)}>‹</button>
          <img className="viewer-img" src={fileUrl(p.image_path)} alt={p.title || p.idea || 'Generated image'} />
          <button type="button" className="viewer-nav" aria-label="Next image" disabled={i >= withImg.length - 1} onClick={() => onChange(withImg[i + 1].id)}>›</button>
        </div>
        <div className="viewer-info">
          <span className="muted">{fmtDate(t)} · {fmtTime(t)} · {i + 1} / {withImg.length}</span>
          {p.title && <strong>{p.title}</strong>}
          {p.caption && <span>{p.caption}</span>}
          {p.hashtags && p.hashtags.length > 0 && <span className="tags">{p.hashtags.join(' ')}</span>}
        </div>
      </div>
    </div>
  );
}

export default function App() {
  const [state, setState] = useState(null);
  const [newPrompt, setNewPrompt] = useState('');
  const [qty, setQty] = useState('');
  const [notice, setNotice] = useState(null); // { tone, title, text }
  const [checking, setChecking] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [tabsInput, setTabsInput] = useState('');
  const [zipBusy, setZipBusy] = useState(''); // label of the running export
  const [viewer, setViewer] = useState(null); // post id shown full size
  const [zipMsg, setZipMsg] = useState('');

  const refresh = useCallback(async () => {
    const s = await api.getState();
    setState(s);
    setQty((q) => (q === '' ? String(s.dailyQuantity) : q));
    setTabsInput((t) => (t === '' && s.genMode ? String(s.genMode.tabs) : t));
  }, []);

  useEffect(() => {
    refresh();
    const off = api.onChange(refresh);
    const t = setInterval(refresh, 5000);
    return () => { off(); clearInterval(t); };
  }, [refresh]);

  if (!state) return <div className="loading">Loading...</div>;
  const st = statusLine(state);
  const s = state.status;

  const saveQty = async (value) => {
    const r = await api.setDailyQuantity(value);
    setQty(String(r.value));
  };

  // The two independent switches (both off = automation paused).
  const toggle = async (which, on) => {
    await saveQty(qty);
    setNotice(null);
    const r = which === 'generate' ? await api.setGenerate(on) : await api.setUpload(on);
    if (r && !r.ok && r.message) setNotice({ tone: 'warn', title: r.message, text: r.instructions });
    refresh();
  };

  const check = async () => {
    setChecking(true);
    setNotice({ tone: 'info', title: 'Checking your Chrome, ChatGPT and TikTok...', text: 'Two tabs open briefly in your Chrome and close again. If Chrome asks "Allow remote debugging?", click Allow.' });
    try {
      const r = await api.checkChrome();
      if (r.ai) {
        setNotice({
          tone: r.ok ? 'ok' : 'warn',
          title: r.ok ? 'Connected to your everyday Chrome' : 'Chrome connected, but something needs attention',
          text: `${r.aiName}: ${r.ai.ok ? 'OK' : 'Problem'} - ${r.ai.detail}\nTikTok: ${r.tiktok.ok ? 'OK' : 'Problem'} - ${r.tiktok.detail}`,
        });
      } else {
        setNotice({ tone: 'warn', title: r.message, text: r.instructions });
      }
    } finally {
      setChecking(false);
      refresh();
    }
  };

  const q = state.queue || { waitingForImage: 0, generating: 0, ready: 0, uploading: 0 };
  const sw = state.switches || { generate: false, upload: false };
  const ov = state.overview || { imagesGenerated: 0, pendingUpload: 0, scheduledOnTikTok: 0, published: 0, publishedToday: 0 };
  const gm = state.genMode || { mode: 'single', tabs: 5, active: 1 };
  const cycleOn = !!(state.cycle && state.cycle.state !== 'off');
  const aiName = 'ChatGPT';

  return (
    <div className="app">
      <header>
        <div className="brand">
          <span className="logo" aria-hidden>▶</span>
          <h1>TikTok Auto Poster</h1>
          <span className="version" title={(state.app && state.app.update && state.app.update.message) || ''}>{updateText(state.app)}</span>
        </div>
      </header>

      {(s.phase === 'attention' || s.phase === 'chrome') && (
        <div className="banner warn">
          <div>
            <strong>{s.message}</strong>
            {s.phase === 'chrome' && s.instructions && <pre>{s.instructions}</pre>}
          </div>
          {s.phase === 'attention' && <button className="btn primary" onClick={() => api.resume().then(refresh)}>Resume</button>}
          {s.phase === 'chrome' && <button className="btn" disabled={checking} onClick={check}>Check Chrome</button>}
        </div>
      )}
      {notice && (
        <div className={`banner ${notice.tone}`}>
          <div>
            <strong>{notice.title}</strong>
            {notice.text && <pre>{notice.text}</pre>}
          </div>
          <button className="btn small" onClick={() => setNotice(null)}>Dismiss</button>
        </div>
      )}

      <section className="card hero">
        <CycleBar state={state} onNotice={setNotice} refresh={refresh} />
        <div className="hero-top">
          <div className={`status-big ${st.tone}`}>
            <span className="dot" />
            <div>
              <strong>{st.title}</strong>
              <span>{st.text}</span>
            </div>
          </div>
          <div className="hero-actions">
            <Switch label="Generate images" on={sw.generate} disabled={cycleOn} onChange={(v) => toggle('generate', v)} />
            <Switch label="Auto upload to TikTok" on={sw.upload} disabled={cycleOn} onChange={(v) => toggle('upload', v)} />
            <Switch label="TikTok Warmup" on={!!(state.warmup && state.warmup.on)} onChange={async (v) => { setNotice(null); const r = await api.setWarmup(v); if (r && r.ok === false && r.message) setNotice({ tone: 'warn', title: r.message, text: r.instructions }); refresh(); }} />
            <button className="btn ghost" disabled={checking} onClick={check}>{checking ? 'Checking...' : 'Check Chrome'}</button>
          </div>
        </div>
        <div className="workers">
          <WorkerCard
            icon="🖼"
            title={`Image generation · ${aiName} · ${gm.mode === 'multi' ? `${gm.active} tabs` : '1 tab'}`}
            tabs={state.genTabs}
            worker={state.workers ? state.workers.gen : {}}
            running={sw.generate}
            footer={`${q.waitingForImage} waiting for an image · ${q.generating} generating`}
          />
          <WorkerCard
            icon="⬆"
            title="TikTok upload"
            worker={state.workers ? state.workers.upload : {}}
            running={sw.upload}
            footer={`${q.ready} image(s) ready · ${q.uploading} uploading`}
          />
        </div>
      </section>

      <section className="stats">
        <div className="card stat"><span className="num">{ov.imagesGenerated}</span><span className="lbl">Images generated</span></div>
        <div className="card stat"><span className="num">{ov.pendingUpload}</span><span className="lbl">Posts pending upload</span></div>
        <div className={`card stat ${state.capacity && state.capacity.full ? 'limit-full' : ''}`}>
          <span className="num">{ov.scheduledOnTikTok}</span>
          <span className="lbl">Posts scheduled on TikTok{state.capacity && state.capacity.full ? ' · TikTok schedule full' : ''}</span>
        </div>
        <div className="card stat"><span className="num">{ov.published}</span><span className="lbl">Posts published{ov.publishedToday ? ` · ${ov.publishedToday} today` : ''}</span></div>
      </section>

      {state.warmup && <WarmupCard w={state.warmup} onNotice={setNotice} refresh={refresh} />}

      <AccountCard state={state} onNotice={setNotice} refresh={refresh} />

      <section className="card settings">
        <div className="setting">
          <label htmlFor="qty">Posts per day</label>
          <input
            id="qty"
            type="number"
            min={1}
            max={20}
            value={qty}
            onChange={(e) => setQty(e.target.value)}
            onBlur={() => saveQty(qty)}
          />
        </div>
        <div className="setting" role="radiogroup" aria-label="Generation mode">
          <label>Generation mode</label>
          <div className="segmented">
            <button type="button" role="radio" aria-checked={gm.mode !== 'multi'} className={gm.mode !== 'multi' ? 'on' : ''} onClick={() => api.setGenMode('single').then(refresh)}>Single tab</button>
            <button type="button" role="radio" aria-checked={gm.mode === 'multi'} className={gm.mode === 'multi' ? 'on' : ''} onClick={() => api.setGenMode('multi', gm.tabs).then(refresh)}>Multiple tabs</button>
          </div>
        </div>
        {gm.mode === 'multi' && (
          <div className="setting">
            <label htmlFor="tabs">How many ChatGPT tabs do you want to use?</label>
            <div className="tabs-count">
              <input
                id="tabs"
                type="number"
                min={2}
                max={10}
                value={tabsInput}
                onChange={(e) => setTabsInput(e.target.value)}
                onBlur={() => api.setGenMode('multi', tabsInput).then((r) => { setTabsInput(String(r.tabs)); refresh(); })}
              />
              <strong>{gm.tabs} tabs</strong>
            </div>
          </div>
        )}
        <div className="setting" role="radiogroup" aria-label="Sound on posts">
          <label>Sound</label>
          <div className="segmented">
            <button type="button" role="radio" aria-checked={state.soundStyle !== 'music'} className={state.soundStyle !== 'music' ? 'on' : ''} onClick={() => api.setSoundStyle('urdu').then(refresh)}>Urdu motivation</button>
            <button type="button" role="radio" aria-checked={state.soundStyle === 'music'} className={state.soundStyle === 'music' ? 'on' : ''} onClick={() => api.setSoundStyle('music').then(refresh)}>Music</button>
          </div>
        </div>
        <div className="setting" role="radiogroup" aria-label="Scheduling">
          <label>Scheduling</label>
          <div className="segmented">
            <button type="button" role="radio" aria-checked={state.schedulingMode !== 'tiktok'} className={state.schedulingMode !== 'tiktok' ? 'on' : ''} onClick={() => api.setSchedulingMode('software').then(refresh)}>Software-Based</button>
            <button type="button" role="radio" aria-checked={state.schedulingMode === 'tiktok'} className={state.schedulingMode === 'tiktok' ? 'on' : ''} onClick={() => api.setSchedulingMode('tiktok').then(refresh)}>TikTok-Based</button>
          </div>
        </div>
        <div className="setting">
          <label>Export folder</label>
          <div className="export-actions">
            <button className="btn small" onClick={() => api.openExport()} title={state.exportDir || ''}>Open export folder</button>
            {[
              [true, 'Export new only (ZIP)', 'Only images that were not exported before'],
              [false, 'Export all (ZIP)', 'All generated images: already exported ones and new ones'],
            ].map(([onlyNew, label, title]) => (
              <button
                key={label}
                className={`btn small ${onlyNew ? 'primary' : ''}`}
                disabled={!!zipBusy}
                title={title}
                onClick={async () => {
                  setZipBusy(label);
                  try {
                    const r = await api.exportZip(onlyNew);
                    setZipMsg(r.ok ? `ZIP saved: ${r.count} ${onlyNew ? 'new ' : ''}PNG images - ${r.file}` : r.message);
                  } catch (e) {
                    setZipMsg(`Export failed: ${e.message}`);
                  } finally { setZipBusy(''); }
                }}
              >{zipBusy === label ? 'Creating ZIP…' : label}</button>
            ))}
          </div>
        </div>
        {zipMsg && <p className="hint">{zipMsg}</p>}
        <p className="hint">
          {state.schedulingMode === 'tiktok'
            ? 'Images are generated continuously and every ready post is scheduled on TikTok for its calculated time (next 10 days, TikTok\'s maximum).'
            : 'Images are generated ahead of time; each post is published at its calculated time, spread across the full 24 hours.'}
        </p>
      </section>

      <section className="card">
        <h2>Prompts</h2>
        <form
          className="add-prompt"
          onSubmit={async (e) => {
            e.preventDefault();
            if (!newPrompt.trim()) return;
            await api.addPrompt(newPrompt);
            setNewPrompt('');
            refresh();
          }}
        >
          <textarea
            placeholder="e.g. Motivational quotes for young entrepreneurs with cinematic, moody visuals"
            value={newPrompt}
            rows={2}
            onChange={(e) => setNewPrompt(e.target.value)}
          />
          <button className="btn primary" type="submit" disabled={!newPrompt.trim()}>Add</button>
        </form>
        {state.prompts.length === 0
          ? <p className="empty">No prompts yet. Add at least one to start.</p>
          : (
            <ul className="prompts">
              {state.prompts.map((p) => (
                <PromptItem
                  key={p.id}
                  prompt={p}
                  onSave={async (id, text) => { await api.updatePrompt(id, text); refresh(); }}
                  onDelete={async (id) => { await api.deletePrompt(id); refresh(); }}
                />
              ))}
            </ul>
          )}
      </section>

      <section className="card">
        <h2>Posting schedule</h2>
        {state.history.length === 0 ? <p className="empty">Nothing waiting - published posts are counted above.</p> : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr><th>Image</th><th>Caption</th><th>Status</th><th /></tr>
              </thead>
              <tbody>
                {(showAll ? state.history : state.history.slice(0, 5)).map((h) => {
                  return (
                    <tr key={h.id}>
                      <td>{h.image_path
                        ? (
                          <button type="button" className="thumb-btn" title="Click to view the image" aria-label={`View image of post ${h.id}`} onClick={() => setViewer(h.id)}>
                            <img className="thumb" src={fileUrl(h.image_path)} alt="" loading="lazy" />
                          </button>
                        )
                        : <span className="thumb empty-thumb" />}</td>
                      <td className="caption"><div className="cap">
                        {h.title && <strong>{h.title}</strong>}
                        <span>{h.caption || <em className="muted">Image will be generated automatically</em>}</span>
                        {h.hashtags.length > 0 && <span className="tags">{h.hashtags.join(' ')}</span>}
                        {h.sound_title && <span className="sound" title={h.sound_evidence || ''}>♪ {h.sound_title}</span>}
                        {h.error && h.status !== 'published' && <span className="error" title={h.error}>{shortError(h.error)}</span>}
                      </div></td>
                      <td>{(() => { const [label, cls] = postLabel(h, state.schedulingMode); return <span className={`badge ${cls}`}>{label}</span>; })()}</td>
                      <td>
                        {!['generating', 'uploading', 'posting'].includes(h.status) && (
                          <button
                            className="btn small danger"
                            title="Remove this post - it will never be scheduled or uploaded"
                            onClick={async () => {
                              const r = await api.removePost(h.id);
                              if (!r.ok) setNotice({ tone: 'warn', title: r.message });
                              refresh();
                            }}
                          >
                            Remove
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {viewer !== null && (
              <ImageViewer posts={showAll ? state.history : state.history.slice(0, 5)} id={viewer} onChange={setViewer} onClose={() => setViewer(null)} />
            )}
            {state.history.length > 5 && (
              <button className="link more" onClick={() => setShowAll((v) => !v)}>
                {showAll ? 'Show less' : `Show all (${state.history.length})`}
              </button>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
