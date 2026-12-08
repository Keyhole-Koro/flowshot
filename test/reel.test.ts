// flowshot reel: steps played as a video script (against a stand-in for reelshot), reels.json,
// and the viewer's video view. The last test records the example for real; it needs
// @keyhole-koro/reelshot and ffmpeg, and is skipped without them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { defineScenario } from "../dist/index.js";
import { captionFor, playSteps, readReels, stepsToPlay, writeReels } from "../dist/reel.js";
import { buildViewer, viewerReels } from "../dist/viewer/build.js";
import { serveExample } from "../example/serve.ts";
import type { Config, ReelEntry, ReelScript, Step } from "../src/types.ts";

const run = promisify(execFile);
const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CLI = path.join(ROOT, "bin/flowshot.js");
const EXAMPLE = path.join(ROOT, "example");

async function flowshot(args: string[], env: Record<string, string>) {
  return run(process.execPath, [CLI, ...args], { cwd: EXAMPLE, env: { ...process.env, ...env }, maxBuffer: 16 * 1024 * 1024 });
}

/** A stand-in for reelshot's `r` that writes down what the steps asked it to do. */
function fakeReel(calls: string[]): ReelScript {
  const page = {
    evaluate: async () => null,
    waitForTimeout: async () => {},
    getByTestId: (id: string) => ({ waitFor: async () => void calls.push(`wait for ${id}`) }),
  };
  const note = (line: string) => async () => void calls.push(line);
  return {
    page: page as unknown as ReelScript["page"],
    viewport: { name: "pc", width: 800, height: 600 },
    state: undefined,
    frame: () => { throw new Error("not used"); },
    point: async () => ({ x: 0, y: 0 }),
    goto: async (url, options) => void calls.push(`goto ${url} (${options?.waitUntil})`),
    say: async (text, options) => void calls.push(`say "${text}"${options?.wait !== undefined ? ` for ${options.wait}` : ""}`),
    readingTime: () => 1400,
    clear: note("clear"),
    chapter: async (title, options) => void calls.push(`chapter ${options?.id}${options?.card === false ? "" : " with a card"}`),
    move: note("move"),
    click: async (target) => void calls.push(`r.click ${String(target)}`),
    drag: note("drag"),
    tap: note("tap"),
    type: note("type"),
    press: note("press"),
    scroll: note("scroll"),
    waitFor: note("r.waitFor"),
    pause: async (ms) => void calls.push(`pause ${ms}`),
    note: () => {},
  };
}

test("captions: say, else via, condition, title; an empty say shows none", () => {
  assert.equal(captionFor({ id: "a", title: "T", condition: "C", via: "V", say: "S" }), "S");
  assert.equal(captionFor({ id: "a", title: "T", condition: "C", via: "V" }), "V");
  assert.equal(captionFor({ id: "a", title: "T", condition: "C" }), "C");
  assert.equal(captionFor({ id: "a", title: "T" }), "T");
  assert.equal(captionFor({ id: "a" }), "a");
  assert.equal(captionFor({ id: "a", title: "T", via: "V", say: "" }), "");
});

