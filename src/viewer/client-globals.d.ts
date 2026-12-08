// Globals available to client.ts inside the generated index.html.
// `DATA` is injected by build.ts (see ViewerData there).

interface ViewerFlowNode {
  id: string;
  title: string;
  condition?: string;
  image?: string;
  note?: string;
  x: number;
  y: number;
}

interface ViewerFlow {
  id: string;
  title: string;
  group?: string;
  description?: string;
  viewports?: string[];
  diagramHeight?: number;
  nodes: ViewerFlowNode[];
  edges?: Array<[string, string, string?]>;
}

interface ViewerCapture {
  id: string;
  path: string;
  scenario: string;
  viewport: string;
  url: string;
  width: number | null;
  height: number | null;
  capturedAt: string;
}

type ViewerDiffStatus = "changed" | "same" | "new" | "error";

interface ViewerDiffResult {
  path: string;
  scenario: string;
  viewport: string;
  status: ViewerDiffStatus;
  ratio?: number;
  changedPixels?: number;
  sizeChanged?: boolean;
  notes?: string[];
  regions?: Array<{ x: number; y: number; width: number; height: number; image: string | null }>;
  omittedRegions?: number;
  diffImage?: string | null;
  message?: string;
}

interface ViewerFlowStatus {
  changed: number;
  new: number;
  errors: number;
  missing: number;
  failures: number;
}

interface ViewerReel {
  scenario: string;
  flow: string;
  viewport: string;
  ok: boolean;
  error?: string;
  duration: number;
  files: { video?: string; poster?: string; sheet?: string; timeline: string; report: string };
  steps: Record<string, number>;
  warnings: string[];
  recordedAt: string;
}

interface ViewerData {
  flows: ViewerFlow[];
  viewports: Array<{ name: string; width: number; height: number; label: string }>;
  captures: ViewerCapture[];
  diffResults: ViewerDiffResult[];
  flowStatuses: Record<string, ViewerFlowStatus>;
  reels: ViewerReel[];
  labels: Record<string, string>;
  generatedAt: string;
}

declare const DATA: ViewerData;
