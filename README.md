# TikTok Auto Poster

Add prompts → set posts per day → **Start Automation**. For every scheduled post the app works inside **your own
everyday Chrome** (your existing logins):

1. opens **ChatGPT** and sends **your prompt exactly as you wrote it** – nothing is added or changed, so if your prompt
   asks for text on the image, a style, a language etc., ChatGPT gets exactly that – and saves the generated **image**,
2. in the same chat asks ChatGPT for a title, caption, hashtags and music keywords **for that image** (following your
   prompt if it says anything about captions/hashtags; checked against earlier posts so nothing repeats),
3. opens **TikTok Studio** and uploads the image as a photo post,
4. picks a **relevant, popular sound** (see below) and attaches it,
5. enters title, caption and hashtags, switches on TikTok's *AI-generated content* label and verifies everything,
6. clicks **Post** (or **Schedule**) and only counts the post as done when TikTok confirms it right after the click.

No API keys, no paid integrations, no passwords stored.

## Download

Get the latest version from **[Releases](https://github.com/ourswebsolutions-ux/tiktok-auto/releases/latest)**:

| System | File | Install |
| --- | --- | --- |
| Windows 10/11 | `TikTok-Auto-Poster-<version>-win-x64.exe` | Run it (one-click installer). Windows SmartScreen may warn because the app isn't code-signed: *More info → Run anyway*. |
| Linux (x64) | `TikTok-Auto-Poster-<version>-linux-x86_64.AppImage` | `chmod +x TikTok-Auto-Poster-*.AppImage` then run it. Needs `libfuse2` (`sudo apt install libfuse2`). |

### Automatic updates

Installed apps check GitHub for a new release on start-up and **every minute**. A new version is downloaded in the
background and installed automatically **as soon as the automation is idle** (never in the middle of a post); the app
restarts and continues where it left off. The current version and update status are shown at the top of the dashboard,
and the tray menu has *Check for Updates*.

## Connect your everyday Chrome (one-time)

The app **never launches its own browser and never creates a profile**. It connects to the Chrome you already use via
the DevTools protocol (Playwright `connectOverCDP`, port **9222**) and works in new tabs that it opens and closes
itself. Your other tabs, profile data and cookies are never touched, read or exported.

Use either option:

- **Recommended:** in Chrome open `chrome://inspect/#remote-debugging` and turn on **Allow remote debugging**. When the
  app connects, Chrome asks *"Allow remote debugging?"* – click **Allow**. This prompt is Chrome's own security
  protection for your everyday profile and cannot be turned off by any app. The app opens **one** connection and keeps
  it, so you are asked only when the app (re)starts – e.g. after booting or an update – or after Chrome was restarted,
  never for each post.
- or start Chrome with the flag `--remote-debugging-port=9222` (note: recent Chrome versions ignore this flag for the
  default profile, so the option above is usually needed).

Then make sure you are logged in to **chatgpt.com** and **tiktok.com** in that Chrome. Press *Check Chrome connection*
in the dashboard to verify. If Chrome isn't reachable, the app shows these instructions instead of doing anything.

> While remote debugging is enabled, any program on your computer can control that Chrome. Only enable it on a
> computer you trust.

## Using it

1. Add one or more prompts (used in rotation). Write them exactly as you would type them into ChatGPT, e.g.
   *"Create a vertical 9:16 image with a short motivational quote in bold white text on a cinematic background."*
   Each ChatGPT tab keeps one conversation and sends the prompt again for every post, asking for a completely new
   concept each time, so ChatGPT creates a new, different image every time.
2. Set **Posts per day** (1–20).
3. Press **Start Automation**.

Posting times are calculated automatically across the **full 24 hours** – no fixed posting hours. Example: 6 posts a
day ≈ one post every 4 hours (with a little randomness), at least 25 minutes apart. Starting in the middle of the day
spreads the remaining posts over the remaining hours. Failed posts are retried
(up to 3 attempts); a completely failed post gets a replacement slot (capped, so it can't loop).

Closing the window keeps the automation running in the background (tray icon: Open / Start / Stop / Check for Updates /
Quit). The app starts hidden when you log in to your computer and resumes the remaining posts of the day.
On GNOME, tray icons need the *AppIndicator* extension (`sudo apt install gnome-shell-extension-appindicator`).

## Image & caption: ChatGPT

Images and captions are created with **ChatGPT** (chatgpt.com) in your own logged-in Chrome: your prompt is sent
in the tab's own conversation (see *One conversation per tab* below), the image is captured (regenerated automatically
if it fails), then the title,
caption, hashtags and music keywords are written for that image. ChatGPT's image limit is detected and waited out.
(Gemini was removed. Older Gemini-made posts can be removed with *Remove Gemini-generated Posts* - see below.)

## Automation cycle: scheduling <-> image generation

*Start* in the **Automation cycle** bar runs everything automatically (TikTok-Based scheduling):

1. **Phase A - scheduling:** ready posts are scheduled on TikTok (at the posting times, PKT) until TikTok says its
   schedule is full. TikTok's real message is detected - the app has no fixed limit of its own. Then scheduling stops
   (no retry loop), progress is saved and you get a notification.
2. **Phase B - generation:** the ChatGPT tab(s) generate new posts (at least a small reserve) into *Pending upload*.
3. **Phase C - repeat:** as soon as TikTok has room again (a scheduled post went live, or at the hourly re-check) the
   app goes back to scheduling.

*Pause* / *Resume* / *Stop* control the cycle; while it runs, the two switches are controlled by it.

## TikTok account & posting times

- **Remove** (in the posting schedule): removes one unwanted post at once (no confirmation) - its image is deleted
  and it is never scheduled or uploaded.
- **View an image:** click a thumbnail in the posting schedule to see the image full size with its title, caption and
  hashtags; ‹ › (or the arrow keys) go to the previous / next image, Esc or a click outside closes it.
- **Remove Gemini-generated Posts:** removes all Gemini-made posts that are not on TikTok (with their image files);
  ChatGPT posts and posts already on TikTok are not touched.
- **Delete All Generated Images:** start completely fresh - deletes every generated image file and all posts that
  are not on TikTok yet (optionally also the copies in the Export folder). The history of posts already on TikTok,
  prompts and settings are kept; the planned posting slots are filled again by new ChatGPT images. Turn off Generate
  images / Auto upload (and the cycle) first.
- **Reset for New TikTok Account:** log in to the new account in Chrome first, then click Reset. It resets at once –
  no TikTok check and no confirmation dialog – queues every post that was on the previous account again for the new
  account and starts right away: the first post is published immediately, the rest are
  scheduled from today at the daily quantity (posts of the previous account no longer count), and *Auto upload* is
  switched on (or the automation cycle takes over if it is running). The previous account's history is kept (and no longer
  counted), generated images and settings are kept.
