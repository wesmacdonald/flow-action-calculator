# Flow Action Calculator

## Build and validation

- Use Bun for repository commands:
  - `bun run dev` - start the Vite app (normally managed by the preview runtime).
  - `bun run build` - production build.
  - `bun run preview` - serve the production build.
  - `bun run typecheck` - cheap TypeScript check.
  - `bun run lint` - run ESLint across the repository.
  - `bunx eslint src/pages/home.tsx src/lib/flow-analysis.ts` - lint specific source paths.
  - `bun run check` - required gate: parallel typecheck, Vite check build, and lint.
- This repository has no test script or app-level test suite. There is no single-test command to invoke. Use `bun run typecheck`, `bun run lint`, and ultimately `bun run check` for verification.
- `bun run check` includes `bun run build:check`, which uses `VITE_CHECK_MODE=true vite build`; do not replace it with `bun run build` as the final gate.

## Architecture

- This is a React 19, TypeScript, Vite 7, and Tailwind CSS 4 single-screen app.
- `src/routes.tsx` is the route manifest. Keep the `/` index route and `App.tsx`'s route wiring in sync when adding pages; do not hand-edit the `<Routes>` structure in `App.tsx`.
- `src/pages/home.tsx` owns the calculator page, imported-flow selection, assumptions controls, and UI composition.
- `src/lib/flow-analysis.ts` is the domain core:
  - parses direct JSON exports and solution/package `.zip` files,
  - models triggers, actions, scopes, conditions, switches, loops, pagination, and child flows,
  - calculates requests per run/day,
  - and maps connectors to licensing tiers and recommendations.
- Preserve the distinction between `ParsedFlow`, `FlowNode`, `Assumptions`, `Row`, and `Totals`; UI state should feed assumptions into `buildRows`/`computeTotals` rather than reimplementing the cost model.
- `src/lib/sample-flows.ts` supplies the initial local examples. `SAMPLE_FLOWS` is only seed data; it does not represent live connector data.
- Persisted flow records use `localStorage` under `STORAGE_KEY` in `home.tsx`. Reads and writes handle unavailable/invalid storage, and writes merge assumptions with defaults. Cross-tab updates are already handled with the `storage` event.

## Repository conventions

- Use the `@/` alias for `src/` imports.
- Use shadcn/Radix components from `src/components/ui/`; do not reimplement primitives when an existing component fits.
- Use Zustand only for shared client state (`useAppStore`, with narrow selectors). Use `useState` for local UI state and TanStack Query for server/connector data.
- Keep TanStack Query v5 object APIs, for example `useQuery({ queryKey, queryFn })`.
- Keep the app offline-friendly. Do not add remote font imports or public runtime credentials.
- Use native form controls or controlled state; use `useConfirm()` from `@/hooks/use-confirm` instead of browser confirmation dialogs.
- Use Sonner through `toast()` and keep status messages accessible through the app's existing `LiveStatus` pattern where appropriate.
- Keep connector/imported content untrusted: render it as text/React components, never via `dangerouslySetInnerHTML`. Wrap external URLs with `@/lib/safe-url` before using them as links.
- Preserve branch and loop semantics in `flow-analysis.ts`: worst-cost branch selection is the default, loop counts come from assumptions, and pagination contributes the configured extra page requests.
- Build UI with Tailwind CSS v4 semantic tokens and existing shadcn primitives. Edit `src/index.css` for theme tokens; see `THEMING.md` for the current OKLCH presets and dark-theme synchronization.
- Avoid import cycles. ESLint enforces `aether-app/no-import-cycle`.
- Do not edit generated or protected infrastructure: `src/App.tsx`, `src/main.tsx`, infrastructure in `src/lib/*transport*`, `src/lib/console-capture.ts`, `src/lib/query-cache.ts`, and capability implementation files explicitly marked locked by `AGENTS.md`. Add routes through `src/routes.tsx`, and use the prebuilt component controls rather than importing their underlying packages directly.
