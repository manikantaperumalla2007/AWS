# Saathi — web UI for GovAgent

A chat frontend for the GovAgent backend (`docs/API.md`). React + Vite +
TypeScript, standalone: it is not an npm workspace, so the backend's install
and lockfile are untouched.

## Run locally

```
cd web
npm install
npm run dev          # http://localhost:5173
```

How it connects (`src/lib/connection.ts`, `docs/GUEST-MODE.md`):

- **Public version (default)**: with no key anywhere, the app opens straight at
  the counter as a live **guest**. Requests carry no `x-api-key` header, and the
  server limits guests to lookups (helpline numbers, office details, how to
  apply), with daily limits. There is no connect screen and no sign-up: the
  guest's user record is made when the first slip is handed over. Guest chats
  are kept apart from the owner's in this browser (`saathi.guest.*`).
- **Owner access**: Settings > Connection > **Owner access**: paste the key
  (SSM `/govagent/api-key`). It is checked first (a wrong key is refused, never
  quietly treated as a guest) and saved in that browser only. For local
  development put it in `web/.env.local` (gitignored, see `.env.local.example`).
  The key is never committed and never built into the site: the repository is
  public, and a built-in key would be readable by every visitor.
  **Use the public version** drops the key again.
- **Messages**: too many messages from the public version (HTTP 429) show as
  "Too many messages for now, please try again later". A refused owner key shows
  a banner with a button to switch to the public version.
- **Try the offline demo** (Settings > Connection): a scripted, in-browser stand-in for the backend
  (`src/lib/demo-api.ts`). Nothing reaches AWS or any website. What you write
  decides which path it plays:
  - "My electricity bill is wrong": asks for missing details, then an OTP
    (any digits work).
  - "No water supply in my area": a consent step (Yes finishes, No stops it).
  - "I need a copy of my birth certificate" (or income certificate): a
    captcha picture to read (any answer works).
  - "pay my property tax" (pay / payment / tax, or paying a challan): fills everything
    in and hands the payment over with a link. "I want to pay my traffic
    fine" is the same with no link.
  - "Customer care number for electricity complaints": a lookup.
  - "Check my complaint status": asks for a complaint number first.
  - "Check the pending challans on my car HR26AB1234" (challan, e-challan or
    traffic fine, without "pay"): a challan lookup on "e-Challan, Parivahan"
    for the state on the number plate. It asks for an OTP (any digits work),
    then lists two sample challans, the total and the official link to pay.
    Nothing is paid. With no vehicle number in the message it asks for one
    first. "Pay my challan" is still the payment path above.

Recording mode: open the app with `?rec=1` to film the demo. The "Demo" pill,
the DEMO watermark and "simulated" small print on the demo screenshots, and
the "want a ping?" tear-off on the ticket are left out. It is remembered for
the tab (sessionStorage `saathi.rec`); `?rec=0` turns it off. Nothing else
changes, and the run is still the scripted demo with sample data.

`npm run build` type-checks and builds to `web/dist`.

Unit tests (connection choice, headers, error messages, strings) live next to
the code as `src/**/*.test.ts` and run with the repository's vitest, from the
repository root: `npx vitest run web/src`. `npm run build` type-checks them
too, resolving `vitest` from the root `node_modules`.

## What's in the app

Saathi is drawn as a **sarkari khidki**: a government office counter.

- **The counter (home)**: a wall with a red LED token board, a live wall
  clock, a yellow "services at this counter" board and a notice board. In the
  middle is the window with its iron grill, and Saathi the clerk behind it
  (ceiling fan, tube light, steel almirah, files, a glass of chai). On the
  wooden ledge sit a request slip (Form No. 1), a token machine, a call bell,
  a stamp pad and a pen on a cord. Handing over the slip stamps
  it RECEIVED, passes it through the slot, and prints a token. Your tokens hang
  on the counter front; the board and the clerk call a token when it needs you.
- **At the window (an open request)**: one window, one paper. It is one
  centred column, the same on a phone and a desktop:
  - a top row with two buttons, "Counter" (back) and "Full record";
  - the window, with the token number on its blue plate and the clerk acting
    out what is happening (writing while he works, a raised hand when he needs
    you, the stamp when it is done, head dipped when it could not be done);
  - one short sentence from him under the sill that always answers "do I need
    to do anything?", with a "Listen" button that reads it and the paper aloud;
  - exactly one paper on the wooden ledge: your **token ticket** while he
    works (your request, the step in words, dots with "Step 3 of 5"), a
    **slip** when he needs you (OTP boxes, the captcha picture, Yes / No for
    consent, a small form for missing details, or his question with an answer
    box), or the stamped **receipt** when he is done (reference number with
    Copy, the result, screenshots, and for a payment the link to pay
    yourself);
  - at most one quiet button under the paper ("Tell Saathi something",
    "Stuck? Tell Saathi", "Anything else on this?").

  A slip that is waiting on you shows the backend's 15-minute limit as a
  countdown. A code you send is never shown again anywhere.
- **Full record**: everything else about a request, one tap away: the facts
  (request, office, date, official `.gov.in` / `.nic.in` site, details used),
  the register of everything said and done (your words in blue handwriting,
  progress as ink stamps, screenshots, every receipt in full with Share /
  Save / Try again), and at the bottom "Behind the counter", which opens the
  job log in plain words or the technical view.

- **Setup in two screens** (owner and offline demo; the public version skips
  it): language, then name and state. Other details are asked for on a slip
  only when a task needs them.
- **Public version**: a "Public" mark, a line on the request slip saying what it
  can do, and lookup-style samples under "Services at this counter".
- **Alerts** when the user is needed or a task ends: a chime, a tab-title
  badge, and an optional browser notification (offered once on the ticket;
  Settings > Alerts).
- **Voice**: a mic inside every free-text box to dictate and "Listen" to hear
  replies, shown only in browsers that support them.
- **Receipts**: each finished task becomes a receipt that can be shared, saved
  as an image, or retried if it failed; "My receipts" lists them all with
  search.
- **Settings**: English / Hindi / Hinglish, light or dark theme, three text
  sizes, connection (owner access, public version, offline demo), and sign-out
  (behind a confirmation).

## How it maps to the API

| UI | API |
|---|---|
| Onboarding / "My details" | `POST /users`, `PUT /users/{id}/profile` (only changed fields; `null` removes) |
| Handing over a slip | `POST /conversations`, then the slip as the first message |
| Chat | `POST .../messages`, then polls `GET .../messages?after=` (2 s while busy, 7 s idle, paused in hidden tabs) |
| Token ticket, slips, receipt | `GET /jobs/{id}` (`plan`, `stagesSent`, `pending`, `result`) |
| "Behind the counter" | `GET /jobs/{id}/events` |

The API has no "list my chats" or "read my profile" endpoints, so chat ids, the
profile the user typed and the receipts list are remembered in localStorage per
browser.
Screenshot links expire after an hour; a broken image triggers a re-fetch for
fresh links.

## Layout

- `src/lib/` — API client, connection choice (owner / guest / demo), demo backend, polling hooks, session state, alerts, voice, i18n (English / Hindi / Hinglish)
- `src/screens/` — onboarding, workspace
- `src/components/` — counter home (`Counter`), window, clerk, clock and LED board (`Khidki`), floating navigation buttons (`TopBar`), open request (`ChatPane`), its papers (`Papers` for the ticket and chits, `Composer` for the slips' controls, `Receipt`), "Full record" (`RecordSheet`, `Register`), backstage, settings, receipts, profile
- `src/styles/` — design tokens (light/dark), shared styles (`app.css`, `desk.css`) and the counter styles (`khidki.css`)
