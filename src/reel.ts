// Videos of `steps` scenarios (`flowshot reel`), recorded with reelshot (@keyhole-koro/reelshot, an
// optional peer dependency) in flowshot's own browser, set up and signed in the way the scenario
// says. Each step is a chapter; its `say` (else `via`, `condition` or `title`) is the caption; its
// `act` (or `reel`) runs on the recorded page. Takes go to `<outDir>/reels/<scenario>/<viewport>/`
// and are listed in `<outDir>/reels.json`, which the viewer reads.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { chromium, type Browser, type BrowserContext, type BrowserContextOptions, type Page } from "playwright";
import { createCaptureContext, settle, warmUp } from "./runner.js";
import type { CaptureContext, Config, Logger, ReelEntry, ReelScript, ReelsFile, Scenario, Step, Viewport } from "./types.js";

export const REELS_DIR = "reels";
export const REELS_FILE = "reels.json";

/** Milliseconds a caption shows before the step's action, so it is read first. */
const LEAD_MS = 700;
/** Milliseconds a step's screen stays at least, so the change is seen. */
const HOLD_MS = 1200;

const noopLog: Logger = { info() {}, warn() {}, error() {} };

/** What flowshot uses of reelshot, typed here so flowshot builds without it. */
export interface ReelshotTake {
  ok: boolean;
  error?: string;
  duration: number;
  files: { video?: string; poster?: string; sheet?: string; timeline: string };
  chapters?: Array<{ t: number; title: string; id?: string }>;
  warnings: string[];
}

export interface Reelshot {
  /** The H.264 encoder ffmpeg has (reelshot 0.2.0 and later); throws when ffmpeg is missing. */
  h264Encoder?(): Promise<string | null>;
  recordTake(options: {
    browser: Browser;
    viewport: Viewport;
    dir: string;
    id: string;
    title?: string;
    baseUrl?: string;
    contextOptions?: BrowserContextOptions;
    prepareContext?: (context: BrowserContext) => Promise<void> | void;
    prepare?: (page: Page) => Promise<unknown> | unknown;
    state?: unknown;
    run: (r: ReelScript) => Promise<void>;
    keepRaw?: boolean;
  }): Promise<ReelshotTake>;
}

const INSTALL_HINT = "flowshot reel records with @keyhole-koro/reelshot 0.2.0 or later: `npm install -D @keyhole-koro/reelshot`, and ffmpeg with an H.264 encoder.";

/** Imports reelshot from the project, or explains how to get it. */
export async function loadReelshot(): Promise<Reelshot> {
  const name = "@keyhole-koro/reelshot";
  let module: Partial<Reelshot>;
  try {
    module = (await import(name)) as Partial<Reelshot>;
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND") throw new Error(INSTALL_HINT);
    throw error;
  }
  if (typeof module.recordTake !== "function") throw new Error(`This reelshot is too old (no recordTake). ${INSTALL_HINT}`);
  return module as Reelshot;
}

/** The caption a step shows: `say`, else `via`, `condition`, `title`. `""` means none. */
export function captionFor(step: Step<unknown>): string {
  return step.say ?? step.via ?? step.condition ?? step.title ?? step.id;
}

/** A node that only names where a flow goes next (nothing to open, do or show). */
function nothingToShow(step: Step<unknown>): boolean {
  return !step.goto && !step.act && !step.reel && !step.waitFor && !step.image;
}

/** The steps a video shows at this viewport, in order. */
export function stepsToPlay<State>(steps: Step<State>[], viewport: string): Step<State>[] {
  return steps.filter((step) => (!step.viewports || step.viewports.includes(viewport)) && !nothingToShow(step as Step<unknown>));
}

/**
 * Plays steps as a video script: a chapter per step (its id, for the viewer), the caption, then
 * the action, and a pause long enough to read the caption and see the result.
 */
export async function playSteps<State>(r: ReelScript, steps: Step<State>[], ctx: CaptureContext<State>, config: Pick<Config, "settleMs" | "beforeShoot">): Promise<void> {
  for (const step of stepsToPlay(steps, ctx.viewport.name)) {
    ctx.log.info(`  step ${step.id}`);
    try {
      await playStep(r, step, ctx, config);
    } catch (error) {
      // Name the step: a failed act or waitFor is otherwise a bare Playwright message.
      const message = error instanceof Error ? (error.message.split("\n")[0] ?? error.message) : String(error);
      throw new Error(`Step "${step.id}" failed: ${message}`, { cause: error });
    }
  }
  await r.pause(600);
  await r.clear();
}