- **Ask ChatGPT every day** (on by default): before a day's posts are scheduled, the app asks ChatGPT for that
  date's best posting times for your daily quantity (audience in Pakistan, PKT, weekday, your niche) - one request for
  all upcoming days. The answer is checked (format, at least 30 minutes apart, exactly the daily quantity) and that
  day's posts that are not on TikTok yet move to those times. If ChatGPT does not answer, scheduling continues with
  the current times and ChatGPT is asked again an hour later.
- **Recommended Posting Times:** reads your follower activity in TikTok Studio Analytics when TikTok provides it;
  otherwise suggests clearly labelled general times for a Pakistan audience (PKT, UTC+5). Nothing changes until you
  press *Apply*; the planner then uses exactly these times every day.

## Scheduling: Software-Based or TikTok-Based

A switch on the dashboard selects how posts are scheduled. Content generation, posts per day and the calculated
posting times are the same in both modes, and automation runs continuously until you press **Stop**.

- **Software-Based** (default): the app publishes each post itself at its calculated time.
- **TikTok-Based**: the app generates and uploads the upcoming posts one by one right away and sets each one's time in
  TikTok's own *When to post → Schedule* option, so TikTok publishes them – even if the computer is off at that time.
  It keeps the **next 10 days** scheduled (TikTok does not allow scheduling further ahead) and adds a new day every
  day, so it keeps going all year as long as the app runs. Example: 12 posts/day = 120 posts queued on TikTok.
  TikTok needs a schedule time at least ~15 minutes ahead in 5-minute steps, so a time that is too close is moved to
  20 minutes from now and times are rounded up to the next 5 minutes. The history shows these posts as
  *Scheduled on TikTok*; they count as published once their time has passed. The first time, TikTok asks once to allow
  saving posts for scheduled posting – the app confirms that dialog.

