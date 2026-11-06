# Optional E2B visual check

The **Use E2B** switch in **Make an update → Release scope** opts the next campaign
update into one disposable browser-check job. It defaults to off after opening a
launch or refreshing the page. The original campaign revision, AI audit, review,
and human approval workflow remains in place.

After normal rendering and audit, the job selects the first **up to three HTML
copy previews in release-scope order**. It does not inspect native presentations,
PDFs, videos, or graphic outputs. Playwright runs Chromium at **1280 × 900** and
checks:

- The rendered page contains text.
- The page does not overflow horizontally.
- Resource requests have not failed or been blocked, and images are not broken.

Each checked preview gets a real PNG of its **first desktop viewport**. The review
screen shows the images, findings, coverage count, cleanup state, and a JSON report.
**Pass** means only those checks passed. **Fail** means a check found a problem.
**Unavailable** means setup, execution, evidence retention, or cleanup could not be
confirmed. This is advisory evidence, not design certification, a mobile or
accessibility audit, or a preview of a deployed website. It does not automatically
approve or block a release. Human review and existing approval requirements remain.

The screenshots and report are review evidence, excluded from publisher packages.
The progress screen includes a separate visual-check step. It says when a sandbox
is being requested, confirms that it is running only after creation succeeds, and
then reports retrieval and cleanup. Local rehearsal progress is labeled
**SIMULATED E2B / local Chrome** throughout. Failure and cleanup messages replace
running messages; no sandbox is claimed when setup is missing or creation fails.
Evidence is tied to the candidate fingerprint and selected HTML hashes. Candidate
changes hide stale evidence and its artifact URLs. Editing, correcting, or
rechecking a candidate never silently starts another E2B job: start a new opted-in
update when a fresh check is wanted. At most one sandbox is requested per opted-in
update; an ambiguous create is not retried.

## Start with the local rehearsal

Requires Node.js 22+ and an installed Google Chrome. Dependencies are locked:
`e2b@2.59.0` and development dependency `playwright@1.58.2`. On a fresh checkout:

```sh
npm ci --ignore-scripts
npm run demo:visual
```

Open **http://127.0.0.1:8143**, choose the synthetic local campaign, select
**Make an update**, enable **Use E2B**, and select **Update campaign**. Two fictional
pages exercise a clean result and intentional horizontal overflow. The review panel
shows both screenshots and a **SIMULATED** banner. This rehearsal uses real local
Chrome with a simulated E2B adapter and synthetic AI responses. It makes no E2B,
AI-provider, or Drive calls and needs no keys. Its fresh data stays under
`.local/visual-demo-*`; Ctrl-C stops the server. It does not use existing launches.

```sh
npm test                       # full regression suite; synthetic providers
npm run test:visual             # adapter and workflow tests; no browsers or APIs
npm run test:visual:browser     # real local Chrome, synthetic worker and UI tests
```

Browser tests require permission for local loopback listeners and child browser
processes. They create a fresh headless Chrome profile, never the user's profile.
They retain synthetic screenshots under `.local/visual-browser-evidence/`.
Local Chrome testing is not proof that the Linux E2B template works.

## View an existing real E2B result without another run

After a successful synthetic live smoke test, run:

```sh
npm run review:visual
```

Open **http://127.0.0.1:8144**, open the campaign, choose **Open version**, and
scroll to **E2B visual check** in the approval screen. This displays the most
recent verified live smoke result, including its real PNGs, findings, lifecycle
and cleanup. To choose a particular saved run, pass its evidence directory:
`npm run review:visual -- .local/e2b-live-smoke-XXXXXX`.

This viewer verifies artifact hashes and initializes a temporary copy of the
saved synthetic campaign. The original evidence remains unchanged. New runs,
edits, approvals and publication are blocked, and no E2B or AI provider is called.
No key is needed. Ctrl-C stops the viewer and removes its temporary copy.

## Live setup

Live sandbox use, template construction, and upload of any campaign content need
the operator's authorization. Do not put keys in chat, source, `.env`, shell
profiles, screenshots, logs, or commands containing their literal values.

