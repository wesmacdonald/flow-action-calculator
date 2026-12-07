import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowRightLeft,
  Boxes,
  ClipboardPaste,
  FileUp,
  GitBranch,
  Info,
  Layers,
  Repeat,
  Trash2,
  Zap,
  type LucideIcon,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { LiveStatus } from "@/components/live-status";
import { cn } from "@/lib/utils";
import {
  LIMITS,
  buildRows,
  chosenBranch,
  computeTotals,
  connectorUsage,
  defaultAssumptions,
  importFlowFile,
  loopCount,
  parseFlowJson,
  recommend,
  type Assumptions,
  type FlowNode,
  type ParsedFlow,
  type Row,
  type Tier,
} from "@/lib/flow-analysis";
import { SAMPLE_FLOWS } from "@/lib/sample-flows";

/* ------------------------------------------------------------- storage */

interface SavedFlow {
  id: string;
  name: string;
  source: string;
  importedAt: string;
  flow: ParsedFlow;
  assumptions: Assumptions;
}

const STORAGE_KEY = "aether:20177ee3-4c97-4ce4-b1bf-300e04e80e7a:records";
const STORAGE_VERSION = 1;

type ReadResult =
  | { status: "ok"; flows: SavedFlow[] }
  | { status: "empty" }
  | { status: "invalid" }
  | { status: "unavailable" };

function isSavedFlow(v: unknown): v is SavedFlow {
  if (typeof v !== "object" || v === null) return false;
  const f = v as Partial<SavedFlow>;
  return (
    typeof f.id === "string" &&
    typeof f.name === "string" &&
    typeof f.flow === "object" &&
    f.flow !== null &&
    Array.isArray(f.flow.actions) &&
    Array.isArray(f.flow.triggers) &&
    typeof f.assumptions === "object" &&
    f.assumptions !== null
  );
}

function readStored(): ReadResult {
  let raw: string | null;
  try {
    raw = window.localStorage.getItem(STORAGE_KEY);
  } catch {
    return { status: "unavailable" };
  }
  if (raw === null) return { status: "empty" };
  try {
    const parsed = JSON.parse(raw);
    const flows = Array.isArray(parsed) ? parsed : parsed?.flows;
    if (!Array.isArray(flows) || !flows.every(isSavedFlow)) return { status: "invalid" };
    return {
      status: "ok",
      flows: flows.map((f) => ({ ...f, assumptions: { ...defaultAssumptions(), ...f.assumptions } })),
    };
  } catch {
    return { status: "invalid" };
  }
}

function writeStored(flows: SavedFlow[]): boolean {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ version: STORAGE_VERSION, flows }));
    return true;
  } catch {
    return false;
  }
}

let idCounter = 0;
function newId(existing: SavedFlow[]): string {
  let id: string;
  do {
    idCounter += 1;
    id = `flow-${Date.now().toString(36)}-${idCounter}`;
  } while (existing.some((f) => f.id === id));
  return id;
}

function seedFlows(): SavedFlow[] {
  return SAMPLE_FLOWS.map((s, i) => ({
    id: `sample-${i + 1}`,
    name: s.name,
    source: s.source,
    importedAt: "2026-12-01T14:00:00.000Z",
    flow: parseFlowJson(JSON.stringify(s.definition), s.name),
    assumptions: { ...defaultAssumptions(), ...s.assumptions },
  }));
}

/* ----------------------------------------------------------- formatting */

const fmt = new Intl.NumberFormat("en-CA", { maximumFractionDigits: 0 });
const fmt1 = new Intl.NumberFormat("en-CA", { maximumFractionDigits: 1 });
const pct = (used: number, limit: number) => Math.round((used / limit) * 100);

