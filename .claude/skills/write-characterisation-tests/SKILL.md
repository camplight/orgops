---
name: write-characterisation-tests
description: Pin the current behaviour of one bounded context of apps/user-ui/src/App.tsx as characterisation tests through the rendered App, the fake backend and the fake WebSocket, before any code of that context moves (step 1, "Characterise", of every phase 1 to 6 in docs/plans/user-ui-hexagonal-refactor.md). Use when the user says "characterise", "characterisation tests", "pin the behaviour", "safety net", "start phase <n>", or "step 1 of phase <n>". Writes no production code.
---

# Write characterisation tests

This skill covers **step 1 of each refactor phase**: find out what one bounded
context of `App.tsx` does today, and pin it as tests that pass against the
current code. Steps 2 to 7 (domain, boundary, application, hook, UI, close) then
move the code while these tests stay green and unchanged.

Read first, every time:

- `docs/plans/user-ui-hexagonal-refactor.md`: section 3.3 for the phase (state,
  functions, effects, JSX, endpoints, "Watch" notes), section 3.4 for the
  scenario catalogue, section 4 for behaviour that is easy to break.
- `apps/user-ui/src/characterisation/*.test.tsx`: the tests that exist, and the
  helpers and words they already use.
- `apps/user-ui/src/test-support/`: what the fake backend, the fake WebSocket and
  the factories can do today.

Sources and what each one contributes are in
[references/sources.md](references/sources.md).

## How this differs from writing tests first

| TDD / acceptance tests | Characterisation tests (this skill) |
|---|---|
| The expected value comes from the rule. | The expected value comes from **what the code does now**. |
| A new test must fail (RED). | A new test must **pass** against the current code. |
| Then prove it passes for the right reason. | Then prove it **can fail**: break the code, see the test go red, revert. |
| Open questions go to the user before you write tests. | Odd behaviour is **pinned, not fixed**, and noted in the findings file. |
| The test may change as the feature grows. | The test **does not change** after its commit, except to fix a test that was wrong (say why in the commit message). |

The tests are the only safety net for the moves that follow. The owner's
decision: do not write unit tests for code that only moves. So a behaviour that
no characterisation test pins is a behaviour that the refactor may break
silently.

## 1. Inventory: what does this context do?

Build a behaviour inventory before you write a test (Feathers: characterise the
area you are about to change, not the whole system).

1. Start from the phase's catalogue entries in section 3.4. They are the minimum,
   not the full list.
2. Read every item that section 3.3 lists for the phase in `App.tsx`: state,
   functions, effects, JSX, and the endpoints they call. For each one, write
   down:
   - **Rules**: each decision the code makes (each `if`, early return, `?:`,
     `filter`, `catch`, disabled flag). One line per rule, in the words the UI
     uses.
   - **Paths** per rule: the happy path, each error path (HTTP error, network
     error, empty data), and the boundaries (0, 1, many; the first and the last
     item; a value just over a limit).
   - **Interactions** with other contexts: what this context reads from or
     triggers in another one (for example, logout closes the WebSocket). The
     "Watch" notes in 3.3 and the items in section 4 are always interactions to
     pin.
3. Mark each rule with how a user sees it: text, role, `aria-*` state, focus,
   URL, a request to the backend, a WebSocket frame. A rule with **no
   observable effect** cannot be characterised through the UI. List it in the
   report; do not test it through internals.
4. Mark odd behaviour: a rule that looks like a bug, a message that contradicts
   the UI, a state that never resets. You will pin it as it is.

Check the shape of the inventory:

- Every catalogue scenario for the phase maps to rules on the inventory.
- Every endpoint in the phase's table is used by at least one path.
- Every "Watch" note and every section 4 item that touches this context has a
  path.
- A rule with many paths is probably several rules. Split it.

There is no gate to ask the user here: the code answers "what should happen".
Ask the user only if the inventory shows that the phase table in 3.3 is wrong
(an item belongs to another context, or something big is missing from it).

## 2. Name the tests

- One file per context: `apps/user-ui/src/characterisation/<context>.characterisation.test.tsx`
  (for example `identity.characterisation.test.tsx`).
- `describe("<context>")`, then one nested `describe` per catalogue scenario,
  with its number: `describe("1. loading and login screens", ...)`. Inventory
  rules that are not in the catalogue get their own `describe` after the
  numbered ones, without a number.