## Two switches: Generate images / Auto upload to TikTok

| Generate images | Auto upload to TikTok | Result |
| --- | --- | --- |
| ON | OFF | Images + captions are generated and saved only (nothing goes to TikTok) |
| ON | ON | Generated and uploaded/scheduled automatically |
| OFF | ON | Only already generated, pending posts are uploaded |
| OFF | OFF | All automation paused |

- **Continuous generation:** with *Generate images* ON the app keeps creating new, unique posts 24/7 – when every
  planned post has its image it plans the next day and continues (safety cap: 1 year ahead). It never waits for
  TikTok and is not affected by TikTok's limit. Turning it OFF stops generation and retries immediately; turning it
  ON again continues with the existing queue.
- **Export folder:** every generated post is saved to *Documents/TikTok Auto Poster Export* – the image plus a
  `.txt` and `.json` with title, caption, hashtags, posting date and prompt (*Open export folder* on the dashboard).
- **Always PNG:** every image is saved as a PNG (if ChatGPT ever delivers a JPEG/WEBP it is converted first).
- **Export as ZIP:** packs images – **only the PNG files**, no text or JSON – into a ZIP in the export folder and shows
  the file. *Export new only* takes just the images that were never exported before (`TikTok-Images_new_<date>.zip`);
  *Export all* takes every generated image, already exported or not (`TikTok-Images_<date>.zip`). Both mark their
  images as exported. Images in ZIPs made by earlier versions count as exported if those ZIPs are still in the export
  folder. Removed posts are left out, and an image shared by several posts is exported once.
- **No upload limit in the app:** with *Auto upload* ON every ready post is uploaded (TikTok-Based: within
  TikTok's 10-day scheduling window). If TikTok itself refuses a post (for example its own limit), the app simply
  keeps retrying it.
- **No image from ChatGPT:** if it answers with text or fails, the app sends: *"Please generate the image anyway.
  Generate the actual image NOW. Do not provide explanations, suggestions, or text. I need the actual image output.
  Try again using a new original creative concept."* – and keeps retrying (with short pauses) until a real image file
  is received or Generate is switched OFF. Text is never saved as an image.
- Status cards: *Images generated*, *Posts pending upload*, *Posts scheduled on TikTok*, *Posts published*.

## Generation mode: single tab or multiple tabs in parallel

*Generation mode* on the dashboard:

- **Single tab** – one ChatGPT tab generates images one after another.
- **Multiple tabs** – "How many ChatGPT tabs do you want to use?" (2–10, default 5). Each tab is an independent
  image worker in your own Chrome: it takes the next post from one central queue (a post can never be taken by two
  tabs), sends that post's prompt in **its own conversation**, waits for a real image, exports it, and immediately takes
  the next post. A failing tab retries in the same tab after a short pause while the other tabs continue. The dashboard lists
  every tab and what it is doing.
- Ideas, captions and images are checked against all posts including the ones other tabs just finished, so parallel
  tabs never produce duplicates.
- **One conversation per tab:** a tab opens a ChatGPT chat once and keeps using it. The first image gets your prompt
  exactly as written; every next image is asked in the SAME chat with your prompt plus *"a completely NEW and original
  concept – different idea, design, composition, colours, headline/text and visual elements than every image already
  created in this chat and than these earlier posts: …"* (the last 15 post ideas). With 10 tabs, 10 conversations
  generate in parallel. Only images that appear after the new message are taken (older images in the chat are
  ignored). A new chat is opened only for a tab's first image, after a post failed in that chat (the retry never
  types into a stuck chat), when the chat is gone, or after 30 images (very long chats make ChatGPT slow).