1. Use an authorized account and obtain a key privately from the
   [E2B dashboard](https://console.e2b.dev/?tab=keys).
2. Prepare a template with Playwright and Chromium. The default base image alone
   is insufficient. The supplied build script installs pinned Playwright and
   Chromium with dependencies under `/opt/campaign-visual`; it copies **no repo
   or campaign files**. It requests 2 vCPU / 2048 MiB. Building is a separate,
   potentially billable operation. This recipe completed a synthetic live check
   on 2026-11-06; each new account, build or run still needs operator authorization.
3. Start the app with the key, `E2B_VISUAL_TEMPLATE`, and the explicit server gate
   `CAMPAIGN_CONTROL_E2B_ENABLED=1`. The UI toggle alone cannot bypass this gate.
   Ordinary AI updates separately require the selected AI provider's credentials.

Inspect the template recipe locally without any E2B call:

```sh
node scripts/build-visual-template.mjs --print
```

Only after authorizing the template build, this local **zsh** block prompts for a
key without echoing it or putting the value in history. The variable exists only
in the subshell and its child process. Use a Terminal session without input
recording; clear the clipboard afterward if used to paste the key.

```zsh
(
  set +x
  set +v
  unset E2B_DEBUG
  IFS= read -rs 'E2B_API_KEY?E2B API key (hidden, this session only): ' || exit 2
  printf '\n'
  [[ -n "$E2B_API_KEY" ]] || exit 2
  export E2B_API_KEY
  node scripts/build-visual-template.mjs --allow-paid-template-build
)
```

After a successful build and separate authorization for sandbox use and the
selected content transfer, use the same hidden-prompt wrapper with its final
command replaced by:

```sh
CAMPAIGN_CONTROL_E2B_ENABLED=1 E2B_VISUAL_TEMPLATE=campaign-control-visual-v1 \
  PORT=8143 CAMPAIGN_CONTROL_DATA_DIR="$PWD/.local/visual-app-data" \
  npm start -- --campaign "$PWD/fictitious-ai/campaigns/pro500-lite"
```

This uses the included fictional three-asset campaign and a separate application
data directory. Select a valid AI model in **AI settings**, then perform an update
with **Use E2B** on. A new account/template, network failure, or missing browser
must show **Unavailable**, never a fabricated screenshot or a simulated success.
The live server is not started by the build script.

## Data and lifecycle boundaries

The job uploads exactly two files: `input.json` (selected asset IDs, their rendered
HTML, and SHA-256 hashes) and `worker.mjs` (the purpose-built checker source).
Rendered HTML contains campaign copy, title/description, and embedded styling or
branding. Real campaign previews therefore contain private content when the
campaign is private. An existing Drive read grant does not authorize sending that
content to E2B. No whole repository, source campaign directory, Drive token, AI key,
or E2B key is uploaded as a job file. The E2B key authenticates host-side SDK calls.

The sandbox requests a **120-second kill expiry**, a **60-second worker timeout**,
no outbound internet, and no unauthenticated public access. Page scripts and
service workers are disabled. Browser resource requests are blocked, so a page
that depends on external images/fonts can fail; this check intentionally does not
fetch them. There is no package install during a campaign run; dependencies must
already exist in the template. Uploads are limited to three 250 KB HTML previews;
reports and PNGs are size-checked and validated against the selected inputs.

The host retrieves the JSON findings and PNGs, then calls `kill()` in `finally`.
Cleanup `destroyed` or `already-absent` is confirmed by the SDK response. An
unconfirmed cleanup changes the result to **Unavailable**, even if checks passed.
Inspect the recorded sandbox ID in E2B. If creation was ambiguous, inspect the
dashboard for purpose `campaign-control-visual-check` before retrying. A host
crash can prevent `finally`; server expiry is a fallback, not proof of deletion.

The template build and running sandboxes may consume credits or incur charges;
the timeout is not a billing cap. Review account terms and
[current public pricing](https://e2b.dev/pricing) before authorizing live use.
On 2026-11-06, an authorized synthetic live run completed in Linux E2B, returned
three 1280 × 900 PNGs, and confirmed sandbox destruction. The saved artifact hashes
and screenshots were checked locally. WEB-1 passed all three checks; WEB-2 failed
the intentional horizontal-overflow check; WEB-3 failed the intentional blocked
image check. Thus overall `status: fail` is the expected advisory finding, while
`liveVerified: true` confirms the smoke test succeeded. AI responses were synthetic.
This validates the tested template and narrow checks, not general design quality
or independent enforcement of every sandbox network rule. Each future live run
requires authorization for its usage and selected data.

The adapter now supplies the fixed, non-secret
`PLAYWRIGHT_BROWSERS_PATH=/opt/campaign-visual/browsers` through
[E2B's command environment](https://docs.e2b.dev/sandbox/environment-variables)
before starting the worker's Node process. No host environment or credentials are
forwarded. Playwright resolves the browser cache when its module loads, so setting
the value afterward would be too late. This reuses the installed binaries and
requires no template rebuild. Offline regression tests check both the missing
variable failure mechanism and resolution with the explicit command environment.
The successful live run also confirmed matching package/cache paths and an
executable headless shell with this configuration. Preserve existing receipts and
any single-attempt guard; do not reset a completed launcher to repeat a paid run.

## Safe failure diagnostics

The worker checkpoints `diagnostic.json` as it moves through module loading,
browser-path checks, input validation, browser launch, rendering, screenshot
capture and cleanup. The record keeps only allowlisted stages, error names/codes
and categories, a bounded asset index and exit code, and boolean checks. It never
stores raw exception messages, stacks, stdout/stderr, paths, URLs, environment
values, or preview content. A message may be inspected in memory to recognize a
known error category, then discarded. Unknown fields and oversized records are
rejected or dropped again by the host adapter.

Browser checks distinguish the configured cache, the path reported by
`chromium.executablePath()`, and the expected Linux x64 headless-shell binary for
the template's pinned Playwright 1.58.2 (revision 1208). They record whether each
binary exists and is readable/executable, without retaining its path. Separate
booleans check that the loaded Playwright and core packages both match 1.58.2 and
that the runtime is Linux x64. This
distinction matters because [Playwright uses a separate headless shell by
default](https://playwright.dev/docs/browsers#chromium-headless-shell). These are
configuration checks, not proof of a successful launch. The pinned headless-shell
check must be updated if the template dependency changes. Local Chrome rehearsals
use a channel override, so template-path checks may correctly be false.
Recognized missing-OS-dependency launch messages retain only the
`browser-dependencies` category; this is not a complete installed-library audit.
[Playwright requires matching browser binaries](https://playwright.dev/docs/browsers)
and [system dependencies](https://playwright.dev/docs/docker). These checks help
isolate configuration failures without retaining private exception details.

After any attempted worker execution, the adapter tries to retrieve this sidecar
with a five-second request timeout **before** sandbox destruction. A single
prefixed, sanitized JSON line in command output provides a fallback if the file
cannot be read. Raw command output is not persisted. Adapter failure, worker
failure, diagnostic-read failure and cleanup failure remain separate. A diagnostic
failure never skips `kill()` or changes an unavailable result into a pass.
Sanitized diagnostics are embedded in `visual-report.json` and the smoke-test
receipt; a hard interruption may leave only the last `running` stage, or no worker
record at all.

The upload remains exactly `input.json` plus `worker.mjs`; diagnostics require no
template rebuild. The 120-second sandbox expiry, 60-second worker timeout and
zero-create-retry policy are unchanged. The completed live-attempt record and its
retry guard must be preserved. A future diagnostic attempt needs its own explicit
authorization and single-attempt record; do not clear the old guard or rerun the
old approved launcher.

## Prepared synthetic integration smoke test

`scripts/live-visual-smoke.mjs` exercises the real campaign engine, opt-in flag,
rendered preview selection, adapter, evidence retention and cleanup. Its three
fresh fictional pages intentionally produce pass / overflow failure / blocked
image failure. AI responses are synthetic in both modes; no AI provider is called.
It reads no existing campaign or Drive workspace, and never approves or publishes.

```sh
node scripts/live-visual-smoke.mjs --prepare
```

This local-only mode uses Chrome and writes the exact proposed `input.json` and
`worker.mjs`, PNG evidence and a receipt beneath a fresh `.local/e2b-preflight-*`
directory. `liveVerified` remains false. This is a rehearsal, not remote proof.

After separately authorizing the template build, selected synthetic upload and
one live sandbox, run these commands from an already authorized Terminal session
that exports the existing key; never place its literal value in the command:

```sh
node scripts/build-visual-template.mjs --print
node scripts/build-visual-template.mjs --allow-paid-template-build
E2B_VISUAL_TEMPLATE=campaign-control-visual-v1 node scripts/live-visual-smoke.mjs --allow-live-e2b
```

Stop after an unconfirmed build or create; do not automatically retry. The build
prints its template/build IDs on success. The live runner fails closed without
both inherited key and template, makes one create attempt, and stores a receipt
beneath `.local/e2b-live-smoke-*`. A successful smoke test expects advisory **Fail**
because two problems are intentional; success requires all three expected results,
real PNGs, and confirmed sandbox cleanup. Only then is `liveVerified` true.

As checked on 2026-11-06, E2B's published Hobby limits allow 20 concurrent sandboxes,
one creation per second, one-hour sessions, and 20 concurrent builds. The recipe
requests one 2-vCPU / 2-GiB template and the test requests one 120-second sandbox.
At published compute rates, a full 120 seconds is about **$0.00444** before any
separate template-build charge. The build has its own provider limit of one hour;
the sandbox timeout is not a build timeout or a hard monetary cap. The public
sources consulted do not establish a separate build price. Actual credit balance,
account usage and spending limit must be checked in the authorized account before
paid execution; Hobby does not mean this attempt is necessarily free. No plan,
payment, budget, template-sharing or credential-storage changes are part of this
test. Sources: [pricing](https://e2b.dev/pricing),
[billing limits](https://docs.e2b.dev/billing),
[build limits](https://docs.e2b.dev/faq/build-limits).

References: [E2B template setup](https://docs.e2b.dev/template/quickstart),
[network controls](https://docs.e2b.dev/network/internet-access),
[Playwright library](https://playwright.dev/docs/library).
