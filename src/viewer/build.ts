// Builds `index.html`: a single self-contained page that maps flows
// (transition diagrams) to the captured images.

import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readDiffReport } from "../diff.js";
import { MANIFEST_FILE, readManifest } from "../manifest.js";
import { readReels } from "../reel.js";
import type { CaptureEntry, Config, DiffResult, Flow, Logger, Manifest, ReelEntry, Scenario, ViewerLabels } from "../types.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));

const DEFAULT_LABELS: ViewerLabels = {
  flows: "Flows",
  viewportsLabel: "Viewport",
  diagram: "Flow diagram",
  screens: "{n} screens",
  sameFlow: "Screens in this flow",
  viewMode: "View",
  viewDiagram: "Selected screen",
  viewGrid: "All screens",
  viewCompare: "Compare viewports",
  fullFlow: "Full flow",
  searchPlaceholder: "Search screens…",
  copyLink: "Copy link",
  copied: "Copied",
  changedOnly: "Changed only",
  allScreens: "All screens",
  previousChange: "Previous change",
  nextChange: "Next change",
  before: "Before",
  after: "After",
  difference: "Difference",
  changed: "changed",
  newCapture: "new",
  diffError: "diff error",
  missingCount: "missing",
  failedCount: "failed",
  noMatches: "No matching screens.",
  noChanges: "No changed screens in this view.",
  openOriginal: "Open full size",
  noImage: "No capture (transition target)",
  transitionOnly: "This node is a transition target and has no screenshot.",
  missingImage: "Not captured yet: {path}",
  size: "Size",
  url: "URL",
  capturedAt: "Captured",
  scenario: "Scenario",
  unassigned: "Other captures",
  unassignedDescription: "Captures that no flow references.",
  generatedAt: "Generated",
  viewVideo: "Video",
  noVideo: "No video of this flow at this viewport yet. Record one with {command}",
  contactSheet: "Contact sheet",
  videoFailed: "The recording stopped: {error}",
};

/** Injected into the page as `DATA`; mirrored in client-globals.d.ts. */
export interface ViewerData {
  flows: Flow[];
  viewports: Array<{ name: string; width: number; height: number; label: string }>;
  captures: CaptureEntry[];
  diffResults: DiffResult[];
  flowStatuses: Record<string, ViewerFlowStatus>;
  /** Videos of flows (`flowshot reel`), from reels.json. */
  reels: ReelEntry[];
  labels: ViewerLabels;
  generatedAt: string;
}

export interface ViewerFlowStatus {
  changed: number;
  new: number;
  errors: number;
  missing: number;
  failures: number;
}

export interface MissingImage {
  flow: string;
  node: string;
  path: string;
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] ?? char);
}

/**
 * The takes the viewer can show: of scenarios and flows that still exist, and for each flow and
 * viewport only the newest (a renamed scenario may have left an older take of the same flow).
 */
export function viewerReels(takes: ReelEntry[], scenarios: Scenario[], flows: Flow[]): ReelEntry[] {
  const newest = new Map<string, ReelEntry>();
  for (const take of takes) {
    if (!scenarios.some((scenario) => scenario.id === take.scenario) || !flows.some((flow) => flow.id === take.flow)) continue;
    const key = `${take.flow}/${take.viewport}`;
    const seen = newest.get(key);
    if (!seen || seen.recordedAt < take.recordedAt) newest.set(key, take);
  }
  return [...newest.values()];
}

/** Flows declared by scenarios, in scenario order. */
export function collectFlows(scenarios: Scenario[]): Flow[] {
  const flows: Flow[] = [];
  for (const scenario of scenarios) {
    for (const flow of scenario.flows ?? []) {
      if (flows.some((existing) => existing.id === flow.id)) throw new Error(`Duplicate flow id "${flow.id}" (scenario ${scenario.id})`);
      flows.push({ ...flow, group: flow.group ?? scenario.group ?? scenario.title });
    }
  }
  return flows;
}

/** Images in the manifest that no flow node references, as a grid flow. */
function unassignedFlow(flows: Flow[], captures: CaptureEntry[], labels: ViewerLabels): Flow | null {
  const referenced = new Set(flows.flatMap((flow) => flow.nodes.map((node) => node.image).filter((image): image is string => Boolean(image))));
  const ids = [...new Set(captures.map((capture) => capture.id))].filter((id) => !referenced.has(`${id}.png`)).sort();
  if (ids.length === 0) return null;
  const columns = 6;
  const rows = Math.ceil(ids.length / columns);
  return {
    id: "__unassigned",
    title: labels.unassigned,
    group: labels.unassigned,
    description: labels.unassignedDescription,
    diagramHeight: Math.max(200, rows * 80 + 40),
    nodes: ids.map((id, index) => ({
      id: `u${index}`,
      title: path.basename(id),
      condition: path.dirname(id),
      image: `${id}.png`,
      x: ((index % columns) + 0.5) * (100 / columns),
      y: ((Math.floor(index / columns) + 0.5) / rows) * 100,
    })),
    edges: [],
  };
}

/** Flow nodes whose image is absent from the manifest, per viewport. */
export function missingImages(flows: Flow[], manifest: Manifest): MissingImage[] {
  const present = new Set(manifest.captures.map((capture) => capture.path));
  const missing: MissingImage[] = [];
  for (const flow of flows) {
    if (flow.id === "__unassigned") continue;
    const viewports = flow.viewports ?? manifest.viewports.map((viewport) => viewport.name);
    for (const node of flow.nodes) {
      if (!node.image) continue;
      for (const viewport of viewports) {
        const file = `${viewport}/${node.image}`;
        if (!present.has(file)) missing.push({ flow: flow.id, node: node.id, path: file });
      }
    }
  }
  return missing;
}