type Tone = "green" | "amber" | "red" | "blue" | "gray";
const TONE: Record<Tone, { badge: string; bar: string }> = {
  green: { badge: "bg-emerald-100 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-200", bar: "bg-emerald-600" },
  amber: { badge: "bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200", bar: "bg-amber-500" },
  red: { badge: "bg-red-100 text-red-900 dark:bg-red-950 dark:text-red-200", bar: "bg-red-600" },
  blue: { badge: "bg-sky-100 text-sky-900 dark:bg-sky-950 dark:text-sky-200", bar: "bg-sky-600" },
  gray: { badge: "bg-muted text-foreground", bar: "bg-muted-foreground" },
};

function ToneBadge({ tone, children }: { tone: Tone; children: React.ReactNode }) {
  return (
    <span className={cn("inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-medium", TONE[tone].badge)}>
      <span className={cn("size-1.5 rounded-full", TONE[tone].bar)} aria-hidden="true" />
      {children}
    </span>
  );
}

const TIER_TONE: Record<Tier, Tone> = { standard: "green", premium: "amber", custom: "amber", unknown: "gray" };
const TIER_LABEL: Record<Tier, string> = { standard: "Standard", premium: "Premium", custom: "Premium (custom)", unknown: "Check tier" };

function nodeIcon(n: FlowNode, isTrigger: boolean): LucideIcon {
  if (isTrigger) return Zap;
  switch (n.container) {
    case "foreach":
    case "until":
      return Repeat;
    case "if":
      return GitBranch;
    case "switch":
      return ArrowRightLeft;
    case "scope":
      return Layers;
    default:
      return Boxes;
  }
}

function typeLabel(n: FlowNode, isTrigger: boolean): string {
  if (isTrigger) return n.type === "Recurrence" ? "Schedule trigger" : "Trigger";
  switch (n.container) {
    case "foreach":
      return "Apply to each";
    case "until":
      return "Do until";
    case "if":
      return "Condition";
    case "switch":
      return "Switch";
    case "scope":
      return "Scope";
  }
  if (n.childFlow) return "Run a child flow";
  const t = n.type.toLowerCase();
  if (t.startsWith("openapiconnection") || t.startsWith("apiconnection")) return "Connector action";
  if (t === "http") return "HTTP";
  if (t.includes("variable")) return "Variable";
  return n.type.replace(/([a-z])([A-Z])/g, "$1 $2");
}

/* ----------------------------------------------------------------- page */

