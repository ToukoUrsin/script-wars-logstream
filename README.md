# LogStream 50K (Lite) — zero-jank virtualized log terminal

**Live:** https://toukoursin.github.io/script-wars-logstream/

![Live stream, scroll up (auto-scroll pauses), filter out INFO and DEBUG, search "declined", jump between matches.](docs/demo.gif)

*Live stream, scroll up (auto-scroll pauses), filter out INFO and DEBUG, search "declined", jump between matches. (recorded from the live site.)*

A browser log inspector that loads 50,000 logs, keeps 25 new ones arriving every second, and never has more than 60 `.log-row` elements in the page. Filter by level, search with highlighted hits, and jump straight to the next or previous match.

Script Wars 2026, Task 04 (Moderate, 2 checkpoints). Vanilla HTML, CSS and JavaScript; no virtual-list library, no framework.

| Live, pinned to the newest log | Scrolled up: auto-scroll paused | Errors only + search, jumped to a match |
|---|---|---|
| ![live](docs/live.png) | ![paused](docs/paused.png) | ![search](docs/search.png) |

<img src="docs/mobile.png" alt="phone view" width="260">

## The log stream (`generator.js`)
The task refers to a "provided starter generator.js"; no such file or link was on the task page, so this repo includes its own `generator.js` with that role: `createLogGenerator({ initialCount: 50000, perSecond: 25 })` returns `bootstrap()` (50,000 historical logs, oldest first) and `start(onLogs)` / `stop()` for the live stream. Logs are **synthetic** and seeded: `{ id, ts, level, service, message }` with INFO / WARN / ERROR / DEBUG levels. Some messages contain HTML on purpose (`<img src=x onerror=...>`, `<script>`) to prove the rendering is XSS-safe.

## User stories
**Checkpoint 1 — virtualized list & hard DOM cap**
- [x] 50,000 initial logs (ready in well under a second in headless Chromium) plus 25 new logs per second (measured 25/s), flushed once per animation frame.
- [x] `document.querySelectorAll('.log-row').length <= 60` at all times: during load, scrolling, filtering, searching, streaming and with a 4× larger viewport (what 25% zoom gives). A Playwright probe sampled it every frame for the whole test run: never above 60.
- [x] Accurate scrollbar: a spacer is exactly `filtered.length × 22 px` high; the visible slice is moved with one `transform: translateY()`; fixed 22 px rows, so no overlap or drift (checked: the first visible row is always `filtered[floor(scrollTop / 22)]`). Search matches the service and the message separately, so every hit can be highlighted.
- [x] Stats bar: Total Logs, Filtered count, rendered rows (the rows on screen) with a badge showing the live `document.querySelectorAll('.log-row').length` (all pool rows, including hidden spares) against the cap of 60, incoming rate, plus a **Pause / Resume** stream button.

**Checkpoint 2 — sticky auto-scroll, filtering & jump-to-match**
- [x] Pinned to the bottom it glides along with new logs; the moment you scroll up (wheel, keys, scrollbar, touch) auto-scroll stops and **Jump to latest (N new)** appears (hidden when every level is filtered out). Scrolling back down to the bottom, the End key or the button all re-pin.
- [x] Level filters (INFO, WARN, ERROR, DEBUG) apply to history and to incoming logs; each chip shows its count. The view keeps its place when filters change.
- [x] Live keyword search with a match count and highlighted hits (`<mark>`) in both the service and the message column, case-insensitive.
- [x] **Next / Previous match** (or Enter / Shift+Enter in the box, which waits for a new search to finish first) scroll the virtual viewport straight to the matching line, centred and outlined, with "k / N matches". While you follow the live tail, the first Next or Previous goes to the newest match (Previous then walks back in time); once you have scrolled, they start from the top of what you see.
- [x] Optional: regex search (the `.*` toggle) with a readable error for an invalid pattern; each new pattern is first run in a throw-away Web Worker with a 1.5 s limit, so a catastrophic pattern like `(\w+\s?)+$x` is refused instead of freezing the tab. Plus a canvas error-rate sparkline (errors per 2 s over the last 2 minutes of the stream).
- [x] `index.html` and `style.css` pass the W3C Nu validator with 0 errors and 0 warnings (checked 19.12.2026; reproduce with `curl -s -H "Content-Type: text/html; charset=utf-8" --data-binary @index.html "https://validator.w3.org/nu/?out=json"`, and the same with `text/css` for `style.css`: both return an empty `messages` list).
- [x] Zero console errors; memory stays flat (about 25–30 MB JS heap with 50,000+ logs); rows are only re-rendered on frames where data, filters, search or scroll changed. For very long sessions, past 300,000 logs the oldest 25,000 are dropped and the count says so.
- [x] This README: approach, screenshots, live deploy.

