# AGENTS.md — Autonomous AI Engineering Guide

**Project:** IceSpot Parlour Management System  
**Repository:** `nessentialscode/ice-spot`  
**Primary Stack:** Next.js 15 (App Router, React 19), TypeScript, Supabase (PostgreSQL 17.x, PostgREST, SSR Auth), Tailwind CSS.  
**Architecture:** Multi-Tenant Role-Isolated Cold-Chain Logistics & Parlour Management Portal.

---

## 1. Permanent Business Rules

All agents and autonomous processes must strictly enforce these immutable business logic and domain rules:

1. **Branch Order Submission:**
   - Branch Admins create and submit weekly stock replenishment orders for their authorized branch only (`/admin/branch`).
   - Each order contains line items quantified in crates.
   - *Implementation constraint:* The one-active-submitted-order-per-branch constraint (represented by partial index `idx_orders_one_pending_per_branch`) is an implementation constraint that must be verified against actual database schema and business requirements rather than assumed as an immutable domain rule.

2. **Super Admin Order Review & Allocation:**
   - Super Admin reviews submitted orders in `/admin/super-admin`.
   - Super Admin can approve requested quantities in full, partially approve, or request amendments.
   - Super Admin may approve orders even when factory stock is currently insufficient; approved orders remain approved and wait for stock availability.
   - Approving an order does not fail or get rejected solely due to insufficient stock.
   - Dispatch creation is strictly blocked until the required factory inventory is available to satisfy the approved order.

3. **Delivery Staff Self-Service Dispatch Scheduling:**
   - Delivery Staff independently view approved orders eligible for delivery (`/admin/delivery`).
   - Delivery Staff create dispatch trips for themselves without requiring Super Admin intervention.
   - Trip creation locks the driver assignment to the authenticated delivery staff user (`p_delivery_staff_id := auth.uid()`).

4. **Fleet Vehicle Assignment & Availability:**
   - Delivery Staff select an available fleet vehicle during trip setup.
   - Vehicles cannot be concurrently assigned to more than one active trip (`scheduled`, `loading`, `in_transit`, `return_pending`).
   - A vehicle does NOT become available merely because delivery stops are completed or a trip status is marked completed. Physical return to the factory must be confirmed before the vehicle becomes available for another dispatch assignment.
   - Reassigning a vehicle on an in-progress trip (e.g., breakdown) strictly requires Super Admin authority, a mandatory audit reason (minimum 5 characters), and logs a `VEHICLE_BREAKDOWN_REPLACEMENT` audit event.

5. **Two-Stage Delivery Verification:**
   - **Stage 1 (Delivery Recording):** Delivery Staff records delivered units, shortage quantities, and delivery notes at each parlour stop (`rpc_update_delivery_stop`). Stop status transitions to `delivered` or `partially-delivered`.
   - **Stage 2 (Receipt Confirmation):** Parlour physical receipt confirmation and stock transfer is strictly executed by Super Admin (`rpc_confirm_receipt`). Only Super Admin can confirm physical receipt and authorize ledger inventory adjustments.

6. **Dispatch Trip Lifecycle & Completion:**
   - A dispatch trip transitions through: `scheduled` $\rightarrow$ `loading` $\rightarrow$ `in_transit` $\rightarrow$ `completed` (or `return_pending` / `cancelled` / `failed`).
   - A dispatch trip can transition to `completed` only after **all** attached route stops have confirmed physical receipts in `public.receipts`.
   - Completing all stop receipts auto-completes the parent dispatch trip.

7. **Strict Priority Ordering & Stock Allocation (ATP):**
   - Available-to-Promise (ATP) inventory allocation must strictly follow priority rank: earliest requested delivery date (`week_start`), then earliest submission timestamp (`created_at`).
   - Priority rank evaluation: `ORDER BY COALESCE(week_start, created_at::date) ASC, created_at ASC`.
   - A lower-priority order cannot consume stock required to satisfy an earlier unselected order.