export function HomePage() {
  const [flows, setFlows] = useState<SavedFlow[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [storage, setStorage] = useState<"ok" | "unavailable" | "invalid">("ok");
  const [saveFailed, setSaveFailed] = useState(false);
  const [announce, setAnnounce] = useState("");
  const [pasteOpen, setPasteOpen] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const flowsRef = useRef<SavedFlow[]>([]);
  flowsRef.current = flows;
  const announceSeq = useRef(0);

  useEffect(() => {
    const r = readStored();
    if (r.status === "ok") {
      setFlows(r.flows);
      setSelectedId(r.flows[0]?.id ?? null);
    } else {
      const seeded = seedFlows();
      setFlows(seeded);
      setSelectedId(seeded[0]?.id ?? null);
      if (r.status !== "empty") setStorage(r.status);
    }
    const onStorage = (e: StorageEvent) => {
      if (e.key !== STORAGE_KEY) return;
      const fresh = readStored();
      if (fresh.status === "ok") setFlows(fresh.flows);
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const say = (msg: string) => {
    announceSeq.current += 1;
    setAnnounce(`${msg} (${announceSeq.current})`);
  };

  const commit = (mutate: (current: SavedFlow[]) => SavedFlow[]): SavedFlow[] => {
    let base = flowsRef.current;
    if (storage === "ok") {
      const fresh = readStored();
      if (fresh.status === "ok") base = fresh.flows;
      else if (fresh.status === "invalid") setStorage("invalid");
      else if (fresh.status === "unavailable") setStorage("unavailable");
    }
    const next = mutate(base);
    if (storage === "ok") setSaveFailed(!writeStored(next));
    setFlows(next);
    return next;
  };

  const selected = flows.find((f) => f.id === selectedId) ?? flows[0];

  const addFlows = (parsed: ParsedFlow[], source: string) => {
    const now = new Date().toISOString();
    let firstId = "";
    const next = commit((cur) => {
      const added = parsed.map((p) => {
        const id = newId(cur);
        if (!firstId) firstId = id;
        return { id, name: p.name, source, importedAt: now, flow: p, assumptions: defaultAssumptions() };
      });
      return [...added, ...cur];
    });
    setSelectedId(firstId);
    const msg = parsed.length === 1 ? `Imported ${parsed[0].name}.` : `Imported ${parsed.length} flows.`;
    toast.success(msg);
    say(`${msg} ${next.length} flows in list.`);
  };

  const onFile = async (file: File | undefined) => {
    if (!file) return;
    try {
      addFlows(await importFlowFile(file), file.name);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "That file couldn't be imported.");
    } finally {
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  const updateAssumptions = (id: string, patch: (a: Assumptions) => Assumptions) => {
    commit((cur) => cur.map((f) => (f.id === id ? { ...f, assumptions: patch(f.assumptions) } : f)));
  };

  const removeFlow = (id: string) => {
    const idx = flowsRef.current.findIndex((f) => f.id === id);
    const name = flowsRef.current[idx]?.name ?? "flow";
    const next = commit((cur) => cur.filter((f) => f.id !== id));
    const target = next[Math.min(idx, next.length - 1)];
    setSelectedId(target?.id ?? null);
    say(`Removed ${name}. ${next.length} flows in list.`);
  };

  return (
    <div className="flex flex-1 flex-col lg:flex-row">
      <aside aria-label="Flows" className="flex shrink-0 flex-col border-b bg-card lg:w-72 lg:border-r lg:border-b-0">
        <div className="flex items-center justify-between px-4 pt-4 pb-2">
          <h2 className="text-sm font-semibold">Flows</h2>
          <span className="text-xs text-muted-foreground">{flows.length}</span>
        </div>
        <div className="flex gap-2 px-4 pb-3">
          <input
            ref={fileRef}
            type="file"
            accept=".zip,.json,application/zip,application/json"
            className="sr-only"
            tabIndex={-1}
            aria-hidden="true"
            onChange={(e) => onFile(e.target.files?.[0])}
          />
          <Button size="sm" className="flex-1" onClick={() => fileRef.current?.click()}>
            <FileUp aria-hidden="true" /> Import flow
          </Button>
          <Button size="sm" variant="outline" onClick={() => setPasteOpen(true)}>
            <ClipboardPaste aria-hidden="true" /> Paste
          </Button>
        </div>
        <ul className="flex-1 space-y-0.5 overflow-y-auto px-2 pb-2">
          {flows.map((f) => {
            const totals = computeTotals(f.flow, f.assumptions);
            const premium = connectorUsage(f.flow).some((c) => c.tier !== "standard" && c.tier !== "unknown");
            const rec = recommend(totals.perDay, f.assumptions.otherOwnerDaily, premium);
            const active = f.id === selected?.id;
            return (
              <li key={f.id}>
                <button
                  type="button"
                  aria-current={active ? "true" : undefined}
                  onClick={() => setSelectedId(f.id)}
                  className={cn(
                    "w-full rounded-md px-3 py-2 text-left outline-none focus-visible:outline-2 focus-visible:outline-ring",
                    active ? "bg-accent" : "hover:bg-accent/60",
                  )}
                >
                  <span className={cn("block truncate text-sm", active && "font-semibold")}>{f.name}</span>
                  <span className="mt-0.5 flex items-center justify-between gap-2 text-xs text-muted-foreground">
                    <span className="tabular-nums">{fmt.format(totals.perDay)} actions/day</span>
                    <span className="truncate">{shortRec(rec.key, rec.processCount)}</span>
                  </span>
                </button>
              </li>
            );
          })}
          {flows.length === 0 && (
            <li className="px-3 py-6 text-sm text-muted-foreground">No flows yet. Import a solution .zip, package .zip or definition .json.</li>
          )}
        </ul>
        <StorageNote storage={storage} saveFailed={saveFailed} />
      </aside>

      <section id="workspace" tabIndex={-1} aria-label="Calculator" className="min-w-0 flex-1 outline-none">
        {selected ? (
          <FlowWorkspace
            key={selected.id}
            saved={selected}
            onChange={(patch) => updateAssumptions(selected.id, patch)}
            onDelete={() => removeFlow(selected.id)}
          />
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-3 p-10 text-center">
            <FlowGlyph />
            <p className="text-sm text-muted-foreground">Import a flow export to calculate its daily actions.</p>
            <Button onClick={() => fileRef.current?.click()}>
              <FileUp aria-hidden="true" /> Import flow
            </Button>
          </div>
        )}
      </section>

      <PasteDialog
        open={pasteOpen}
        onOpenChange={setPasteOpen}
        onAdd={(text, name) => {
          try {
            addFlows([parseFlowJson(text, name || "Pasted flow")], "Pasted definition");
            setPasteOpen(false);
            return null;
          } catch (err) {
            return err instanceof Error ? err.message : "That definition couldn't be read.";
          }
        }}
      />
      <LiveStatus>{announce}</LiveStatus>
    </div>
  );
}

function shortRec(key: string, n: number): string {
  if (key === "m365") return "M365";
  if (key === "premium") return "Premium";
  if (key === "process") return n > 1 ? `Process ×${n}` : "Process";
  return "Over capacity";
}

function StorageNote({ storage, saveFailed }: { storage: string; saveFailed: boolean }) {
  return (
    <div className="space-y-2 border-t px-4 py-3 text-xs">
      {storage === "invalid" && (
        <p role="alert" className="text-red-800 dark:text-red-300">
          Saved flows couldn't be loaded. Changes are kept on this page only and your saved data is left untouched.
        </p>
      )}
      {(storage === "unavailable" || saveFailed) && (
        <p role="alert" className="text-red-800 dark:text-red-300">
          Your latest changes couldn't be saved in this browser. Keep this page open to avoid losing them.
        </p>
      )}
      <Popover>
        <PopoverTrigger asChild>
          <button type="button" className="inline-flex items-center gap-1.5 rounded text-muted-foreground underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-ring">
            <Info className="size-3.5" aria-hidden="true" /> Stored in this browser
          </button>
        </PopoverTrigger>
        <PopoverContent className="w-72 text-sm">
          Imported flows and your settings are saved in this browser only. They aren't shared with other people, aren't
          synced to other browsers or devices, are visible to anyone using this browser profile, and are removed if
          browser data is cleared.
        </PopoverContent>
      </Popover>
    </div>
  );
}

function FlowGlyph() {
  return (
    <svg width="120" height="64" viewBox="0 0 120 64" aria-hidden="true" className="text-muted-foreground">
      <rect x="4" y="22" width="28" height="20" rx="4" fill="none" stroke="currentColor" strokeWidth="2" />
      <rect x="46" y="22" width="28" height="20" rx="4" fill="none" stroke="currentColor" strokeWidth="2" />
      <rect x="88" y="22" width="28" height="20" rx="4" fill="none" stroke="currentColor" strokeWidth="2" />
      <path d="M32 32h14M74 32h14" stroke="currentColor" strokeWidth="2" />
    </svg>
  );
}

/* --------------------------------------------------------- flow detail */

function NumberField({
  id,
  label,
  value,
  onChange,
  suffix,
  max,
}: {
  id: string;
  label: string;
  value: number;
  onChange: (v: number) => void;
  suffix?: string;
  max?: number;
}) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id} className="text-xs font-medium">
        {label}
      </Label>
      <div className="flex items-center gap-2">
        <Input
          id={id}
          type="number"
          inputMode="numeric"
          min={0}
          max={max}
          value={Number.isFinite(value) ? value : 0}
          onChange={(e) => {
            const v = Math.max(0, Number(e.target.value) || 0);
            onChange(max !== undefined ? Math.min(max, v) : v);
          }}
          className="h-9 w-32 tabular-nums"
        />
        {suffix && <span className="text-xs text-muted-foreground">{suffix}</span>}
      </div>
    </div>
  );
}

function FlowWorkspace({
  saved,
  onChange,
  onDelete,
}: {
  saved: SavedFlow;
  onChange: (patch: (a: Assumptions) => Assumptions) => void;
  onDelete: () => void;
}) {
  const as = saved.assumptions;
  const rows = useMemo(() => buildRows(saved.flow, as), [saved.flow, as]);
  const totals = useMemo(() => computeTotals(saved.flow, as), [saved.flow, as]);
  const connectors = useMemo(() => connectorUsage(saved.flow), [saved.flow]);
  const needsPremium = connectors.some((c) => c.tier === "premium" || c.tier === "custom");
  const rec = recommend(totals.perDay, as.otherOwnerDaily, needsPremium);
  const maxRow = Math.max(1, ...rows.map((r) => r.requests));
  const imported = new Date(saved.importedAt).toLocaleDateString("en-CA", { year: "numeric", month: "short", day: "numeric" });

  return (
    <div className="mx-auto w-full max-w-7xl space-y-5 p-4 md:p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="truncate text-xl font-semibold tracking-tight">{saved.name}</h1>
          <p className="mt-0.5 text-sm text-muted-foreground">
            {saved.source} · imported {imported}
          </p>
        </div>
        <AlertDialog>
          <AlertDialogTrigger asChild>
            <Button variant="outline" size="sm">
              <Trash2 aria-hidden="true" /> Remove flow
            </Button>
          </AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Remove {saved.name}?</AlertDialogTitle>
              <AlertDialogDescription>This removes the flow and its settings from this calculator.</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction onClick={onDelete}>Remove</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </div>

      <div className="flex flex-wrap gap-x-8 gap-y-3 border-y py-4">
        <NumberField id="runs" label="Runs per day" value={as.runsPerDay} onChange={(v) => onChange((a) => ({ ...a, runsPerDay: v }))} />
        <NumberField
          id="retry"
          label="Retry allowance"
          suffix="% extra"
          max={500}
          value={as.retryPct}
          onChange={(v) => onChange((a) => ({ ...a, retryPct: v }))}
        />
        <NumberField
          id="other"
          label="Owner's other flows"
          suffix="actions/day"
          value={as.otherOwnerDaily}
          onChange={(v) => onChange((a) => ({ ...a, otherOwnerDaily: v }))}
        />
      </div>

      <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_360px]">
        <div className="min-w-0 space-y-2">
          <h2 className="text-sm font-semibold">Actions per run</h2>
          <div className="overflow-x-auto rounded-lg border">
            <Table aria-label={`Requests per run for ${saved.name}`}>
              <TableHeader>
                <TableRow>
                  <TableHead scope="col">Step</TableHead>
                  <TableHead scope="col">Setting</TableHead>
                  <TableHead scope="col" className="text-right">
                    Runs ×
                  </TableHead>
                  <TableHead scope="col" className="w-44 text-right">
                    Requests / run
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((r) => (
                  <StepRow key={r.node.id} row={r} as={as} maxRow={maxRow} onChange={onChange} />
                ))}
              </TableBody>
              <TableFooter>
                <TableRow>
                  <TableHead scope="row" colSpan={3} className="font-medium">
                    Subtotal
                  </TableHead>
                  <TableCell className="text-right tabular-nums">{fmt.format(totals.basePerRun)}</TableCell>
                </TableRow>
                {as.retryPct > 0 && (
                  <TableRow>
                    <TableHead scope="row" colSpan={3} className="font-medium">
                      Retry allowance ({as.retryPct}%)
                    </TableHead>
                    <TableCell className="text-right tabular-nums">+{fmt1.format(totals.perRun - totals.basePerRun)}</TableCell>
                  </TableRow>
                )}
                <TableRow>
                  <TableHead scope="row" colSpan={3} className="font-semibold">
                    Total per run
                  </TableHead>
                  <TableCell className="text-right font-semibold tabular-nums">{fmt1.format(totals.perRun)}</TableCell>
                </TableRow>
              </TableFooter>
            </Table>
          </div>
        </div>

        <ResultsPanel
          perRun={totals.perRun}
          perDay={totals.perDay}
          runs={as.runsPerDay}
          other={as.otherOwnerDaily}
          needsPremium={needsPremium}
          rec={rec}
          connectors={connectors}
        />
      </div>
    </div>
  );
}

