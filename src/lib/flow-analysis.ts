// Parses Power Automate cloud flow definitions and estimates Power Platform
// requests per run / per day, then maps usage onto Microsoft's published
// 24-hour request limits.

export type ContainerKind = "foreach" | "until" | "if" | "switch" | "scope";

export interface Branch {
  key: string;
  label: string;
  nodes: FlowNode[];
}

export interface FlowNode {
  id: string;
  name: string;
  type: string;
  kind?: string;
  container?: ContainerKind;
  branches: Branch[];
  connector?: string;
  paginated: boolean;
  childFlow: boolean;
}

export interface ParsedFlow {
  name: string;
  triggers: FlowNode[];
  actions: FlowNode[];
}

export interface Assumptions {
  runsPerDay: number;
  retryPct: number;
  otherOwnerDaily: number;
  loops: Record<string, number>;
  branches: Record<string, string>;
  pages: Record<string, number>;
}

export const DEFAULT_LOOP_ITEMS = 10;
export const DEFAULT_UNTIL_ITERATIONS = 5;

export function defaultAssumptions(): Assumptions {
  return { runsPerDay: 24, retryPct: 0, otherOwnerDaily: 0, loops: {}, branches: {}, pages: {} };
}

/* ---------------------------------------------------------------- parsing */

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

function extractConnector(a: Json): string | undefined {
  const inputs = isObj(a.inputs) ? a.inputs : undefined;
  const host = inputs && isObj(inputs.host) ? inputs.host : undefined;
  if (!host) return undefined;
  const m = JSON.stringify(host).match(/shared_[a-z0-9_-]+/i);
  return m ? m[0].toLowerCase() : undefined;
}

function orderByRunAfter(entries: [string, Json][]): [string, Json][] {
  const placed = new Set<string>();
  const names = new Set(entries.map(([n]) => n));
  const out: [string, Json][] = [];
  let remaining = [...entries];
  while (remaining.length) {
    const next = remaining.filter(([, a]) => {
      const deps = isObj(a.runAfter) ? Object.keys(a.runAfter) : [];
      return deps.every((d) => placed.has(d) || !names.has(d));
    });
    const batch = next.length ? next : [remaining[0]];
    for (const e of batch) {
      out.push(e);
      placed.add(e[0]);
    }
    remaining = remaining.filter((e) => !batch.includes(e));
  }
  return out;
}

function parseActions(dict: unknown, parentId: string): FlowNode[] {
  if (!isObj(dict)) return [];
  const entries = Object.entries(dict).filter((e): e is [string, Json] => isObj(e[1]));
  return orderByRunAfter(entries).map(([name, a]) => parseNode(name, a, parentId));
}

function parseNode(name: string, a: Json, parentId: string): FlowNode {
  const id = parentId ? `${parentId}/${name}` : name;
  const type = typeof a.type === "string" ? a.type : "Unknown";
  const t = type.toLowerCase();
  const node: FlowNode = {
    id,
    name: name.replace(/_/g, " "),
    type,
    kind: typeof a.kind === "string" ? a.kind : undefined,
    branches: [],
    connector: extractConnector(a),
    paginated: isObj(a.runtimeConfiguration) && isObj(a.runtimeConfiguration.paginationPolicy),
    childFlow: t === "workflow",
  };
  if (t === "foreach" || t === "until" || t === "scope") {
    node.container = t as ContainerKind;
    node.branches = [{ key: "body", label: "", nodes: parseActions(a.actions, id) }];
  } else if (t === "if") {
    node.container = "if";
    const elseActions = isObj(a.else) ? a.else.actions : undefined;
    node.branches = [
      { key: "yes", label: "If yes", nodes: parseActions(a.actions, `${id}:yes`) },
      { key: "no", label: "If no", nodes: parseActions(elseActions, `${id}:no`) },
    ];
  } else if (t === "switch") {
    node.container = "switch";
    const cases = isObj(a.cases) ? a.cases : {};
    node.branches = Object.entries(cases).map(([k, c]) => ({
      key: `case:${k}`,
      label: `Case ${isObj(c) && c.case !== undefined ? String(c.case) : k}`,
      nodes: parseActions(isObj(c) ? c.actions : undefined, `${id}:${k}`),
    }));
    node.branches.push({
      key: "default",
      label: "Default",
      nodes: parseActions(isObj(a.default) ? a.default.actions : undefined, `${id}:default`),
    });
  }
  return node;
}

