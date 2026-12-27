# Feedback and development

## Contribution policy

A single maintainer develops and reviews changes with AI assistance.
Report bugs and request features through GitHub Issues. Describe what
happened, what you expected and why it matters. External pull requests
and patches are not accepted. The maintainer decides what to implement
and release. Authorized automation may open internal pull requests.
Report vulnerabilities privately under the repository's security policy.
Reports do not guarantee implementation, individual support, or a timeline.
This policy does not restrict rights granted by the applicable license.

Please write issues in English. Internal code, comments and commit messages
also use English. Keep the Korean and Japanese READMEs aligned with `README.md`.

## Report an issue

Use the [issue forms](https://github.com/PiesP/yt-live-chat-overlay/issues/new/choose) and include:

- Distribution: userscript, Chromium extension, or Firefox extension
- Release version, browser, OS, and userscript manager when applicable
- Stream type: live, premiere, or replay
- Exact reproduction steps and expected versus actual behavior
- Relevant module-prefixed console output with private data removed

Do not report vulnerability details publicly. Follow the
[security policy](./.github/SECURITY.md).

## Development setup

The following instructions cover local builds and internal maintenance.

Workflow jobs prepare the official remediated OS CA store before their first
JavaScript Action and select it through workflow-scoped Node TLS settings. The
[pinned shared helper contract](https://github.com/PiesP/browser-core/blob/381b4ca733494cf069212cd0d16458389a83c623/automation/README.md#consumer-contract)
covers Ubuntu 24.04 and the pinned Alpine scanner image; unsupported systems fail
closed. Runner downloads before job steps and tools with separate TLS stores
remain separate boundaries. Keep the helper first and preserve these settings
when editing workflows.

Install the [global Vite+ CLI](https://viteplus.dev/guide/) and use the exact
runtime in `.node-version` and the pnpm backend in `packageManager`.

```bash
git clone --recurse-submodules https://github.com/PiesP/yt-live-chat-overlay.git
cd yt-live-chat-overlay
git submodule sync --recursive
git submodule update --init --recursive
vp env current
vp install --frozen-lockfile -- --no-runtime
```

Vite+ selects Node.js from `.node-version` and pnpm from `packageManager`.
`runtimeOnFail: ignore` and `pmOnFail: ignore` keep pnpm from selecting a second
runtime or manager. `vp exec node --version` and `vp exec pnpm --version` show
the versions used by project commands. The frozen install still runs the
dependency-free `preinstall` guard and pnpm's release-age, trust, peer and
build-script policies.

`packages/core` is a pinned Git submodule. Restore the recorded revision with
`git submodule update --init --recursive`; do not pull inside the detached
submodule. Shared changes belong in `PiesP/browser-core` and must be integrated
here as a reviewed gitlink update.

## Command catalog

[Package scripts](package.json) and the [Vite+ task graph](vite.config.ts)
own command arguments, order and outputs. The [toolchain inputs](pnpm-workspace.yaml)
own exact tools and resolution policy.

| Need | Entry point |
| --- | --- |
| Check a change locally | `vp run quality` |
| Verify all distribution builds | `vp run verify` |
| Include core, coverage and prepared browser runs | `vp run verify:full` |
| Verify the required browser or extension fixture | `vp run test:e2e` |

After `verify:full`, the final userscript build is the development build used
by E2E. Use the [release verification procedure](docs/release-verification.md)
for public assets.

The [userscript build](tooling/vite/configs/userscript.ts) writes one unminified
IIFE with an explicit grant list, the full license banner and a Main renderer
fallback. Production emits the same header as a standalone `.meta.js` file.
Development keeps the versioned download URL and omits the metadata file.
Use inline asset imports for this target. The build rejects a second output
before writing metadata. The [build tests](test/unit/config/userscript-release.test.ts)
inspect both artifacts and the standalone asset boundary.

### Workflow and subprocess entrypoints

Inspect [CI](.github/workflows/ci.yaml), [Security](.github/workflows/security.yaml)
and [Release](.github/workflows/release.yaml) for job selection and execution.
Use the [OSV coverage map](docs/osv-workflow.md) when working on scanner checks.

CI uploads Playwright traces for failed attempts when one was captured. Use the
failed attempt's trace. The native Firefox BiDi extension client retains its
own screenshots and logs outside Playwright's instrumentation.

The Firefox extension fixture starts Playwright's pinned Firefox binary and
uses the product's native BiDi transport. The fixture owns its headless process,
temporary profile, mocked requests and page diagnostics. Changes to the shared
transport also require the focused Windows Firefox helper tests. Run the
Firefox extension project to verify temporary add-on installation, fixture
routing, evaluation deadlines and process cleanup on the pinned browser.

The browser cache was retired after [issue #232](https://github.com/PiesP/yt-live-chat-overlay/issues/232)
found no clear benefit on the tested runners. Compare misses, hits and
uncached runs if provisioning or the browser set changes.

### External Windows bundle and retained languages

`validation/windows/profile.json` lists artifact-only assets, the installation entry, every transitive helper, and declared `vp run` build commands. The external controller supplies portable Windows Node from the exact `.node-version` pin, `playwright-core`, a headed stable browser, and calls `run({ browser, root, output })`. It admits `.mjs` and erasable `.ts` entries, copies declared source bytes without compiling them, verifies source and bundle hashes, and imports the entry with Node's native TypeScript stripping. Use explicit relative `.ts` imports for converted helpers, include each runtime helper in the profile assets, and type-check the Windows source through `validation/windows/tsconfig.json`. The Node boundary suite runs `node --check` over both module formats; existing Windows helper unit tests cover behavior. These local checks do not prove desktop or live-site behavior; the prepared-VM campaign remains the runtime gate.

The userscript-manager preparer is a separately bounded **host** command that requires the runtime selected by [`.node-version`](.node-version) and enforced by `assertQualifiedRuntime` in [the preparer](validation/windows/prepare-userscript-manager.ts). Its experimental `node:zlib` ZIP reader is covered by the existing adversarial archive, direct-transport and staged-cleanup fixtures. Node 22/24 remain supported for other project routes, but preparation rejects them before network or filesystem mutation. [The Windows validation guide](validation/windows/README.md) records the local tests, historical extraction evidence and separate source-bound Windows installation gate.

CI and security use the pinned [change classification Action](https://github.com/PiesP/browser-core/tree/4bd33a16f92e6913b948f8130c67222b8217263d/automation/actions/classify-changes)
after Node setup. The Action loads the base revision's classifier on pull
requests and merge groups. The local `scripts/ci/classify-workflow-changes.ts`
owns path and diff policy. Each job grants only read access to contents and
enables every scope if checkout, setup or classification fails. When changing
the Action pin, refresh the test-only snapshots under
`test/fixtures/classifier-provider` from that revision and review their
SHA-256 values. Run the classification and workflow-scope unit suites.
The automation pin is independent of the runtime gitlink.

Shell handles bootstrap, checkout and launch steps. The required OSV check and
the security decision call the repository-owned `workflow-decision` Action at
the same reviewed commit. After the trust primer, the runner's Node 24 loads
erasable TypeScript directly. The two decision jobs have empty token permissions
and pass only event, result and classification values. A separate shell-only
job writes the seven-row security summary before enforcing the security decision
result. See [OSV workflow ownership and validation](docs/osv-workflow.md) for
pin maintenance and rollback.
`scripts/release/verify-publication.ts` owns the locked release Latest and
existing-asset guard. The workflow invokes it before the publish action.

Git hooks remain Bash because Git invokes them before pinned Node setup. Browser, Git and vendor binaries are tools rather than handwritten project languages.

Use the narrowest relevant check while working, `pnpm verify` before an internal pull
request and `pnpm verify:full` for publication-level or browser behavior
changes. A fixture run does not establish live YouTube, Windows, hosted-CI or
public-release evidence.

Report each validation stage as executed/passed, executed/failed, intentionally
skipped, blocked/unavailable, or not required, with its command and tested source
revision. Local quality always includes `test:ci`. CI quality owns focused
checks when selected; the unit job runs `test:ci` only when unit is selected
without quality. Full coverage runs independently in the unit job. Bind retained
results to the source/core revisions and tool version, and distinguish fresh
checks from reuse or previously reported evidence that has not been rechecked.

## Project constraints

Use the [portfolio composition policy](https://github.com/PiesP/.github/blob/master/MAINTENANCE_POLICY.md#composition-and-behavioral-contracts)
and the typed [chat](src/chat/source-contracts.ts) and
[renderer](src/renderer/renderer-contracts.ts) boundaries. Keep private chat
and account data out of diagnostic output.

## Code style

[Vite+ configuration](vite.config.ts) defines lint and format scope. Use the
separate validation entrypoints for shell, YAML, Python and browser fixtures.

The [workspace catalog](pnpm-workspace.yaml) pins the Vite+ CLI and its managed
Vite package separately. The loaded Vite runtime reports the bundled Vite
version. On updates, check that the CLI resolves its declared managed package
and check each caller’s declared peer range against the bundled Vite version.
Keep strict peer validation enabled for both fresh resolution and frozen
installation.

Update the managed toolchain as one unit. Select an exact stable Vite+ release
that has cleared the 24-hour window, then run from the repository root:
Replace `VERSION` in both commands with that selected exact release.

```sh
vp exec pnpm dlx --package=vite-plus@VERSION vp help migrate
vp exec pnpm dlx --package=vite-plus@VERSION vp migrate --no-interactive --no-agent --no-editor --no-hooks
```

The repository overrides also apply to the pinned migrator. If they still
force the previous toolchain into its graph, first align the reviewed CLI,
managed alias and direct Vitest companions while retaining the existing
supply-chain controls. Check a fresh resolution and
its publication ages and integrities before the migrator installs dependencies.

Review the managed Vite alias, bundled Vitest/coverage catalogs, lockfile and
original peer ranges together. Preserve Vite+ runtime selection and Git hook
ownership. Finish with fresh resolution under the original controls, clean
frozen installation, and the maintained quality, build and test gates.
Dependabot keeps Vite+ updates visible for manual alignment review and
excludes only normal version updates of its bundled components. Security alerts
and security updates retain their existing handling. A package-only Vite+ bump
is not an aligned migration and is ineligible for normal automatic merge.
Retain any migrator-generated relaxed policy and installed graph as a separate
attempt; restore the reviewed controls and resolve a new lockfile before the
accepted frozen install. Do not use an age exemption or broad peer allowance.
See [project updates](https://viteplus.dev/guide/upgrade-project); global
`vp upgrade` alone does not update the project.

Preserve side-effect import order and direct-Node import specifiers. Keep
related modules together and use existing product aliases across domains.
Avoid runtime barrels added solely to shorten import paths.

Promise-presence checks are not enforcement gates: they can misclassify
serialization, storage and replay code, and `void` alone does not define
rejection handling. Detached
tasks must instead have a reviewed rejection/cancellation policy. Rule trials
and decisions belong in the change's validation evidence.

## Chat request ownership

The [request lifetime contract](docs/chat-request-lifetime.md) identifies session,
deadline, retry, replay serialization and watchdog owners, with their maintained
regression and distribution verification paths.

## Browser validation

See the [hosted overlay comparison](validation/performance/README.md) for
advisory same-runner mixed chat, Worker admission and frame measurements.
It uses synthetic input and does not require a YouTube session.

For user-visible changes, verify the affected distribution on a real YouTube
flow and check:

1. Live or replay chat acquisition and overlay startup
2. Settings interaction and persistence
3. Pause, resume, tab visibility, and YouTube navigation cleanup
4. Console health and extension content-script injection
5. Main-thread fallback when worker rendering is unavailable

Explain any browser or extension lane that could not be run.

### Settings numeric domains

Root text opacity uses 0.5–1 (50–100%, step 5 in the form); outline opacity uses
0–1 (0–100%, step 10). Numeric normalization must retain the root/outline
context, including disabled outline values, stored load, preview, import and
save. Slider and number attributes use the same declared domain. Reset retains
the existing defaults. Reusing the outline resolver and field modifier fixes
the leaf-name collision without a new schema, duplicated limits or a settings
framework. Both renderers consume the normalized settings through their existing
configuration owners.

### Settings read recovery

Storage adapters return `null` only when the settings key is verified absent;
GM, direct Chrome, localStorage and extension-relay read failures reject. A
missing key starts with defaults and permits a normal first edit. An unreadable
key starts a usable session with an unsaved notice. The app does not write a
default-derived settings record while the baseline remains unreadable. A manual
retry without edits reads again and installs the recovered preferences. With
edits, retry reads the record, applies only the explicitly changed fields and
then saves. A failed read or write keeps those edits unsaved for another manual
retry. A malformed stored record also remains unavailable rather than being
treated as an absent key; valid legacy records continue through migration and
normalization on read. A recovery read that finishes during a live dialog
preview leaves the older edit unsaved until the form closes. Close applies the
final form value before saving, including a pending preview revert. A remote
conflict cannot be resolved while a preview is still open; after close, the
explicit conflict choice uses the accepted form value.

Input awaiting the 100 ms preview is already a form draft. Recovery can finish
saving an earlier accepted edit while only fields changed in that draft are
rebased onto the recovered form; the new draft is not saved until close. A
remote notification during this interval retains the explicit conflict choice.
Native close and owner teardown consume a queued draft once, including when a
recovery read settles before the native close event.

The dialog records the settings it displayed at open and sends only changed
fields on preview and close, including nested author/color/outline fields. Reset
and import remain explicit whole-settings choices. An in-document replacement
owner receives pending edits through the settings handoff; a browser restart
without a successful write cannot recover memory-only edits. Remote storage
notifications during a pending edit retain the existing conflict notice and
require the user's explicit "Save my values" choice. The single settings record
still has no atomic cross-document compare-and-swap; a successful read followed
by a concurrent external write can race. A blanket retry of the default-filled
form or a read exception alone would lose unrelated preferences, so neither is
used as the recovery contract.

`pnpm test:e2e` covers the Firefox userscript and installed extension on
deterministic fixtures. Before a release, also complete the
[Firefox extension checklist](./extension/README.md#browser-validation) on a real
YouTube page in a currently supported Firefox release.

## Dependency updates

The shipped modules in `bidi-js@1.1.0` do not import the declared
`require-from-string` loader. The scoped workspace override omits it.
Recheck both published entry points and the renderer tests on upgrade.
Remove the override if the dependency is dropped or becomes necessary.

The repository intentionally follows current stable tools after a 24-hour
cooling window. Keep pnpm trust, build-script, and transitive-source controls
enabled. `package.json`, `pnpm-workspace.yaml`, the lockfile, and pinned workflow
references are authoritative.

Vite+ keeps ordinary unused-binding/import checks and static/type cycle lint.
Whole-project unused-file, export and dependency reachability are no longer
mandatory checks; local lint, type checking and builds do not prove that those
graph issues are absent. Review touched entry points and dependency ownership
when changing them. A separately requested versioned audit can be run without
adding a recurring second toolchain.

The GitHub Actions updater watches root workflows, with separate CodeQL and
general Actions groups. Runtime and release setup use the shared provider
directly; the retired local setup Action has no updater entry. The nested
`setup-vp` revision is reviewed in the
independently pinned shared provider. For each Action SHA update, verify the
full commit against the official upstream release and wait at least 24 hours
from that release. Review changed executable behavior and update any affected
independent allowed-SHA assertions and workflow tests in the same PR.
`test/unit/config/toolchain-action.test.ts` owns setup-provider and scanner
sources; do not add unrelated expectations for other actions. Never derive the
trusted expected SHA
from the workflow or action under test. Preserve current `.node-version`
selection, the verified numeric override for older tagged source without that
file, the frozen Vite+ install, and the no-publish boundary. Review a major
Action upgrade's compatibility explicitly. Run focused toolchain and
Dependabot policy tests, `vp run verify`,
and exact-head CI before merging. Resolve a stale fixture for its specific
update without closing all independent Actions updates. Automation-only pin
maintenance does not change the `packages/core` runtime gitlink.

The repository-owned Semgrep SARIF Action is excluded from Dependabot's
GitHub Actions updates. Its untagged full-SHA reference would otherwise advance
on unrelated repository commits even when the Action's executable files are
unchanged. Both calls in `security.yaml` retain the independently reviewed
full SHA recorded in `semgrep-workflow-composition.test.ts`. When changing this
Action, review its metadata, entrypoint, relative imports, Node runtime,
ancestor package module settings, and execution provenance. Commit the reviewed
Action source on a work branch and publish that commit so it is reachable.
In the same protected PR, update both workflow references to that source commit
and update the independent expected SHA and reviewed blob identities together;
do not merge a source-only change that contradicts the closure checks. Run the
Semgrep Action and workflow composition tests, quality, consistency, and
applicable hosted scanner checks at the final head. If an update fails, restore
the previous reviewed SHA in both references and the independent expectation.

## Internal pull requests

Keep changes focused and describe what changed, why it changed, and how it was
validated. Update README or CHANGELOG content when user-visible behavior or
release notes change.

Maintainer-controlled changes remain subject to the
[project license](./LICENSE).