function StepRow({
  row,
  as,
  maxRow,
  onChange,
}: {
  row: Row;
  as: Assumptions;
  maxRow: number;
  onChange: (patch: (a: Assumptions) => Assumptions) => void;
}) {
  const n = row.node;
  const Icon = nodeIcon(n, row.isTrigger);
  const dim = !row.counted;
  return (
    <TableRow className={cn(dim && "text-muted-foreground")}>
      <TableHead scope="row" className="h-auto py-2 font-normal">
        <div className="flex items-center gap-2" style={{ paddingLeft: row.depth * 20 }}>
          {row.depth > 0 && <span className="h-5 w-px shrink-0 bg-border" aria-hidden="true" />}
          <Icon className={cn("size-4 shrink-0", row.isTrigger ? "text-primary" : "text-muted-foreground")} aria-hidden="true" />
          <div className="min-w-0">
            {row.branchLabel && <span className="block text-[11px] font-medium uppercase tracking-wide text-muted-foreground">{row.branchLabel}</span>}
            <span className={cn("block truncate text-sm", !dim && "text-foreground")}>{n.name}</span>
            <span className="block text-xs text-muted-foreground">
              {typeLabel(n, row.isTrigger)}
              {dim && " · not counted"}
            </span>
          </div>
        </div>
      </TableHead>
      <TableCell className="py-2">
        <StepSetting node={n} as={as} onChange={onChange} />
      </TableCell>
      <TableCell className="py-2 text-right tabular-nums">{row.multiplier > 1 ? `×${fmt.format(row.multiplier)}` : ""}</TableCell>
      <TableCell className="py-2">
        <div className="flex items-center justify-end gap-2">
          <span className="h-1.5 w-20 overflow-hidden rounded-full bg-muted" aria-hidden="true">
            <span className="block h-full rounded-full bg-primary" style={{ width: `${(row.requests / maxRow) * 100}%` }} />
          </span>
          <span className="w-14 text-right tabular-nums">{row.counted ? fmt.format(row.requests) : "—"}</span>
        </div>
      </TableCell>
    </TableRow>
  );
}