export interface BuildViewerInput {
  scenarios: Scenario[];
  config: Config;
  log?: Logger;
}

/** Write `<outDir>/index.html`. */
export async function buildViewer({ scenarios, config, log }: BuildViewerInput): Promise<{ output: string; flows: Flow[]; missing: MissingImage[] }> {
  const manifest = await readManifest(config.outDir);
  if (!manifest) throw new Error(`${path.join(config.outDir, MANIFEST_FILE)} not found. Run \`flowshot run\` first.`);

  const labels: ViewerLabels = { ...DEFAULT_LABELS, ...(config.viewer.labels ?? {}) };
  const flows = collectFlows(scenarios);
  const extra = unassignedFlow(flows, manifest.captures, labels);
  if (extra) flows.push(extra);
  if (flows.length === 0) throw new Error("No flows to show: declare `flows` on at least one scenario.");

  const missing = missingImages(flows, manifest);
  const diffReport = await readDiffReport(config.outDir);
  const diffResults = diffReport?.manifestGeneratedAt === manifest.generatedAt ? diffReport.results : [];
  const flowScenarios = new Map(scenarios.flatMap((scenario) => scenario.flows.map((flow) => [flow.id, scenario.id] as const)));
  const flowStatuses = Object.fromEntries(flows.map((flow) => {
    const viewports = flow.viewports ?? manifest.viewports.map((viewport) => viewport.name);
    const paths = new Set(flow.nodes.flatMap((node) => node.image ? viewports.map((viewport) => `${viewport}/${node.image}`) : []));
    const results = diffResults.filter((result) => paths.has(result.path));
    const scenario = flowScenarios.get(flow.id);
    const failures = scenario
      ? manifest.failures.filter((failure) => failure.scenario === scenario && (!failure.viewport || viewports.includes(failure.viewport))).length
      : 0;
    return [flow.id, {
      changed: results.filter((result) => result.status === "changed").length,
      new: results.filter((result) => result.status === "new").length,
      errors: results.filter((result) => result.status === "error").length,
      missing: missing.filter((entry) => entry.flow === flow.id).length,
      failures,
    } satisfies ViewerFlowStatus];
  }));

  const data: ViewerData = {
    flows,
    viewports: manifest.viewports.map((viewport) => ({
      ...viewport,
      label: config.viewer.viewportLabels?.[viewport.name] ?? viewport.name,
    })),
    captures: manifest.captures,
    diffResults,
    flowStatuses,
    reels: viewerReels((await readReels(config.outDir))?.takes ?? [], scenarios, flows),
    labels,
    generatedAt: manifest.generatedAt,
  };

  const [css, js, template] = await Promise.all([
    readFile(path.join(HERE, "viewer.css"), "utf8"),
    readFile(path.join(HERE, "client.js"), "utf8"),
    readFile(path.join(HERE, "template.html"), "utf8"),
  ]);

  const viewportButtons = data.viewports
    .map((viewport, index) => `<button type="button" data-viewport="${escapeHtml(viewport.name)}" aria-pressed="${index === 0}">${escapeHtml(viewport.label)}</button>`)
    .join("");

  const html = template
    .replaceAll("{{lang}}", escapeHtml(config.viewer.lang))
    .replaceAll("{{title}}", escapeHtml(config.viewer.title))
    .replaceAll("{{subtitle}}", escapeHtml(config.viewer.subtitle))
    .replaceAll("{{generatedAt}}", escapeHtml(`${labels.generatedAt}: ${new Date(manifest.generatedAt).toLocaleString()}`))
    .replaceAll("{{viewportButtons}}", viewportButtons)
    .replaceAll("{{labels.flows}}", escapeHtml(labels.flows))
    .replaceAll("{{labels.viewportsLabel}}", escapeHtml(labels.viewportsLabel))
    .replaceAll("{{labels.diagram}}", escapeHtml(labels.diagram))
    .replaceAll("{{labels.sameFlow}}", escapeHtml(labels.sameFlow))
    .replaceAll("{{labels.viewMode}}", escapeHtml(labels.viewMode))
    .replaceAll("{{labels.viewDiagram}}", escapeHtml(labels.viewDiagram))
    .replaceAll("{{labels.viewGrid}}", escapeHtml(labels.viewGrid))
    .replaceAll("{{labels.viewCompare}}", escapeHtml(labels.viewCompare))
    .replaceAll("{{labels.viewVideo}}", escapeHtml(labels.viewVideo))
    .replaceAll("{{labels.fullFlow}}", escapeHtml(labels.fullFlow))
    .replaceAll("{{labels.searchPlaceholder}}", escapeHtml(labels.searchPlaceholder))
    .replaceAll("{{labels.copyLink}}", escapeHtml(labels.copyLink))
    .replaceAll("{{labels.changedOnly}}", escapeHtml(labels.changedOnly))
    .replaceAll("{{labels.previousChange}}", escapeHtml(labels.previousChange))
    .replaceAll("{{labels.nextChange}}", escapeHtml(labels.nextChange))
    .replaceAll("{{labels.before}}", escapeHtml(labels.before))
    .replaceAll("{{labels.after}}", escapeHtml(labels.after))
    .replaceAll("{{labels.difference}}", escapeHtml(labels.difference))
    .replaceAll("{{labels.openOriginal}}", escapeHtml(labels.openOriginal))
    .replace("/*{{css}}*/", () => css)
    .replace("/*{{data}}*/", () => `const DATA = ${JSON.stringify(data).replace(/</g, "\\u003c")};`)
    .replace("/*{{js}}*/", () => js);

  const output = path.resolve(config.outDir, "index.html");
  await writeFile(output, html, "utf8");
  log?.info(`saved ${output} (${manifest.captures.length} captures, ${flows.length} flows)`);
  return { output, flows, missing };
}