test("steps play in order: a chapter each, the caption before the action, a pause to see it", async () => {
  const calls: string[] = [];
  const steps: Step<{ id: string }>[] = [
    { id: "home", title: "Home", condition: "Landing page", goto: "/", image: "a.png" },
    { id: "open", title: "Panel", via: "Press the button", act: async () => void calls.push("act open"), waitFor: "panel", image: "b.png" },
    { id: "drawn", title: "Drawn", say: "Drawn by reelshot", act: async () => void calls.push("act drawn (screenshots only)"), reel: async (r) => r.click("#x"), image: "c.png" },
    { id: "wide", title: "Wide only", viewports: ["mobile"], goto: "/wide", image: "d.png" },
    { id: "quiet", title: "No caption", say: "", goto: (state) => `/items/${state.id}`, image: "e.png" },
    { id: "elsewhere", title: "Email client", note: "External: nothing to show" },
  ];
  assert.deepEqual(stepsToPlay(steps, "pc").map((step) => step.id), ["home", "open", "drawn", "quiet"]);
  assert.deepEqual(stepsToPlay(steps, "mobile").map((step) => step.id), ["home", "open", "drawn", "wide", "quiet"]);

  const ctx = {
    viewport: { name: "pc", width: 800, height: 600 },
    state: { id: "x7" },
    url: (pathname: string) => `http://app${pathname}`,
    log: { info() {}, warn() {}, error() {} },
    scenario: { id: "demo" },
  } as unknown as Parameters<typeof playSteps<{ id: string }>>[2];
  const config = { settleMs: 0, beforeShoot: async (_page: unknown, info: { path: string }) => void calls.push(`ready ${info.path}`) } as unknown as Pick<Config, "settleMs" | "beforeShoot">;
  await playSteps(fakeReel(calls), steps, ctx, config);
  assert.deepEqual(calls, [
    "clear",
    "goto http://app/ (networkidle)",
    "chapter home",
    "ready a.png",
    'say "Landing page"',
    "chapter open",
    'say "Press the button" for 700',
    "act open",
    "wait for panel",
    "ready b.png",
    "pause 1200",
    "chapter drawn",
    'say "Drawn by reelshot" for 700',
    "r.click #x",
    "ready c.png",
    "pause 1200",
    "clear",
    "goto http://app/items/x7 (networkidle)",
    "chapter quiet",
    "ready e.png",
    "clear",
    "pause 1200",
    "pause 600",
    "clear",
  ]);
});

test("a step that fails is named in the error", async () => {
  const ctx = {
    viewport: { name: "pc", width: 800, height: 600 },
    state: undefined,
    url: (pathname: string) => `http://app${pathname}`,
    log: { info() {}, warn() {}, error() {} },
    scenario: { id: "demo" },
  } as unknown as Parameters<typeof playSteps<unknown>>[2];
  const steps: Step<unknown>[] = [
    { id: "home", title: "Home", goto: "/", image: "a.png" },
    { id: "open", title: "Panel", via: "Open", act: async () => { throw new Error("locator.click: Timeout 30000ms exceeded.\nCall log: ..."); }, image: "b.png" },
  ];
  await assert.rejects(playSteps(fakeReel([]), steps, ctx, { settleMs: 0, beforeShoot: null } as unknown as Pick<Config, "settleMs" | "beforeShoot">), {
    message: 'Step "open" failed: locator.click: Timeout 30000ms exceeded.',
  });
});

const take = (scenario: string, viewport: string, steps: Record<string, number> = {}): ReelEntry => ({
  scenario,
  flow: scenario,
  viewport,
  ok: true,
  duration: 12.5,
  files: { video: `reels/${scenario}/${viewport}/video.mp4`, poster: `reels/${scenario}/${viewport}/poster.jpg`, sheet: `reels/${scenario}/${viewport}/sheet.png`, timeline: `reels/${scenario}/${viewport}/timeline.json`, report: `reels/${scenario}/${viewport}/report.json` },
  steps,
  warnings: [],
  recordedAt: new Date().toISOString(),
});