- One `it` per **path**. The name says what the user sees, in present tense, in
  the UI's words: `it("shows the server error text when login fails")`. Not
  `it("works")`, not `it("calls handleLogin")`.
- Pinned odd behaviour says so in the name, so nobody "fixes" the test later:
  `it("keeps the typed password after a failed login (pinned)")`.
- Order: the simplest happy path first, then errors, then interactions.

## 3. Write each test

### The four layers (Dave Farley)

```
Test case        it("shows the server error text when login fails")   - only domain words
DSL              signIn(user, { username, password })                 - helpers in the test file or test-support/
Protocol driver  screen.getByRole / getByLabelText / user.type        - the only code that knows the DOM
System           <App /> in StrictMode + PortsProvider, MSW backend, fake WebSocket
```

- The body of a test reads like its name: arrange the backend, act through
  helpers, assert what the user sees. No `document.querySelector` in the body.
- Reuse helpers that already exist. When a second test file needs a helper,
  move it to `src/test-support/app-driver.ts` and import it from there in the
  new file. Leave already committed characterisation files as they are.

### Arrange

- Build the world with `startFakeBackend({ ... })` and the factories (`aUser`,
  `aSession`, `aChannel`, `anAgent`, `aTeam`, `anEvent`, `aMessageEvent`,
  `aTraceEvent`, `atMinute`). Override only the fields that change the outcome
  (BRIEF: Essential). Use real-looking values ("general", "alice"), not "x".
- Inject failures with `backend.failRequest({ method, path, status, error })`.
- Each test starts its own backend and renders with `renderApp()`. No `let`, no
  `beforeEach`, no shared state between tests. `setup.ts` already resets MSW,
  sockets, stubs and the URL after each test.
- For a deep link or a share token, set the URL with
  `window.history.replaceState(null, "", "/?channel=...")` **before**
  `renderApp()`.
- If the fake backend cannot express a path (a missing endpoint, a missing
  failure mode), extend `src/test-support/` in its own commit
  (`test(user-ui): let the fake backend ...`) before the characterisation
  commit. `onUnhandledRequest: "error"` makes a missing handler fail loudly.
  Do not stub `fetch` or the API module instead.

### Act