8. **Priority Override Safeguards:**
   - Bypassing strict FIFO priority ordering requires Super Admin authority, a mandatory documented business justification, and explicit logging in `public.audit_logs`.

9. **In-Transit Cancellation & Return-Pending Lifecycle:**
   - Cancelling an `in_transit` dispatch sets status to `return_pending` and logs intent.
   - It does **not** immediately release factory stock reservations or restore unfulfilled orders to `ready_for_dispatch`.
   - Stock physically on the vehicle remains unavailable until physical return to factory is confirmed and reconciled.

10. **Receipt Immutability:**
    - Confirmed receipts in `public.receipts` are permanently immutable.
    - Corrections or variances cannot overwrite confirmed receipt records; they must be resolved via separate audit-logged inventory adjustments (`public.inventory_movements`).

11. **Packaging Standard Invariant:**
    - One crate equals exactly 10 sticks (`STICKS_PER_CRATE = 10`).
    - Conversions between crates and stick units must maintain mathematical integrity across orders, invoices, and manifests.

12. **Historical Data Preservation:**
    - Historical dispatch records (e.g., `#1006`–`#1011`), receipt confirmations (e.g., `#4`–`#5`), invoices, and audit logs are production audit artifacts.
    - Never delete, truncate, or mutate historical records to satisfy tests or reset local state.

---

## 2. Architecture & Directory Layout (Observed Repository Snapshot)

> [!NOTE]
> The directory tree below represents an observed repository snapshot. Agents must verify actual files and directory structures on disk before relying on documented paths or assuming file locations.

```
.
├── src/
│   ├── app/                      # Next.js App Router
│   │   ├── admin/                # Role-gated administration portals
│   │   │   ├── branch/           # Branch Admin order creation & receiving
│   │   │   ├── delivery/         # Delivery Staff dispatch setup & stop execution
│   │   │   ├── super-admin/      # Super Admin approvals, monitoring & receipt confirmation
│   │   │   ├── layout.tsx        # Shared admin layout with navigation & auth guards
│   │   │   └── page.tsx          # Role-based dashboard dispatcher / login
│   │   ├── contact/              # Public contact and enquiry page
│   │   ├── flavours/             # Public product showcase
│   │   ├── locations/            # Public branch directory & live status
│   │   ├── layout.tsx            # Root application layout
│   │   └── page.tsx              # Public brand homepage
│   ├── components/               # Modular UI components
│   │   ├── admin/                # Admin shell, review modals, manifests, invoices
│   │   ├── delivery/             # Delivery GPS widgets, route stop controls
│   │   ├── home/                 # Public landing page sections
│   │   └── layout/               # Header, Footer, Topbar, Sidebar
│   ├── context/
│   │   ├── AdminContext.tsx      # Central admin state, optimistic updates, action bindings
│   │   └── OrderModalContext.tsx # Public ordering modal state
│   ├── lib/
│   │   ├── actions/              # Next.js Server Actions ("use server")
│   │   │   ├── auth.ts           # Authentication session & profile validation
│   │   │   ├── branches.ts       # Branch metadata & operational status
│   │   │   ├── dispatches.ts     # Dispatch trip creation, updates & stop tracking
│   │   │   ├── enquiries.ts      # Public enquiry rate limiting & submission
│   │   │   ├── inventory.ts      # Stock adjustments & inventory queries
│   │   │   ├── invoices.ts       # Commercial invoice generation & signing
│   │   │   └── orders.ts         # Order creation, approval, resubmission & receipt
│   │   └── supabase/             # Supabase clients & auth helpers
│   │       ├── client.ts         # Browser client (createBrowserClient)
│   │       ├── server.ts         # Server client (createServerClient with cookie handling)
│   │       └── server-auth.ts    # Role validation guards & session checkers
│   └── types/                    # Canonical TypeScript interfaces & enums
│       ├── admin.ts              # Order, Dispatch, Stop, Receipt, Profile types
│       └── gps.ts                # Telemetry & GPS tracking payload schemas
├── supabase/
│   └── migrations/               # Sequential PostgreSQL migration scripts
└── tests/                        # Node.js native test suite (`node --test`)
```