function findDefinition(obj: unknown): { def: Json; name?: string } | null {
  if (!isObj(obj)) return null;
  if (isObj(obj.triggers) || (isObj(obj.actions) && typeof obj.$schema === "string")) return { def: obj };
  const props = isObj(obj.properties) ? obj.properties : undefined;
  if (props && isObj(props.definition)) {
    return { def: props.definition, name: typeof props.displayName === "string" ? props.displayName : undefined };
  }
  if (isObj(obj.definition)) return { def: obj.definition, name: typeof obj.name === "string" ? obj.name : undefined };
  return null;
}

export function parseFlowJson(text: string, fallbackName: string): ParsedFlow {
  let obj: unknown;
  try {
    obj = JSON.parse(text);
  } catch {
    throw new Error("This file isn't valid JSON.");
  }
  const found = findDefinition(obj);
  if (!found) throw new Error("No flow definition (triggers and actions) was found in this content.");
  const triggers = parseActions(found.def.triggers, "trigger");
  const actions = parseActions(found.def.actions, "");
  if (!triggers.length && !actions.length) throw new Error("The flow definition has no triggers or actions.");
  return { name: (found.name ?? fallbackName).trim() || "Imported flow", triggers, actions };
}

/* ------------------------------------------------------------ zip reading */

interface ZipEntry {
  name: string;
  read: () => Promise<string>;
}

async function readZip(buf: ArrayBuffer): Promise<ZipEntry[]> {
  const view = new DataView(buf);
  let eocd = -1;
  for (let i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 65557); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("This doesn't look like a valid .zip package.");
  const count = view.getUint16(eocd + 10, true);
  let p = view.getUint32(eocd + 16, true);
  const dec = new TextDecoder();
  const entries: ZipEntry[] = [];
  for (let i = 0; i < count; i++) {
    if (view.getUint32(p, true) !== 0x02014b50) break;
    const method = view.getUint16(p + 10, true);
    const compSize = view.getUint32(p + 20, true);
    const nameLen = view.getUint16(p + 28, true);
    const extraLen = view.getUint16(p + 30, true);
    const commentLen = view.getUint16(p + 32, true);
    const local = view.getUint32(p + 42, true);
    const name = dec.decode(new Uint8Array(buf, p + 46, nameLen));
    p += 46 + nameLen + extraLen + commentLen;
    const lName = view.getUint16(local + 26, true);
    const lExtra = view.getUint16(local + 28, true);
    const start = local + 30 + lName + lExtra;
    const data = new Uint8Array(buf, start, compSize);
    entries.push({
      name,
      read: async () => {
        if (method === 0) return dec.decode(data);
        if (method !== 8) throw new Error("Unsupported compression in package.");
        const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw" as CompressionFormat));
        return new Response(stream).text();
      },
    });
  }
  return entries;
}

function nameFromPath(path: string): string {
  const base = path.split("/").pop() ?? path;
  return base
    .replace(/\.json$/i, "")
    .replace(/-?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, "")
    .replace(/[_-]+/g, " ")
    .trim();
}

async function readManifestName(entries: ZipEntry[]): Promise<string | undefined> {
  const manifest = entries.find((e) => /^manifest\.json$/i.test(e.name));
  if (!manifest) return undefined;
  try {
    const m = JSON.parse(await manifest.read());
    const d = m?.details?.displayName;
    return typeof d === "string" ? d : undefined;
  } catch {
    return undefined;
  }
}

/** Accepts a solution .zip, a legacy package .zip, or a definition .json. */
export async function importFlowFile(file: File): Promise<ParsedFlow[]> {
  const fallback = file.name.replace(/\.(json|zip)$/i, "");
  if (/\.zip$/i.test(file.name)) {
    const entries = await readZip(await file.arrayBuffer());
    const candidates = entries.filter(
      (e) => /^workflows\/.+\.json$/i.test(e.name) || /\/definition\.json$/i.test(e.name),
    );
    if (!candidates.length) throw new Error("No cloud flow was found in this package.");
    const manifestName = await readManifestName(entries);
    const flows: ParsedFlow[] = [];
    for (const c of candidates) {
      const isLegacy = /\/definition\.json$/i.test(c.name);
      const name = isLegacy && manifestName && candidates.length === 1 ? manifestName : nameFromPath(c.name);
      flows.push(parseFlowJson(await c.read(), name || fallback));
    }
    return flows;
  }
  return [parseFlowJson(await file.text(), fallback)];
}