- Act as a user: `const { user } = renderApp()`, then `user.type`,
  `user.click`, `user.keyboard`. Not `fireEvent`, unless userEvent cannot do
  it (paste of files is the likely case; say why in the helper's name).
- Realtime: push server frames with `broadcastEvent(...)` or a socket's
  `receive(...)`; drop a connection with the fake socket. Wait for the
  subscription first (see `subscribedSocket` in the smoke tests).
- Timers (reconnect backoff, polling): `vi.useFakeTimers({ shouldAdvanceTime: true })`
  and `userEvent.setup({ advanceTimers: vi.advanceTimersByTime })`; advance by
  the exact delays the code uses, and one millisecond less to show nothing
  happens early.

### Assert

- Query the way a user finds things (Testing Library priority): `getByRole`
  with `name`, `getByLabelText`, `getByPlaceholderText`, `getByText`. Then
  `aria-*` and `title`. A CSS class only when it is the only signal (for
  example a trace chip's tone); say so in the helper's name
  (`chipTone(...)`).
- Wait with `findBy...` or `waitFor` for async UI. Assert absence with
  `queryBy...` **after** something that proves the UI has settled (for
  example, the new content is there), never as the first assertion.
- Assert what the user sees, plus the **observable** side effects at the
  boundary: requests that reached the fake backend (`backend.state()`), frames
  sent over the fake WebSocket, the URL. Never React state, refs, or calls to
  internal functions.
- Pin exact text where the text is the behaviour (error messages, labels). Use
  a regular expression only for the part of the text that is not stable.
- Each test pins one path. Several `expect`s are fine when they describe one
  outcome.

### Code style in tests

Strict TypeScript, no `any`, no `as`, no `let`, no mutation, no comments,
options objects for helpers with more than one parameter, `readonly` types.
`if (!(x instanceof HTMLElement)) throw ...` is the accepted narrowing in
drivers.

## 4. Verify: green, stable, and able to fail

Run the file (sandbox is fine; MSW needs no port):

```bash
npm run --workspace @orgops/user-ui test -- src/characterisation/<context>.characterisation.test.tsx
```

Check every new test:

- [ ] It ran and **passed** against the current code, with no production
      change.
- [ ] It passed **three runs in a row** (flaky characterisation tests are
      worse than none; a flake is usually a missing `findBy` or a timer).
- [ ] No `act(...)` warning, no unhandled-request error, no React key or
      StrictMode warning in the output that the test introduced.

A test that **fails** against the current code is a wrong test: the expected
value is your guess, not the behaviour. Read the failure (Feathers: let the
failure tell you what the code does), change the expectation to what the code
does, and if that looks like a bug, pin it and note it (section 5).

### Sensing pass: prove each rule is guarded

For **each rule** on the inventory, break it once in `App.tsx`:

1. Make one small change that breaks the rule (invert a condition, drop an
   early return, skip a state reset, change a message, remove a request).
2. Run the context's file. At least one test must fail **on an assertion**
   (not a crash or a timeout), and the failing test must be the one whose name
   covers that rule.
3. Revert with `git checkout -- apps/user-ui/src/App.tsx`, and check
   `git status` shows no change in `src/` outside the test files.

If nothing fails, the rule is not guarded: add or sharpen a test, then break
the rule again. If only an unrelated test fails, the right test is too weak.
List every break and which test caught it in the report.

### Then the full checks

```bash
npm run --workspace @orgops/user-ui test
```

```bash
npm run --workspace @orgops/user-ui lint
```

```bash
npm run user-ui:build
```

All user-ui tests, including the whole-app smoke tests and earlier phases'
characterisation files, must pass.

## 5. Odd behaviour and bugs

- Pin it. The refactor must not change it.
- Add it to `docs/plans/user-ui-findings.md` (create the file if it is
  missing): context, what happens, what one would expect, the test that pins
  it.
- Do not fix it in this phase. A fix is a separate change, and it will change
  the pinned test on purpose.

## 6. Commit

One commit, test files only (plus test-support extensions in their own earlier
commit):

```
test(user-ui): characterise <context>

<n> tests for catalogue scenarios <list> and <m> extra rules.
Sensing pass: broke <k> rules in App.tsx, each caught by its test, reverted.
Pinned odd behaviour: <list> | none.
```

After this commit the tests are frozen. In steps 2 to 7, a red characterisation
test means the move changed behaviour: revert the step and make it smaller. Do
not edit the test.

## Anti-patterns

| Smell | Fix |
|---|---|
| Expected values written from the plan or from what the code "should" do | Read the code; let a failing run tell you; pin what it does. |
| Fixing a bug while characterising | Pin it, note it in the findings file, fix it later. |
| Testing extracted helpers or hooks directly | Test through the rendered `App` only. The internals are about to move. |
| `vi.mock` of `api.ts`, `fetch` or a module of the app | Use the MSW fake backend; extend it if needed. |
| Asserting state, refs, call counts of internal functions | Assert what the user sees, the requests, the frames, the URL. |
| `getByTestId`, `container.querySelector` in the test body | Roles, labels, text; selectors only inside a named driver helper. |
| `waitFor` around an action, or with several assertions inside | Act outside; `findBy` or one assertion per `waitFor`. |
| `queryBy...` absence check as the first assertion | Wait for something present first, then check the absence. |
| Real timers and `sleep` for backoff and polling | Fake timers; advance by the code's exact delays. |
| A rule that no test fails for when broken | Add or sharpen a test until the sensing pass catches it. |
| One giant test that walks the whole context | One path per `it`; the smoke tests already do the walk. |
| Editing an earlier phase's characterisation test | Only to fix a wrong test, and the commit message says why. |
| Production code changed "to make it testable" | Not in this step. Extend test-support instead, or report the gap. |

## Report

```
Phase <n>: <context>
Inventory: <rules, one line each, with their paths>
Catalogue scenarios covered: <numbers> | missing: <numbers and why>
Not observable through the UI: <rules> | none
Tests: src/characterisation/<context>.characterisation.test.tsx - <k> tests, 3/3 runs green
Sensing pass: <rule - change made - test that failed> (one line per rule)
Test-support changes: <what was added> | none
Pinned odd behaviour: <item - findings file entry> | none
CHECKS: user-ui tests <passed>/<total>, lint ok, build ok
Next: step 2 (domain) of phase <n>
Commit: test(user-ui): characterise <context>
```