- **Limits are respected:** more tabs do not mean more images than ChatGPT allows. When ChatGPT reports a usage
  limit (it applies to the whole account), all tabs pause until it resets. Each open ChatGPT tab also uses memory –
  choose fewer tabs on a slower computer.
- Turning *Generate images* OFF stops all tabs' jobs and retries and closes the managed tabs. Mode and tab count are
  remembered.

## TikTok Warmup (30-minute session, you stay in control)

The *TikTok Warmup* switch (next to *Auto upload to TikTok*) starts a 30-minute session in its own TikTok tab of your
Chrome. It is independent of the Auto Poster and does not change uploading.

- The app opens niche searches (AI automation, Python automation, AI tools, automation scripts, productivity, tech
  tutorials, ...) or your *For You* feed. **You** watch and scroll – the app never scrolls, watches, likes or follows
  by itself.
- From the video lists TikTok loads anyway, the dashboard shows which videos match your niche ("relevant videos").
- Short comments only (🔥 ❤️ Great Nice Amazing), posted **only after you confirm** – on a listed video or on the
  video open in your TikTok tab; at least 20 seconds apart, never the same comment twice on one video.
- Countdown, status (Running / Paused / Completed / Stopped), Pause/Resume and manual stop (switch OFF). The session
  ends by itself after 30 minutes; closing the warmup tab pauses it. Errors are listed in the card's error log.

## How it works: two independent workers

The app runs two workers at the same time, each in its own Chrome tab:

| Worker | Does | Post status |
| --- | --- | --- |
| **Image generation** | prompt → image → caption/hashtags in ChatGPT, saved immediately | Waiting for image → Generating image → Image ready |
| **TikTok upload** | uploads ready posts and schedules (TikTok-Based) or publishes them (Software-Based) | Uploading to TikTok → Scheduling on TikTok → Successfully scheduled / Published |

- Image generation never waits for TikTok: if TikTok is slow or unavailable, images keep being generated and saved;
  they are uploaded as soon as TikTok accepts uploads again. A generated image is never generated twice.
- A failing upload never blocks the queue: each post has its own retry timer (immediately, then 15 s, 30 s, at most
  1 minute, with a little jitter) while the other posts continue. Uploads go in order of their posting time.
- The dashboard shows both workers live at the top (what they are doing, real upload percentage when TikTok shows one,
  queue counts), the statistics below, then settings, prompts and the schedule.

## Automatic retries and slow internet

- If ChatGPT shows an error ("Something went wrong", "Try again", no image), the app immediately asks it to
  regenerate the image – up to 6 times. Only a real usage-limit message pauses **image generation** (uploads continue).
- **"No response from ChatGPT. Check your connection."** (ChatGPT's answer stream broke although the internet works –
  mostly in background tabs that Chrome throttles): the app keeps its ChatGPT tabs running like a visible tab, and when
  the message still appears it reloads that chat at once (an answer ChatGPT finished meanwhile is picked up), then sends
  *"Please generate the image anyway…"*. If the connection drops twice in a row it opens a fresh chat with your prompt,
  and if that also fails the tab is replaced by a brand-new one and the post is retried immediately – no restart needed.