/* --------------------------------------------------------------- counting */

export function loopCount(node: FlowNode, as: Assumptions): number {
  const v = as.loops[node.id];
  if (typeof v === "number" && v >= 0) return v;
  return node.container === "until" ? DEFAULT_UNTIL_ITERATIONS : DEFAULT_LOOP_ITEMS;
}

function ownCost(node: FlowNode, as: Assumptions): number {
  return 1 + (node.paginated ? Math.max(0, as.pages[node.id] ?? 0) : 0);
}

function groupCost(nodes: FlowNode[], as: Assumptions): number {
  return nodes.reduce((s, n) => s + nodeCost(n, as), 0);
}

export function chosenBranch(node: FlowNode, as: Assumptions): Branch | undefined {
  const choice = as.branches[node.id] ?? "worst";
  if (choice !== "worst") {
    const b = node.branches.find((x) => x.key === choice);
    if (b) return b;
  }
  let best: Branch | undefined;
  let bestCost = -1;
  for (const b of node.branches) {
    const c = groupCost(b.nodes, as);
    if (c > bestCost) {
      best = b;
      bestCost = c;
    }
  }
  return best;
}

function nodeCost(node: FlowNode, as: Assumptions): number {
  const own = ownCost(node, as);
  switch (node.container) {
    case "foreach":
    case "until":
      return own + loopCount(node, as) * groupCost(node.branches[0]?.nodes ?? [], as);
    case "scope":
      return own + groupCost(node.branches[0]?.nodes ?? [], as);
    case "if":
    case "switch": {
      const b = chosenBranch(node, as);
      return own + (b ? groupCost(b.nodes, as) : 0);
    }
    default:
      return own;
  }
}

export interface Row {
  node: FlowNode;
  depth: number;
  branchLabel?: string;
  multiplier: number;
  counted: boolean;
  requests: number;
  isTrigger: boolean;
}

export function buildRows(flow: ParsedFlow, as: Assumptions): Row[] {
  const rows: Row[] = [];
  for (const t of flow.triggers.slice(0, 1)) {
    rows.push({ node: t, depth: 0, multiplier: 1, counted: true, requests: 1, isTrigger: true });
  }
  const walk = (nodes: FlowNode[], depth: number, mult: number, counted: boolean, branchLabel?: string) => {
    nodes.forEach((n, i) => {
      rows.push({
        node: n,
        depth,
        branchLabel: i === 0 ? branchLabel : undefined,
        multiplier: mult,
        counted,
        requests: counted ? ownCost(n, as) * mult : 0,
        isTrigger: false,
      });
      if (n.container === "foreach" || n.container === "until") {
        walk(n.branches[0]?.nodes ?? [], depth + 1, mult * loopCount(n, as), counted);
      } else if (n.container === "scope") {
        walk(n.branches[0]?.nodes ?? [], depth + 1, mult, counted);
      } else if (n.container === "if" || n.container === "switch") {
        const chosen = chosenBranch(n, as);
        for (const b of n.branches) {
          walk(b.nodes, depth + 1, mult, counted && b === chosen, b.label);
        }
      }
    });
  };
  walk(flow.actions, 0, 1, true);
  return rows;
}

export interface Totals {
  basePerRun: number;
  perRun: number;
  perDay: number;
}

export function computeTotals(flow: ParsedFlow, as: Assumptions): Totals {
  const basePerRun = Math.min(flow.triggers.length, 1) + groupCost(flow.actions, as);
  const perRun = basePerRun * (1 + Math.max(0, as.retryPct) / 100);
  return { basePerRun, perRun, perDay: Math.ceil(perRun * Math.max(0, as.runsPerDay)) };
}

export function collectNodes(flow: ParsedFlow): FlowNode[] {
  const out: FlowNode[] = [];
  const walk = (nodes: FlowNode[]) =>
    nodes.forEach((n) => {
      out.push(n);
      n.branches.forEach((b) => walk(b.nodes));
    });
  walk(flow.triggers);
  walk(flow.actions);
  return out;
}

/* -------------------------------------------------------------- licensing */

export type Tier = "premium" | "standard" | "custom" | "unknown";