async function playStep<State>(r: ReelScript, step: Step<State>, ctx: CaptureContext<State>, config: Pick<Config, "settleMs" | "beforeShoot">): Promise<void> {
  const caption = captionFor(step as Step<unknown>);
  const acts = Boolean(step.reel || step.act);
  if (step.goto) {
    // The last step's caption does not follow onto the new page, and the chapter starts on it.
    await r.clear();
    const target = typeof step.goto === "function" ? step.goto(ctx.state, ctx) : step.goto;
    const { waitUntil = "networkidle", timeout } = step.gotoOptions ?? {};
    await r.goto(ctx.url(target), { waitUntil, ...(timeout !== undefined ? { timeout } : {}) });
  }
  await r.chapter(step.title ?? step.id, { id: step.id, card: false });
  if (acts) {
    if (caption) await r.say(caption, { wait: LEAD_MS });
    else await r.clear();
    if (step.reel) await step.reel(r, ctx);
    else await step.act?.(r.page, ctx);
  }
  if (typeof step.waitFor === "string") await r.page.getByTestId(step.waitFor).waitFor();
  else if (typeof step.waitFor === "function") await step.waitFor(r.page, ctx);
  if (step.image && config.beforeShoot) await config.beforeShoot(r.page, { viewport: ctx.viewport, scenario: ctx.scenario.id, path: step.image });
  await settle(r.page, config.settleMs);
  if (acts) await r.pause(Math.max(HOLD_MS, caption ? r.readingTime(caption) - LEAD_MS : 0));
  else if (caption) await r.say(caption);
  else {
    await r.clear();
    await r.pause(HOLD_MS);
  }
}

export async function readReels(outDir: string): Promise<ReelsFile | null> {
  try {
    const file = JSON.parse(await readFile(path.join(outDir, REELS_FILE), "utf8")) as ReelsFile;
    return Array.isArray(file?.takes) ? file : null;
  } catch {
    return null;
  }
}

/** Adds takes to `reels.json`, replacing older takes of the same scenario and viewport. */
export async function writeReels(outDir: string, takes: ReelEntry[]): Promise<string> {
  const previous = (await readReels(outDir))?.takes ?? [];
  const replaced = new Set(takes.map((take) => `${take.scenario}/${take.viewport}`));
  const all = [...previous.filter((take) => !replaced.has(`${take.scenario}/${take.viewport}`)), ...takes]
    .sort((a, b) => a.scenario.localeCompare(b.scenario) || a.viewport.localeCompare(b.viewport));
  const file = path.join(outDir, REELS_FILE);
  await mkdir(outDir, { recursive: true });
  const content: ReelsFile = { version: 1, generatedAt: new Date().toISOString(), takes: all };
  await writeFile(file, `${JSON.stringify(content, null, 2)}\n`, "utf8");
  return file;
}

export interface ReelOptions {
  /** Scenario ids to record; default every scenario with `steps`. */
  only?: string[];
  /** Viewport names to record; default the scenario's. */
  viewports?: string[];
  /** Keep the raw WebM next to the MP4. */
  keepRaw?: boolean;
  log?: Logger;
  /** reelshot itself (tests); default: imported from the project. */
  reelshot?: Reelshot;
}

const relative = (dir: string, file: string | undefined) => (file ? `${dir}/${file}` : undefined);

/** A path to print: relative to where the command runs, unless that climbs out of it. */
export function shown(file: string): string {
  const rel = path.relative(process.cwd(), file);
  return rel && !rel.startsWith("..") ? rel : file;
}

function failedTake(scenario: Scenario, viewport: Viewport, error: string): ReelEntry {
  return {
    scenario: scenario.id,
    flow: scenario.flow?.id ?? scenario.id,
    viewport: viewport.name,
    ok: false,
    error,
    duration: 0,
    files: { timeline: "", report: "" },
    steps: {},
    warnings: [],
    recordedAt: new Date().toISOString(),
  };
}

async function recordOne(reelshot: Reelshot, browser: Browser, config: Config, scenario: Scenario, viewport: Viewport, state: unknown, log: Logger, keepRaw: boolean): Promise<ReelEntry> {
  log.info(`-- ${viewport.name} (${viewport.width}x${viewport.height})`);
  const dir = [REELS_DIR, scenario.id, viewport.name].join("/");
  // Videos take no screenshots: `shoot` (if a step's act calls it) does nothing.
  const ctx = createCaptureContext({ browser, config, scenario, viewport, state, log, captures: [], backedUp: new Set(), shoot: async () => "" });
  try {
    const pageOptions = typeof scenario.page === "function" ? await scenario.page(ctx) : scenario.page ?? {};
    const { cookies, ...contextOptions } = pageOptions;
    const take = await reelshot.recordTake({
      browser,
      viewport,
      dir: path.join(config.outDir, REELS_DIR, scenario.id, viewport.name),
      id: scenario.id,
      title: scenario.title,
      baseUrl: config.baseUrl,
      contextOptions,
      prepareContext: async (context) => {
        if (cookies?.length) await context.addCookies(cookies.map((cookie) => ({ url: config.baseUrl, ...cookie })));
      },
      prepare: async (page) => {
        if (scenario.prepare) await scenario.prepare(page, ctx);
      },
      state,
      run: (r) => playSteps(r, scenario.steps ?? [], ctx, config),
      keepRaw,
    });
    const entry: ReelEntry = {
      scenario: scenario.id,
      flow: scenario.flow?.id ?? scenario.id,
      viewport: viewport.name,
      ok: take.ok,
      ...(take.error ? { error: take.error } : {}),
      duration: take.duration,
      files: {
        video: relative(dir, take.files.video),
        poster: relative(dir, take.files.poster),
        sheet: relative(dir, take.files.sheet),
        timeline: `${dir}/${take.files.timeline}`,
        report: `${dir}/report.json`,
      },
      steps: Object.fromEntries((take.chapters ?? []).flatMap((chapter) => (chapter.id ? [[chapter.id, chapter.t]] : []))),
      warnings: take.warnings,
      recordedAt: new Date().toISOString(),
    };
    const where = shown(path.join(config.outDir, dir));
    const line = `  ${entry.ok ? "OK  " : "FAIL"} ${entry.duration.toFixed(1)}s → ${where}/${take.files.video ?? "(no video)"}`;
    if (entry.ok) log.info(line);
    else log.error(line);
    if (take.files.sheet) log.info(`       contact sheet: ${where}/${take.files.sheet}`);
    for (const warning of take.warnings) log.warn(`       ! ${warning}`);
    return entry;
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    log.error(`  FAIL ${message}`);
    return failedTake(scenario, viewport, message);
  } finally {
    await ctx.closeAll();
  }
}