function StepSetting({
  node,
  as,
  onChange,
}: {
  node: FlowNode;
  as: Assumptions;
  onChange: (patch: (a: Assumptions) => Assumptions) => void;
}) {
  const parts: React.ReactNode[] = [];
  if (node.container === "foreach" || node.container === "until") {
    const label = node.container === "until" ? "iterations" : "items";
    parts.push(
      <div key="loop" className="flex items-center gap-1.5">
        <Input
          type="number"
          min={0}
          aria-label={`${node.container === "until" ? "Iterations" : "Items"} per run for ${node.name}`}
          value={loopCount(node, as)}
          onChange={(e) => {
            const v = Math.max(0, Number(e.target.value) || 0);
            onChange((a) => ({ ...a, loops: { ...a.loops, [node.id]: v } }));
          }}
          className="h-8 w-24 tabular-nums"
        />
        <span className="text-xs text-muted-foreground">{label}</span>
      </div>,
    );
  }
  if (node.container === "if" || node.container === "switch") {
    const choice = as.branches[node.id] ?? "worst";
    const worst = chosenBranch(node, { ...as, branches: { ...as.branches, [node.id]: "worst" } });
    parts.push(
      <NativeSelect
        key="branch"
        size="sm"
        aria-label={`Branch counted for ${node.name}`}
        value={choice}
        onChange={(e) => {
          const v = e.target.value;
          onChange((a) => ({ ...a, branches: { ...a.branches, [node.id]: v } }));
        }}
        className="w-44"
      >
        <NativeSelectOption value="worst">Busiest branch{worst ? ` (${worst.label})` : ""}</NativeSelectOption>
        {node.branches.map((b) => (
          <NativeSelectOption key={b.key} value={b.key}>
            {b.label}
          </NativeSelectOption>
        ))}
      </NativeSelect>,
    );
  }
  if (node.paginated) {
    parts.push(
      <div key="pages" className="flex items-center gap-1.5">
        <Input
          type="number"
          min={0}
          aria-label={`Extra pages per run for ${node.name}`}
          value={as.pages[node.id] ?? 0}
          onChange={(e) => {
            const v = Math.max(0, Number(e.target.value) || 0);
            onChange((a) => ({ ...a, pages: { ...a.pages, [node.id]: v } }));
          }}
          className="h-8 w-20 tabular-nums"
        />
        <span className="text-xs text-muted-foreground">extra pages</span>
      </div>,
    );
  }
  if (node.childFlow) parts.push(<span key="child" className="text-xs text-muted-foreground">Child flow counted separately</span>);
  return parts.length ? <div className="flex flex-wrap items-center gap-2">{parts}</div> : null;
}