## Virtualization approach
```
viewport (overflow: auto, max 50 rows tall)
└─ spacer   height = filtered.length × 22px        ← gives the real scrollbar
   └─ rows  transform: translateY(start × 22px)     ← one transform per frame
      └─ ≤ 60 .log-row elements, created once and reused
```
- `logs[]` holds everything; `filtered[]` holds positions in `logs[]` that pass the level filter; `matches[]` holds positions in `filtered[]` that match the search. All three are append-only while streaming.
- `getVisibleRange` ([app.js](app.js#L70)) turns `scrollTop` into `start / end / offsetY` with 6 rows of overscan.
- `render` ([app.js](app.js#L78)) runs at most once per frame and only rewrites a row whose log id (or the search) changed.
- Text goes in with `textContent` and text nodes; search hits are `<mark>` elements created with `createElement` ([app.js](app.js#L55)). There is no `innerHTML` anywhere, so the `<img onerror>` lines render as plain text.

## README questions

### Q1. How are `.log-row` elements updated on scroll? A fixed pool or re-rendering the slice? How is it never above 60, even zoomed out?
A **fixed pool**. `ensurePool` ([app.js](app.js#L34)) creates row elements once (each with 4 spans) and never more than `MAX_ROWS = 60`: `n = Math.min(n, MAX_ROWS)` is the only way a row is ever created. On scroll, `render` maps pool slot `k` to `filtered[start + k]`, sets its text only if `row._key` (log id + search version) changed, hides slots past the end, and moves the whole block with one `translateY`. No row is ever created or removed while scrolling, so the count cannot grow.

Zooming out makes the viewport taller in CSS pixels, which would need more rows. Two things stop that: `getVisibleRange` caps `visibleCount` at 60, and the viewport has `max-height: calc(var(--row) * 50)` (1,100 px), so the 51 rows that can be visible plus the 6 overscan rows above always fit inside 60 and there is never an empty band at the bottom. Checked with a 4× larger viewport (5760 × 3600, what 25% zoom gives): exactly 60 rows, no gap. The trade-off is deliberate: at extreme zoom-out the log panel stays 50 rows tall instead of filling the window, because 60 rows of 22 px cannot fill 3,600 px.

### Q2. With 25 logs a second, how does the code tell your scroll-up from its own auto-scroll? And how does Next Match find the exact scrollTop with a level filter on?
- Every programmatic scroll goes through `setScroll` ([app.js](app.js#L120)), which writes `scrollTop` and stores the value the browser actually applied in `expectedTop`. The `scroll` handler ([app.js](app.js#L135)) treats an event whose `scrollTop` is within 1 px of `expectedTop` as its own and ignores it. Any other scroll is the user's: if it is not at the bottom, `unpin()` stops auto-scroll and shows **Jump to latest**; if the user scrolls back down to near the bottom (within a quarter of the viewport) or presses **End**, it pins again; the slack is needed because new rows keep moving the bottom by about 550 px/s while a smooth scroll is still animating.
- Upward intent is also caught **before** the scroll happens: `wheel` with `deltaY < 0`, ArrowUp/PageUp/Home, grabbing the scrollbar or dragging a finger down all call `unpin()` at once ([app.js](app.js#L144)). So even if a new batch arrives in the same frame, the frame loop ([app.js](app.js#L376)) sees `pinned === false` and does not pull you back down.
- Matches are stored as positions in **`filtered[]`**, not in `logs[]` (`rebuildMatches`, [app.js](app.js#L224)), and both are rebuilt when a level filter changes. Because every row is 22 px, row `fpos` of the filtered list sits at exactly `fpos × 22` px in the spacer, so `goToMatch` ([app.js](app.js#L325)) uses `scrollTop = fpos × 22 − (viewportHeight − 22) / 2` (clamped) to centre it. Hidden levels take no space, so the maths stays exact with any filter. The first Next while you follow the live tail goes to the newest match; after you have scrolled, it goes to the first match at or below the top of the screen (binary search with `lowerBound`, [app.js](app.js#L172)); after that it steps through `matches[]` and wraps around.

## Tests
`tests/e2e.py` drives the app in headless Chromium and prints a JSON report (every user story above plus the console log). Development only, the page never loads it: `pip install playwright && playwright install chromium`, then `python3 tests/e2e.py . /tmp/out` (or add the live URL as a third argument).

## Limits
- Logs are synthetic and generated in the browser; there is no server.
- Rows are one line (fixed height is what makes the maths exact); long messages are cut with an ellipsis and shown in full in the row's tooltip.
- Search covers service and message, not the timestamp.

Built by Touko Ursin with AI agents (Claude).
