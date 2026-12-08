---
name: flowshot-reel
description: Record a video of an app flow with `flowshot reel` — a `steps` scenario played with captions and a pointer, through reelshot — and check it from its contact sheet, since you cannot watch video. Use when asked for a demo video, a walkthrough or a "show me it working" video of a flow that flowshot captures, or to re-record one after a change.
---

# Record a flow as a video

`flowshot reel` plays a scenario written with `steps` as a video, with the
same config, `setup`, `page` options (cookies) and `prepare` as
`flowshot run`, so whatever signs in for screenshots signs in for the video.
It needs `@keyhole-koro/reelshot` (`npm install -D @keyhole-koro/reelshot`)
and ffmpeg with an H.264 encoder. Scenarios that write their own `capture()`
cannot be recorded yet.

```bash
npx flowshot reel --only <scenario-id> --viewport pc    # one take; omit --viewport for all
```

Each step is a chapter. Its caption is `say`, else `via`, `condition` or
`title` (`say: ""` for none). The caption shows, `act` runs, then the video
waits until the caption is read and the result is seen. Steps with nothing
to show (no `goto`, `act`, `waitFor` or `image`) are left out.

Output, per take: `<outDir>/reels/<id>/<viewport>/` with `video.mp4`,
`poster.jpg`, `sheet.png`, `stills/`, `timeline.json`, `report.json`; and
`<outDir>/reels.json`, which the viewer reads (a **Video** view on that
flow: the video, its steps, the diagram; a node jumps the video there).

## Check it (you cannot watch it)

1. **Read `sheet.png`** (the Read tool shows images): one still per
   caption and chapter, each with its time, the step (chapter) and the
   caption. Check that each step shows the screen it should, the caption
   fits it, and nothing is half-loaded.
2. Read the warnings the command printed (also in `report.json`):
   - *Nothing on screen changed from …* — a step waits for something that
     never comes, or the app is slow; add a `waitFor`.
   - *page error / console error* — the app failed during the take.
   - *The take stopped: Step "…" failed* — a step's action or `waitFor`
     failed; run `npx flowshot run --only <id>` to see it fail as a capture.
3. To look closely at one moment, read a still in `stills/`.

## Make it read better

- Give steps a `say` in the reader's language: what happens and why, not
  the button's name. Keep it under about 70 characters (40 on phones).
- A plain Playwright click shows as a ring where it presses (on the page
  itself; inside a frame it shows nothing). For a pointer that glides there,
  or a click inside a frame, add a `reel` to the step; it runs instead of
  `act` in videos only, so screenshots do not change:

  ```ts
  { id: "panel", title: "Panel", via: "Open the panel", say: "Open the help panel",
    act: async (page) => { await page.getByTestId("help").click(); },
    reel: async (r) => { await r.click(r.page.getByTestId("help")); },
    waitFor: "help-panel", image: "help/02_panel.png" },
  ```

  `r` is reelshot's script: `r.click`, `r.tap`, `r.type`, `r.drag`,
  `r.move`, `r.say`, `r.pause`, and `r.page` for anything else.

Videos are recorded one at a time and take as long as they play: record only
the scenario you need (`--only`).
