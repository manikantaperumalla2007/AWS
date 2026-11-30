# Saathi showcase

Everything used to present Saathi: an explainer website and a short demo video with voice-over.

```
showcase/
  site/     the explainer website (static files, no build step, works offline)
  video/    the tools and output for the demo video (out/saathi-demo.mp4)
```

## The website (`site/`)

Plain static files: `index.html`, `styles.css`, `script.js` and `assets/` (fonts and the favicon). No CDN, no network requests, no build.

Serve it with any static server, for example:

```
python -m http.server 5180 --directory showcase/site
```

Then open http://localhost:5180/.

It is one page of six full-screen scenes, in this order:

| id | What it shows |
|---|---|
| `#hero` | The name, "Government websites, handled.", the problem, and the counter window with the clerk |
| `#how` | Three papers on the ledge: the slip, the token with its OTP slip, the stamped receipt (the challan example) |
| `#demo` | The demo video player |
| `#architecture` | "Behind the counter": the flow from the web app through AWS to the official website, and the human-in-the-loop path |
| `#safety` | The promises, pinned to a notice board |
| `#close` | The closing card with the stack |

The page follows the system light or dark theme, respects "reduce motion", and works down to 360 px wide. Below 860 px the architecture diagram is shown as a numbered list.

### Adding the demo video

Copy the finished film to `site/assets/saathi-demo.mp4`. The `#demo` scene picks it up by itself. While the file is missing the scene shows a poster instead of a player.

### Recording mode

Open the page with `?rec=1` (for example http://localhost:5180/?rec=1) to record it:

- scrollbars are hidden and every scene is exactly one viewport tall (made for 1280x720);
- the scroll reveal is off: everything is visible, and the ambient motion (fan, tube light, clerk, flame) keeps running;
- these functions are available on `window`:

| Call | What it does |
|---|---|
| `showScene(id)` | Jumps instantly to a scene in its finished state. Returns `true`, or `false` for an unknown id. |
| `playScene(id)` | Jumps to the scene and runs its entrance or build animation once. Returns a promise that resolves with the duration in milliseconds when it has finished. |
| `armScene(id)` | Jumps to the scene and holds it in its starting (empty) state, ready for `playScene`. |
| `sceneDurations` | `{ hero: 2400, how: 2600, demo: 1200, architecture: 10000, safety: 1800, close: 1800 }` (milliseconds) |
| `sceneIds` | `["hero", "how", "demo", "architecture", "safety", "close"]` |

An id may be given with or without `#`. The functions also exist without `?rec=1`.

What each `playScene` shows:

- `hero` (2.4 s): the headline arrives line by line, the underline is drawn, then the clerk's speech bubble pops in.
- `how` (2.6 s): the three papers land in turn, then the two rubber stamps come down.
- `architecture` (10 s): the flow lights up in 12 steps, about 0.8 s apart: you, API Gateway, the Lambda engine and planner, DynamoDB, the outbound queue, the bridge, Instinct, the official website, S3, the inbound queue, the human-in-the-loop band, and the reply back to you.
- `demo` (1.2 s), `safety` (1.8 s), `close` (1.8 s): the parts rise in one after another.

Record with the page visible (a hidden or background tab pauses CSS animations).

## Notes

- The challan details shown on the site are sample data made up for the demo.
- The fonts in `site/assets/fonts` are copied from the web app's `@fontsource` packages (Fraunces, Plus Jakarta Sans, JetBrains Mono, Kalam, Noto Serif Devanagari).
- The clerk, the window and the diya logo are adapted from the web app (`web/src/components/Khidki.tsx`, `art.tsx`), so the site and the app look like one place.