/** Records every selected `steps` scenario at each of its viewports, one take at a time, and updates `reels.json`. */
export async function recordReels(scenarios: Scenario[], config: Config, options: ReelOptions = {}): Promise<{ takes: ReelEntry[]; file: string }> {
  const log = options.log ?? noopLog;
  const recordable = scenarios.filter((scenario) => scenario.steps?.length);
  let selected = recordable;
  if (options.only?.length) {
    const unknown = options.only.filter((id) => !scenarios.some((scenario) => scenario.id === id));
    if (unknown.length) throw new Error(`Unknown scenario id(s): ${unknown.join(", ")}. Known: ${scenarios.map((scenario) => scenario.id).join(", ")}`);
    const withoutSteps = options.only.filter((id) => !recordable.some((scenario) => scenario.id === id));
    if (withoutSteps.length) throw new Error(`Only scenarios written with \`steps\` can be recorded: ${withoutSteps.join(", ")} write their own capture().`);
    selected = recordable.filter((scenario) => options.only?.includes(scenario.id));
  }
  if (selected.length === 0) throw new Error("No scenario has `steps`: only those can be recorded as videos.");
  const viewportFilter = options.viewports?.length ? options.viewports : null;
  if (viewportFilter) {
    const missing = viewportFilter.filter((name) => !config.viewports.some((viewport) => viewport.name === name));
    if (missing.length) throw new Error(`Unknown viewport(s): ${missing.join(", ")}. Known: ${config.viewports.map((viewport) => viewport.name).join(", ")}`);
  }

  const reelshot = options.reelshot ?? (await loadReelshot());
  // Fail before recording anything when the takes could not become videos.
  if (reelshot.h264Encoder && !(await reelshot.h264Encoder())) {
    throw new Error("This ffmpeg has no H.264 encoder (libx264 or libopenh264): install a build with one, then record again.");
  }
  const takes: ReelEntry[] = [];
  let file = path.join(config.outDir, REELS_FILE);
  // reels.json follows every take, so a run stopped halfway leaves no stale entries.
  const keep = async (entry: ReelEntry) => {
    takes.push(entry);
    file = await writeReels(config.outDir, [entry]);
  };
  const browser = await chromium.launch(config.launch);
  try {
    await warmUp(browser, config, log);
    for (const scenario of selected) {
      log.info(`\n== ${scenario.id}: ${scenario.title} ==`);
      const viewports = config.viewports.filter(
        (viewport) => (!scenario.viewports || scenario.viewports.includes(viewport.name)) && (!viewportFilter || viewportFilter.includes(viewport.name)),
      );
      if (viewports.length === 0) {
        log.warn("  skipped: no matching viewport");
        continue;
      }
      let state: unknown;
      try {
        state = scenario.setup ? await scenario.setup({ config, baseUrl: config.baseUrl, log }) : undefined;
      } catch (cause) {
        const message = `setup failed: ${cause instanceof Error ? cause.message : String(cause)}`;
        log.error(`  ${message}`);
        for (const viewport of viewports) await keep(failedTake(scenario, viewport, message));
        continue;
      }
      // One take at a time: a video is recorded in real time, and takes side by side stutter.
      for (const viewport of viewports) await keep(await recordOne(reelshot, browser, config, scenario, viewport, state, log, options.keepRaw ?? false));
      if (scenario.teardown) {
        await scenario.teardown({ config, baseUrl: config.baseUrl, state, log }).catch((cause: unknown) => log.warn(`  teardown failed: ${cause instanceof Error ? cause.message : String(cause)}`));
      }
    }
  } finally {
    await browser.close();
  }
  return { takes, file };
}