- Uploads are judged by **activity, not by a fixed time**: while the photo is still uploading (a request in flight or
  data moving, or TikTok's percentage changing) the app keeps waiting – on a slow connection as long as it takes. Only
  when nothing at all has moved for 3 minutes is the upload treated as stalled and retried. The tab is never closed
  while an upload is active.
- Pages are opened with automatic retries on network errors (reset, timeout, offline).

## Every generated post reaches TikTok

- Progress is saved after every step; after an error or restart the app continues from the last completed step.
- TikTok's own response right after clicking Post/Schedule is the confirmation. If TikTok does not confirm, the same
  post is uploaded again right away – for its original time if still ahead, otherwise published immediately. The
  database's unique caption guard prevents a post from being submitted twice.
- TikTok-Based mode: a confirmed post shows as "Scheduled on TikTok" and counts as published once its time has passed.
- Only a genuine permanent error stops a post (the AI refuses the prompt); login problems wait for you (Resume).
  Posts of a past day that already have their image are published today instead of being dropped.
- The posting schedule shows the latest 5 waiting / in-progress posts with image previews; *Show all* expands the
  list. Published posts and posts already scheduled on TikTok are only counted in the statistics.

## How the sound is chosen

The *Sound* setting on the dashboard selects what is attached to each post:

- **Urdu motivation** (default): TikTok's sound search is opened with **"motivation deep lines in urdu"** and a
  **random** sound from the list TikTok shows is used for every post (nothing from ChatGPT). Recently used sounds are
  only picked again when nothing else is left; sounds TikTok does not allow to be used are skipped.
- **Music**: background music that fits the post's mood, as described below.

### Music

TikTok's sound picker loads TikTok's own data for every sound, including **how many videos use it**. The app reads that
data (exactly what the picker loads) and:

- searches the sound library with mood/genre keywords ChatGPT suggested for the post, plus the sounds TikTok recommends
  for the uploaded photo,
- keeps only sounds with a verifiable usage count of at least 10,000 videos that weren't used recently,
- ranks by relevance first (search match, TikTok's photo recommendation, keyword overlap), then by usage count,
- attaches the best one; if it can't be found or attached, tries the next.

The history shows the sound and its evidence, e.g. *"Used in 294.2K TikTok videos"*. Sounds are never called
"trending" because TikTok doesn't expose rank-over-time data on the web. If nothing relevant with verifiable popularity
can be attached, the post goes out without an added sound – never a random one.

## Safety and reliability

- Every step is checked before the next; on any unexpected page nothing is published (logged with a screenshot).
- A post is marked *Publishing* right before clicking Post. If a crash, restart or error interrupts it from that point
  on, the post is uploaded again. Captions are unique in the database.
- Ideas, captions, image concepts, hashtag sets, images and sounds are compared with earlier posts to avoid repeats.
- **CAPTCHAs, logins and security checks are never bypassed:** the app pauses, brings the tab to the front and notifies
  you. After a CAPTCHA disappears it continues automatically; after logging in press **Resume**.
- If Chrome is closed or crashes, the app waits and reconnects when Chrome is back.

## Limits

- **ChatGPT Free** allows only a few image generations per day. When the limit is hit the post is retried ~90 minutes
  later; posts that can't be made before midnight are marked *Missed*. Several posts a day realistically need a paid
  ChatGPT plan.
- Each post creates one chat in your ChatGPT history (temporary chats can't generate images).
- Hashtags come from ChatGPT; TikTok doesn't expose hashtag popularity in the upload editor.
- Automation runs only while the computer is on and awake. TikTok's limits and community guidelines apply to your
  account – you are responsible for what you publish.
- If ChatGPT or TikTok change their websites, the affected step fails safely; update to the latest release.

## Data

Stored per user (`~/.config/tiktok-auto-poster/` on Linux, `%APPDATA%\tiktok-auto-poster\` on Windows):
`app.db` (SQLite: prompts, schedule, history), `media/` (generated images), `logs/`, `screenshots/` (failed steps).

## Development

```bash
git clone https://github.com/ourswebsolutions-ux/tiktok-auto.git
cd tiktok-auto
npm install
npm start              # run from source
npm test               # unit tests
npm run check-chrome   # verify Chrome connection + ChatGPT/TikTok logins (read-only)
npm run dry-run -- "your prompt"   # full pipeline, stops right before clicking Post
npm run dist           # build installers locally into release/
```

### Publishing a new version (auto-update for everyone)

1. Bump `version` in `package.json` (e.g. `1.0.1`) and commit.
2. `git tag v1.0.1 && git push origin main --tags`
3. GitHub Actions (`.github/workflows/release.yml`) builds Windows + Linux and publishes the release. Installed apps
   update themselves within a few hours.

## License

MIT