const CONNECTORS: Record<string, { label: string; tier: Tier }> = {
  shared_office365: { label: "Office 365 Outlook", tier: "standard" },
  shared_outlook: { label: "Outlook.com", tier: "standard" },
  shared_sharepointonline: { label: "SharePoint", tier: "standard" },
  shared_teams: { label: "Microsoft Teams", tier: "standard" },
  shared_onedriveforbusiness: { label: "OneDrive for Business", tier: "standard" },
  shared_excelonlinebusiness: { label: "Excel Online (Business)", tier: "standard" },
  shared_office365users: { label: "Office 365 Users", tier: "standard" },
  shared_office365groups: { label: "Office 365 Groups", tier: "standard" },
  shared_planner: { label: "Planner", tier: "standard" },
  shared_approvals: { label: "Approvals", tier: "standard" },
  shared_flowpush: { label: "Notifications", tier: "standard" },
  shared_todo: { label: "Microsoft To Do", tier: "standard" },
  shared_microsoftforms: { label: "Microsoft Forms", tier: "standard" },
  shared_onenote: { label: "OneNote", tier: "standard" },
  shared_wordonlinebusiness: { label: "Word Online (Business)", tier: "standard" },
  shared_rss: { label: "RSS", tier: "standard" },
  shared_sendmail: { label: "Mail", tier: "standard" },
  shared_flowmanagement: { label: "Power Automate Management", tier: "standard" },
  shared_commondataserviceforapps: { label: "Microsoft Dataverse", tier: "premium" },
  shared_sql: { label: "SQL Server", tier: "premium" },
  shared_azureblob: { label: "Azure Blob Storage", tier: "premium" },
  shared_servicebus: { label: "Azure Service Bus", tier: "premium" },
  shared_azuread: { label: "Microsoft Entra ID", tier: "premium" },
  shared_webcontents: { label: "HTTP with Microsoft Entra ID", tier: "premium" },
  shared_uiflow: { label: "Desktop flows", tier: "premium" },
  shared_salesforce: { label: "Salesforce", tier: "premium" },
};

export interface ConnectorUse {
  key: string;
  label: string;
  tier: Tier;
  count: number;
}

export function connectorUsage(flow: ParsedFlow): ConnectorUse[] {
  const map = new Map<string, ConnectorUse>();
  const add = (key: string, label: string, tier: Tier) => {
    const e = map.get(key) ?? { key, label, tier, count: 0 };
    e.count++;
    map.set(key, e);
  };
  for (const n of collectNodes(flow)) {
    const t = n.type.toLowerCase();
    if (t === "http" || t === "httpwebhook") add("builtin_http", "HTTP", "premium");
    else if (t === "request" && (n.kind ?? "").toLowerCase() === "http")
      add("builtin_request", "When an HTTP request is received", "premium");
    else if (n.connector) {
      const known = CONNECTORS[n.connector];
      if (known) add(n.connector, known.label, known.tier);
      else if (/-5f[0-9a-f]{6,}/i.test(n.connector)) add(n.connector, "Custom connector", "custom");
      else add(n.connector, n.connector.replace(/^shared_/, ""), "unknown");
    }
  }
  return [...map.values()].sort((a, b) => b.count - a.count);
}

export const LIMITS = {
  m365: 6_000,
  premium: 40_000,
  process: 250_000,
  maxProcessStack: 10,
};

export interface Recommendation {
  key: "m365" | "premium" | "process" | "over";
  title: string;
  processCount: number;
}

export function recommend(perDay: number, otherOwnerDaily: number, needsPremium: boolean): Recommendation {
  const userUsage = perDay + Math.max(0, otherOwnerDaily);
  if (!needsPremium && userUsage <= LIMITS.m365)
    return { key: "m365", title: "Microsoft 365 licence (seeded Power Automate)", processCount: 0 };
  if (userUsage <= LIMITS.premium) return { key: "premium", title: "Power Automate Premium (per user)", processCount: 0 };
  const n = Math.ceil(perDay / LIMITS.process);
  if (n <= LIMITS.maxProcessStack)
    return {
      key: "process",
      title: n === 1 ? "Power Automate Process licence" : `${n} stacked Power Automate Process licences`,
      processCount: n,
    };
  return { key: "over", title: "Exceeds the largest single-flow capacity", processCount: LIMITS.maxProcessStack };
}