---

## 3. Development, Build, & Testing Commands

Always inspect `package.json` to discover current script definitions and dependencies before running commands. Execute commands in the workspace using PowerShell:

| Task | Command | Notes |
| :--- | :--- | :--- |
| **Development Server** | `npm run dev` | Starts local Next.js dev server. Inspect `package.json` for script options. |
| **Full Test Suite** | `npm test` | Runs the full native Node.js test suite configured in `package.json`. Always report actual execution results. |
| **Targeted Test** | `node --test tests/<filename>.test.mjs` | Executes a specific test file. |
| **Type Check** | `npx tsc --noEmit` | Strict TypeScript verification across all components, actions, and types. |
| **Production Build** | `npm run build` | Compiles and optimizes production bundle. Always report actual build results and route summaries. |
| **Linting** | `npm run lint` | Runs Next.js ESLint checks. |

*PowerShell execution tip:* Avoid chaining commands with `&&` in Windows PowerShell. Use `;` or test `$LASTEXITCODE`:
```powershell
npx tsc --noEmit; if ($LASTEXITCODE -eq 0) { npm run build }
```

---

## 4. Autonomous Execution Rules

When working autonomously on this codebase, Antigravity must adhere to the following principles:

1. **Inspect Before Modifying:**
   - Always read existing file implementations, type signatures, and calling sites before writing or modifying code.
   - Do not assume a feature or parameter is missing without checking the actual source code and migration history.

2. **Focused & Minimal Changes:**
   - Make the smallest change that fully and cleanly solves the task.
   - Do not rewrite or refactor working adjacent components unless required to resolve bugs or type errors.

3. **Autonomous Error Diagnosis & Self-Correction:**
   - Read terminal and test error messages carefully.
   - Diagnose root causes (e.g., missing enum members, type mismatches, SQL parameter differences).
   - Implement the fix directly and re-run the verification commands automatically without waiting for user prompting.

4. **Verify Until Acceptance or Genuine Blocker:**
   - Continue iterative execution until acceptance criteria pass and builds succeed.
   - If blocked by external factors (e.g., remote database migration required, missing credentials, contradictory specifications), stop cleanly, explain the exact blocker, and request guidance.

5. **Report Actual Verified Results:**
   - Never fabricate, hallucinate, or assume test results or database states.
   - Quote exact test counts and build outputs.

---

## 5. Safety and Approval Boundaries

### Permitted Autonomous Actions (Proceed Without Prompting)
- Read, search, and analyze project files and database migrations.
- Edit local application source code (`src/**/*`).
- Create, modify, and run local tests in `tests/`.
- Run safe local CLI commands: `npm test`, `node --test`, `npm run build`, `npx tsc --noEmit`, `npm run dev`.
- Inspect Git status, diffs, and branch logs.

### Strict STOP & User Approval Boundaries (Explicit Permission Required)
Antigravity must **STOP** and ask for explicit user confirmation before:
1. **Executing SQL against Remote Supabase:** Running queries or DDL on the live database (`punyeqlotfnvxhhugtud`).
2. **Applying Database Migrations:** Running `supabase db push`, `migration repair`, or executing migration scripts against remote environments.
3. **Modifying Production Data:** Mutating, deleting, or truncating rows in remote database tables.
4. **Altering Security & Auth Settings:** Modifying production RLS policies, service role keys, or authentication settings.
5. **Git Push / Remote Deployment:** Running `git push`, releasing tags, or triggering Vercel/production deployment workflows.
6. **Destructive Actions:** Deleting directories, historical data files, or unrecoverable assets.

---

## 6. Standard Development Procedure (10-Step Protocol)

For every development, maintenance, or enhancement task:

1. **Understand the Objective:** Clarify the business goal and technical scope.
2. **Inspect Relevant Code:** Examine affected components, Server Actions, types, and database RPCs.
3. **Identify Dependencies & Risks:** Check role isolation, RLS rules, and inventory impact.
4. **Formulate Plan:** Outline minimal, cohesive steps to achieve the outcome.
5. **Implement Changes:** Write clean, typed, and well-documented TypeScript code.
6. **Run Targeted Tests:** Validate the modified subsystem using relevant unit/integration tests.
7. **Run Full Test Suite:** Execute `npm test` to verify zero regressions across the codebase.
8. **Run Typecheck & Build:** Verify `npx tsc --noEmit` and `npm run build` succeed with exit code 0.
9. **Verify Acceptance Criteria:** Cross-check the implementation against the permanent business rules.
10. **Produce Completion Report:** Provide a concise summary containing:
    - What changed.
    - Files modified (with clickable links).
    - Commands executed.
    - Actual test and build outputs.
    - Any pending action requiring user approval.

---

## 7. Modern Web Engineering & Browser Quality Standards

All front-end, full-stack, and UI/UX modifications must satisfy the following engineering and verification standards:

### 1. Modern Engineering Practices
- **Framework & Stack Standards:** Follow current stable Next.js App Router (15.x), React 19, TypeScript, and Supabase SSR patterns compatible with installed project dependencies.
- **Strict Typing:** Enforce strict TypeScript types. Avoid `any`, unnecessary type assertions, duplicated logic, and dead code.
- **Maintainable Architecture:** Prefer reusable components, clear separation of concerns, and modular state management.
- **Security Boundaries:** Strictly respect server/client boundaries (`"use server"` vs `"use client"`). Never expose service role keys, secrets, or privileged credentials to client components.

### 2. UI and UX Quality
- **Design Respect:** Inspect existing UI designs, components, and Tailwind classes before modifying them. Maintain visual consistency, brand aesthetic, and responsive behavior.
- **Comprehensive States:** Handle and verify all UI states: loading, empty, error, success, and form validation states.
- **Accessibility & Standards:** Implement semantic HTML, full keyboard navigation, ARIA attributes where needed, and compliant color contrast.
- **Scope Discipline:** Focus changes on the requested task. Do not redesign or alter unrelated sections.

### 3. Browser-Based Verification
- **DevTools Inspection:** Utilize Chrome DevTools MCP tools to run the application locally and inspect live rendered pages.
- **End-to-End User Journeys:** Authenticate and test role-specific workflows across Branch Admin (`/admin/branch`), Super Admin (`/admin/super-admin`), and Delivery Staff (`/admin/delivery`).
- **Runtime Diagnostics:** Actively inspect browser console logs for JavaScript errors, unhandled exceptions, and React hydration or key warnings. Monitor network requests for failed API calls or unexpected 4xx/5xx responses.
- **Responsive Layout Verification:** Validate UI rendering and layout integrity across standard viewports: desktop, tablet, and mobile.
- **Lighthouse Performance & Audits:** Run Lighthouse audits when evaluating performance-critical pages (Core Web Vitals, accessibility, best practices).
- **Iterative Remediation:** Directly diagnose and fix issues discovered in the browser, repeating verification until clean.

### 4. Code Review and Self-Correction
- **Diff & Regression Review:** Carefully review every changed file and its git diff before reporting completion.
- **Risk Identification:** Check for potential regressions, security vulnerabilities, performance bottlenecks, and unnecessary complexity.
- **Automated Verification:** Run targeted tests, the full test suite (`npm test`), type check (`npx tsc --noEmit`), and production build (`npm run build`) where applicable.
- **Truthful Reporting:** Never claim a test, audit, or browser verification passed unless it was actually executed and succeeded.

### 5. Autonomous Workflow
- **Continuous Local Execution:** Continue implementation, testing, browser inspection, and code self-correction autonomously without interrupting the user for routine local development choices.
- **Escalate Only Genuine Blockers:** Stop and consult the user only when encountering an authentic blocker, ambiguous business specification, or protected operation requiring explicit approval.
