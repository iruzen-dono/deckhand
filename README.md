# Deckhand

**Editorial slides for coding agents.** Your agent writes the content. Deckhand makes the layout look like a studio did it.

[![License: MIT](https://img.shields.io/badge/license-MIT-14110d)](LICENSE)
[![Dependencies](https://img.shields.io/badge/dependencies-0-b4451f)](package.json)
[![Node](https://img.shields.io/badge/node-18%2B-14110d)](package.json)
[![CI](https://github.com/iruzen-dono/deckhand/actions/workflows/ci.yml/badge.svg)](https://github.com/iruzen-dono/deckhand/actions/workflows/ci.yml)

![Deckhand — before / after](docs/preview.gif)

**[See the live deck →](https://iruzen-dono.github.io/deckhand/)** · [PDF](https://iruzen-dono.github.io/deckhand/deck.pdf) · 8 slides, no install.

---

## The problem

Ask an agent for a presentation and you get the same thing every time: a gradient
hero, a white body, two equal columns, emoji as iconography, a bold Arial heading.
The content is fine. The layout tells the room that nobody designed it.

Deckhand is the missing layer. You write one small HTML fragment per slide, using
eight fixed layouts. The build assembles them into one self-contained file, then
exports PDF and PNG. The typography, the grid, the accent and the spacing are
already decided — the agent only fills in the content.

![Before / after, same content](docs/compare.png)

Same content. Left: the model's default output. Right: the same text, through Deckhand.

## Try it in 30 seconds

```bash
git clone https://github.com/iruzen-dono/deckhand
cd deckhand
node bin/deckhand.js build examples/pitch dist
node bin/deckhand.js audit dist        # layout + editorial contract: 0 defects or it fails
```

Needs Node 18+ and a Chromium-family browser (Chrome, Edge or Chromium) for the
PDF and PNG export. Nothing else. If the browser lives somewhere unusual, point
`DECKHAND_CHROME` at its path.

Output:

```
dist/deck.html    one self-contained file — fonts inlined, 327 KB, works offline
dist/deck.pdf     one page per slide, fonts embedded
dist/png/01.png   … one image per slide, 1600×900
```

## Playground and API

`node scripts/server.mjs` (or `deckhand serve`) starts a small zero-dependency
server: a browser playground at `/` and an HTTP API for agents. Same build and
audit pipeline as the CLI.

```bash
DECKHAND_TOKEN=choose-a-long-token node scripts/server.mjs
# → http://127.0.0.1:8787/
```

```bash
curl -s http://127.0.0.1:8787/api/build \
  -H "Authorization: Bearer $DECKHAND_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"slides":["<section class=\"slide slide--cover\" data-n=\"01\"><div class=\"kicker\">Hi</div><h1 class=\"display\">Hello</h1></section>"],"theme":"paper"}'
```

The response carries the audit report, `deck.html` / `deck.pdf` / `deck.zip`
links and one PNG per slide. Builds are written under `.work/` (or
`DECKHAND_WORK_DIR`) and swept after `DECKHAND_TTL_MINUTES` (default 60) —
`POST /api/build/<id>/keep` extends a finished build to
`DECKHAND_KEEP_TTL_MINUTES` (default 7 days). `GET /healthz` is a liveness probe.

Options on `POST /api/build`:

- `images`: `{ "plate.svg": "data:image/svg+xml;base64,…" }` — up to 12 images
  (2 MiB each, 6 MiB total), written next to the fragments; a slide references
  one by name (`url('plate.svg')`). In the playground, use **+ Add image**.
- `async`: `true` → `202` with `{ id, status: "queued" }`; poll
  `GET /api/build/<id>` until `status` is `"done"` or `"failed"`.
- `theme`: `paper` | `ink` | `night` applies a theme to slides that do not set one.

Other environment variables: `DECKHAND_PORT` (8787), `DECKHAND_HOST`
(127.0.0.1), `DECKHAND_MAX_SLIDES` (24), `DECKHAND_KEEP_TTL_MINUTES` (10080).

![Deckhand playground](docs/playground.png)

**Playground.** A three-pane composing desk: the plan on the left (slides with
the eight layout templates, theme, images and token), the HTML fragment or the
**live preview** of the selected slide in the middle, the audit and the plates on
the right. `data-n` folios are renumbered automatically, the draft survives
reloads (localStorage), and `Ctrl`/`⌘` + `Enter` builds the deck.
**Keep 7 days** keeps a build past its normal expiry; **ZIP** downloads
deck.html + deck.pdf + PNGs in one archive.

**Live preview.** `Code | Preview` in the sheet header renders the selected
slide at 1600×900 with the deck's own stylesheet (`GET /api/preview.css`) — no
build, no round trip. Theme changes, asset swaps and slide switches repaint
immediately; the iframe is sandboxed and its scripts never run.

![Deckhand playground live preview](docs/playground-preview.png)

**Cloud box note.** On a box that sleeps when idle, the first request through
the public port may get `503` + `Retry-After` while the machine resumes — probe
`/healthz` and retry (the playground does it for you). If a proxy in front
already owns `Authorization` (a private InstaBox port does), send the deckhand
token in `X-Deckhand-Token: <token>` instead of `Bearer`.

### Run it on a sleeping cloud box (InstaBox)

```bash
instabox create --name deckhand --template agent-browser
instabox exec deckhand -- git clone https://github.com/iruzen-dono/deckhand /data/deckhand
instabox push deckhand deckhand.env /data/deckhand/deckhand.env   # from deploy/deckhand.env.example
instabox exec deckhand -- bash -lc 'cd /data/deckhand && bash deploy/instabox-bootstrap.sh'
instabox port publish deckhand 8787 --private   # prints the URL with ?_token=…
```

`deploy/` holds the pieces: `deckhand.service` (systemd unit),
`deckhand.env.example` and `instabox-bootstrap.sh`.

## Install the skill

```bash
node bin/deckhand.js install              # → ~/.claude/skills/deckhand
node bin/deckhand.js install --target codex
```

Then ask your agent for a deck. `SKILL.md` tells it which layout to use for which
content shape, the content rules (one idea per slide, six lines maximum, one
accent), and the anti-patterns it must refuse.

Verified with Claude Code. `--target codex` and `--target agents` drop the same
`SKILL.md` into those agents' conventional folders, but their skill discovery is
untested — anything that reads a `SKILL.md` will work the same way.

## The 8 layouts

| Layout | For | |
|---|---|---|
| `cover` | the opening claim | [01](docs/slides/01.png) |
| `section` | a turning point in the narrative | [02](docs/slides/02.png) |
| `list` | 3–4 parallel points | [03](docs/slides/03.png) |
| `data` | one number that changes the argument | [04](docs/slides/04.png) |
| `quote` | one sentence worth remembering | [05](docs/slides/05.png) |
| `two-col` | comparison, before/after | [06](docs/slides/06.png) |
| `full` | full-bleed image with a caption | [07](docs/slides/07.png) |
| `end` | the action you want | [08](docs/slides/08.png) |

Three themes: `paper` (warm off-white, default), `ink` (near-black), `night` (deep blue).
Add the class to a slide: `class="slide slide--quote theme-ink"`.

## What's inside

- **Type:** Instrument Serif, Instrument Sans, JetBrains Mono — embedded as base64,
  SIL OFL. The deck renders identically on any machine, online or offline.
- **Colour:** one accent, terracotta `#b4451f`. No gradients, no glass, no glow.
- **Layout:** 1600×900, 96 px margins, a 64 px header band for the kicker.
- **Build:** plain Node, no dependency, no framework. Chromium does the PDF and PNG.

## Verified, not claimed

| Check | Result |
|---|---|
| W3C Nu HTML | 0 errors, 0 warnings |
| Slide overflow (measured in the live DOM) | 0 across 8 slides |
| Editorial contract (kicker, foliot, ≤3 dark slides, titles, no external asset) | 0 defect across 8 slides |
| Text contrast | ≥ 4.5:1 on every pair |
| Structural rule contrast | 3.26:1 paper · 3.29:1 ink · 3.05:1 night |
| PDF | 8 pages at 16:9, fonts embedded, 248 KB |
| `deck.html` | 327 KB, 0 external network requests |

## What it isn't

Not PowerPoint. No animations, no templates, no drag and drop, no collaboration,
no cloud, no AI inside. A deck is a folder of small HTML files and a build
command — which is exactly why an agent can write one reliably.

## Repo layout

```
assets/deck.css     the whole design system, hand-written
assets/fonts.css    embedded fonts (generated)
examples/pitch/     the 8-slide demo
examples/before/    the "generated by default" comparison
scripts/build.mjs   assemble + PDF + PNG
scripts/audit.mjs   overflow + editorial contract checker (`--json` for agents)
scripts/server.mjs  playground + HTTP API (zero dependency)
scripts/zip.mjs     minimal ZIP writer for the deck.zip bundle
scripts/site.mjs    builds docs/ for GitHub Pages
deploy/             systemd unit, env example, InstaBox bootstrap
SKILL.md            the agent instructions
```

## Contributing

Design changes are judged visually. Read [CONTRIBUTING.md](CONTRIBUTING.md) first —
new colours, gradients and extra dependencies are rejected on principle.

## License

MIT. Fonts under SIL Open Font License.