/* --------------------------------------------------------------- results */

function ResultsPanel({
  perRun,
  perDay,
  runs,
  other,
  needsPremium,
  rec,
  connectors,
}: {
  perRun: number;
  perDay: number;
  runs: number;
  other: number;
  needsPremium: boolean;
  rec: ReturnType<typeof recommend>;
  connectors: ReturnType<typeof connectorUsage>;
}) {
  const userUsage = perDay + other;
  const tiers = [
    {
      key: "m365",
      name: "Microsoft 365 licence",
      scope: "per user",
      limit: LIMITS.m365,
      used: userUsage,
      blocked: needsPremium,
    },
    { key: "premium", name: "Power Automate Premium", scope: "per user", limit: LIMITS.premium, used: userUsage, blocked: false },
    { key: "process", name: "Power Automate Process", scope: "per flow, per licence", limit: LIMITS.process, used: perDay, blocked: false },
  ];

  return (
    <div className="space-y-5">
      <section aria-labelledby="totals-h" className="rounded-lg border bg-card p-4">
        <h2 id="totals-h" className="text-sm font-semibold">
          Actions per day
        </h2>
        <p className="mt-1 text-4xl font-semibold tracking-tight tabular-nums">{fmt.format(perDay)}</p>
        <p className="mt-1 text-sm text-muted-foreground tabular-nums">
          {fmt1.format(perRun)} per run × {fmt.format(runs)} runs
        </p>
      </section>

      <section aria-labelledby="ladder-h" className="space-y-3">
        <h2 id="ladder-h" className="text-sm font-semibold">
          Daily request limits
        </h2>
        <ul className="space-y-3">
          {tiers.map((t) => {
            const p = pct(t.used, t.limit);
            const tone: Tone = t.blocked ? "amber" : p > 100 ? "red" : "green";
            const status = t.blocked ? "Premium connector used" : p > 100 ? "Over limit" : "Fits";
            return (
              <li key={t.key} className={cn("rounded-lg border p-3", rec.key === t.key && "border-primary ring-1 ring-primary")}>
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <p className="text-sm font-medium">{t.name}</p>
                    <p className="text-xs text-muted-foreground tabular-nums">
                      {fmt.format(t.limit)} / 24 h, {t.scope}
                    </p>
                  </div>
                  <ToneBadge tone={tone}>{status}</ToneBadge>
                </div>
                <div className="mt-2.5 h-2 overflow-hidden rounded-full bg-muted" aria-hidden="true">
                  <div className={cn("h-full rounded-full", TONE[tone].bar)} style={{ width: `${Math.min(100, p)}%` }} />
                </div>
                <p className="mt-1.5 text-xs tabular-nums">
                  {fmt.format(t.used)} used · {fmt.format(p)}% of limit
                </p>
              </li>
            );
          })}
        </ul>
      </section>

      <section aria-labelledby="rec-h" className="rounded-lg border bg-card p-4">
        <h2 id="rec-h" className="text-sm font-semibold">
          Licensing recommendation
        </h2>
        <p className="mt-2 text-base font-semibold">{rec.title}</p>
        <ul className="mt-2 list-disc space-y-1.5 pl-4 text-sm">
          {rec.key === "m365" && <li>Uses only standard connectors and stays within the 6,000 daily requests a Microsoft 365 licence includes.</li>}
          {rec.key === "premium" && needsPremium && <li>Uses a premium connector, so a Microsoft 365 licence isn't enough.</li>}
          {rec.key === "premium" && !needsPremium && <li>Daily usage is above the 6,000 a Microsoft 365 licence includes.</li>}
          {rec.key === "premium" && <li>Stays within the 40,000 daily requests of a Premium per-user licence.</li>}
          {rec.key === "process" && (
            <li>
              {fmt.format(perDay)} actions a day is more than a per-user licence covers. Each Process licence gives the flow 250,000 actions
              per 24 hours; up to 10 can be stacked on one flow.
            </li>
          )}
          {rec.key === "process" && <li>The flow must be in a solution to be assigned a Process licence.</li>}
          {rec.key === "over" && (
            <li>
              {fmt.format(perDay)} actions a day is above 10 stacked Process licences (2,500,000). Reduce actions per run or split the workload.
            </li>
          )}
          {(rec.key === "m365" || rec.key === "premium") && (
            <li>User licence limits are shared across every flow the owner runs, so include their other flows above.</li>
          )}
        </ul>
      </section>

      <section aria-labelledby="conn-h" className="space-y-2">
        <h2 id="conn-h" className="text-sm font-semibold">
          Connectors
        </h2>
        {connectors.length ? (
          <ul className="divide-y rounded-lg border">
            {connectors.map((c) => (
              <li key={c.key} className="flex items-center justify-between gap-2 px-3 py-2 text-sm">
                <span className="min-w-0 truncate">
                  {c.label} <span className="text-muted-foreground tabular-nums">· {c.count}</span>
                </span>
                <ToneBadge tone={TIER_TONE[c.tier]}>{TIER_LABEL[c.tier]}</ToneBadge>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted-foreground">Built-in actions only.</p>
        )}
      </section>
    </div>
  );
}

/* ------------------------------------------------------------ paste dialog */

function PasteDialog({
  open,
  onOpenChange,
  onAdd,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  onAdd: (text: string, name: string) => string | null;
}) {
  const [text, setText] = useState("");
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (open) {
      setText("");
      setName("");
      setError(null);
    }
  }, [open]);
  const empty = text.trim().length === 0;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Paste a flow definition</DialogTitle>
          <DialogDescription>Paste the flow's definition JSON, including its triggers and actions.</DialogDescription>
        </DialogHeader>
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (empty) return;
            setError(onAdd(text, name.trim()));
          }}
        >
          <div className="space-y-1.5">
            <Label htmlFor="paste-name">Flow name</Label>
            <Input id="paste-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Pasted flow" />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="paste-json">Definition JSON</Label>
            <Textarea
              id="paste-json"
              value={text}
              onChange={(e) => setText(e.target.value)}
              rows={10}
              className="font-mono text-xs"
              aria-invalid={error ? true : undefined}
              aria-describedby="paste-help"
            />
            <p id="paste-help" className={cn("text-xs", error ? "text-red-800 dark:text-red-300" : "text-muted-foreground")}>
              {error ?? "Required."}
            </p>
          </div>
          <DialogFooter>
            <Button type="submit" disabled={empty}>
              Add flow
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