test("reels.json keeps other takes and replaces the same scenario and viewport", async () => {
  const outDir = await mkdtemp(path.join(os.tmpdir(), "flowshot-reels-"));
  try {
    await writeReels(outDir, [take("b", "pc"), take("a", "pc", { one: 1 })]);
    await writeReels(outDir, [take("a", "pc", { one: 2 }), take("a", "mobile")]);
    const file = await readReels(outDir);
    assert.deepEqual(file?.takes.map((entry) => `${entry.scenario}/${entry.viewport}`), ["a/mobile", "a/pc", "b/pc"]);
    assert.deepEqual(file?.takes.find((entry) => entry.scenario === "a" && entry.viewport === "pc")?.steps, { one: 2 });
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
});

test("the viewer shows the newest take of each flow and viewport, of scenarios that still exist", () => {
  const flows = [{ id: "tour", title: "Tour", nodes: [{ id: "a", title: "A", x: 50, y: 50 }] }];
  const scenarios = [defineScenario({ id: "tour-2", title: "Tour", flow: { id: "tour" }, steps: [{ id: "a", title: "A", goto: "/" }] })];
  const old = { ...take("tour", "pc"), recordedAt: "2026-12-01T00:00:00.000Z" };
  const renamed = { ...take("tour-2", "pc"), flow: "tour", recordedAt: "2026-12-02T00:00:00.000Z" };
  const older = { ...take("tour-2", "mobile"), flow: "tour", recordedAt: "2026-11-30T00:00:00.000Z" };
  const gone = { ...take("other", "pc"), flow: "other" };
  const shown = viewerReels([old, renamed, older, gone], scenarios as never, flows as never);
  assert.deepEqual(shown.map((entry) => `${entry.scenario}/${entry.viewport}`), ["tour-2/pc", "tour-2/mobile"]);
});

test("viewer: a flow with a video gets the Video view, its steps and the diagram", async () => {
  const outDir = await mkdtemp(path.join(os.tmpdir(), "flowshot-viewer-"));
  try {
    const scenario = defineScenario({
      id: "tour",
      title: "Tour",
      steps: [
        { id: "start", title: "Start", goto: "/", image: "tour/01.png" },
        { id: "next", title: "Next", via: "Go on", act: async () => {}, image: "tour/02.png" },
      ],
    });
    const other = defineScenario({ id: "other", title: "Other", steps: [{ id: "only", title: "Only", goto: "/", image: "other/01.png" }] });
    await writeFile(path.join(outDir, "manifest.json"), JSON.stringify({ version: 1, generatedAt: new Date().toISOString(), baseUrl: "http://app", viewports: [{ name: "pc", width: 800, height: 600 }, { name: "mobile", width: 390, height: 844 }], scenarios: ["tour", "other"], failures: [], captures: [] }));
    await writeReels(outDir, [take("tour", "pc", { start: 0.2, next: 3.4 })]);
    const config = { outDir, viewer: { title: "Demo", subtitle: "", lang: "en" }, viewports: [] } as unknown as Config;
    await buildViewer({ scenarios: [scenario, other], config });

    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      const url = pathToFileURL(path.join(outDir, "index.html"));
      url.hash = "flow=tour&viewport=pc&view=video";
      await page.goto(url.href);
      assert.equal(await page.locator('[data-view="video"]').getAttribute("aria-pressed"), "true");
      assert.equal(await page.locator("#video-view").isVisible(), true);
      assert.equal(await page.locator("#diagram-wrap").isVisible(), true);
      assert.equal(await page.locator("#flow-video").getAttribute("src"), "reels/tour/pc/video.mp4");
      assert.deepEqual(await page.locator(".video-steps .video-time").allInnerTexts(), ["0:00", "0:03"]);
      assert.deepEqual(await page.locator(".video-steps button span:last-child").allInnerTexts(), ["Start", "Next"]);
      assert.equal(await page.locator(".video-files a").first().getAttribute("href"), "reels/tour/pc/sheet.png");
      // A link to one step of the video keeps that step.
      url.hash = "flow=tour&node=next&viewport=pc&view=video";
      await page.goto(url.href);
      await page.reload();
      await page.waitForTimeout(200);
      assert.match(new URL(page.url()).hash, /node=next/);
      assert.equal(await page.locator('.video-steps [aria-current="true"]').innerText(), "0:03\nNext");
      // Out of the video view, the video is hidden and paused.
      await page.locator('[data-view="diagram"]').click();
      assert.equal(await page.locator("#video-view").isHidden(), true);
      assert.equal(await page.evaluate("document.querySelector('#flow-video').paused"), true);
      await page.locator('[data-view="video"]').click();
      // Another viewport has no video yet: the view says how to record it.
      await page.locator('[data-viewport="mobile"]').click();
      assert.match(await page.locator("#video-view").innerText(), /flowshot reel --only tour --viewport mobile/);
      // A flow without any video has no Video button, and its view falls back to the diagram.
      url.hash = "flow=other&viewport=pc&view=video";
      await page.goto(url.href);
      await page.reload();
      assert.equal(await page.locator('[data-view="video"]').isDisabled(), true);
      assert.equal(await page.locator("#video-view").isHidden(), true);
      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
    }
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
});

test("flowshot reel refuses scenarios that write their own capture()", async () => {
  await assert.rejects(flowshot(["reel", "--only", "dashboard"], { OUT_DIR: os.tmpdir() }), /Only scenarios written with `steps` can be recorded: dashboard/);
});

// A name in a variable: the type checker does not look for the package (it is optional).
const reelshot = "@keyhole-koro/reelshot";
let skip: string | false = await import(reelshot).then(() => false as const, () => "@keyhole-koro/reelshot is not installed");
try {
  execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
} catch {
  skip ||= "no ffmpeg";
}

test("flowshot reel records the example: a video whose steps the viewer can jump to", { skip, timeout: 300_000 }, async () => {
  const { server, url } = await serveExample();
  const outDir = await mkdtemp(path.join(os.tmpdir(), "flowshot-reel-"));
  const env = { BASE_URL: url, OUT_DIR: outDir };
  try {
    await flowshot(["run", "--only", "public", "--viewport", "pc", "--quiet", "--no-viewer"], env);
    const summary = JSON.parse((await flowshot(["reel", "--only", "public", "--viewport", "pc", "--json"], env)).stdout);
    assert.equal(summary.takes.length, 1);
    const [result] = summary.takes;
    assert.ok(result.ok, result.error);
    assert.ok(result.duration > 8 && result.duration < 60, `${result.duration}s`);
    for (const file of [result.video, result.sheet]) await access(path.join(outDir, file));
    const reels = await readReels(outDir);
    const steps = reels?.takes[0]?.steps ?? {};
    // Every step that shows something, in order; the transition-only "inbox" is not in the video.
    assert.deepEqual(Object.keys(steps), ["home", "pricing", "signup", "taken", "short", "done"]);
    const times = Object.values(steps);
    assert.deepEqual(times, [...times].sort((a, b) => a - b));
    assert.ok(times[0]! < 1.5, `first step at ${times[0]}s`);
    assert.ok(reels?.takes[0]?.warnings.every((warning) => !/page error|console error|stopped/.test(warning)), JSON.stringify(reels?.takes[0]?.warnings));

    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      const viewer = pathToFileURL(path.join(outDir, "index.html"));
      viewer.hash = "flow=public&viewport=pc&view=video";
      await page.goto(viewer.href);
      // String expressions: this file is type-checked without the DOM.
      await page.waitForFunction("document.querySelector('#flow-video')?.readyState >= 1");
      const duration = (await page.evaluate("document.querySelector('#flow-video').duration")) as number;
      assert.ok(Math.abs(duration - result.duration) < 0.5, `video ${duration}s, report ${result.duration}s`);
      // A node of the diagram jumps the video to its step.
      await page.locator('#diagram .node[data-node="short"]').click();
      await page.waitForFunction(`Math.abs(document.querySelector("#flow-video").currentTime - ${steps.short}) < 1`);
      assert.match(await page.locator('.video-steps [aria-current="true"]').innerText(), /Password too short/);
      assert.match(new URL(page.url()).hash, /node=short/);
      // Leaving the video view stops it, and the screen chosen there stays chosen.
      await page.locator('[data-view="diagram"]').click();
      await page.locator(".gallery button").filter({ hasText: "Email taken" }).click();
      await page.waitForTimeout(1200);
      assert.equal(await page.evaluate("document.querySelector('#flow-video').paused"), true);
      assert.match(new URL(page.url()).hash, /node=taken/);
      assert.equal(await page.locator("#node-title").innerText(), "Email taken");
      // A link straight to a step opens the video there.
      viewer.hash = "flow=public&node=done&viewport=pc&view=video";
      await page.goto(viewer.href);
      await page.reload();
      await page.waitForFunction(`Math.abs(document.querySelector("#flow-video").currentTime - ${steps.done}) < 0.5`);
      assert.match(new URL(page.url()).hash, /node=done/);
    } finally {
      await browser.close();
    }
  } finally {
    server.close();
    await rm(outDir, { recursive: true, force: true });
  }
});
