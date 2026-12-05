/**
 * Git-heavy test suites — files that spawn real `git` subprocesses to build
 * temp repos (commits, submodules, worktrees). On win32 each git spawn costs
 * ~3-4s, so these files dominate full-suite wall-clock (minutes) while the
 * remaining ~415 files finish fast.
 *
 * Consumed by vitest.fast.config.mts (excludes them) and
 * vitest.git.config.mts (runs only them). The default `vitest run`
 * (vitest.config.mts) still runs EVERYTHING — CI coverage is unchanged.
 *
 * When adding a test that spawns real git, add its path here. A missed entry
 * only makes `test:fast` slower — it never loses coverage.
 * Classification probe: does the file import child_process (directly or via
 * fixtures) and pass 'git' to it?
 *
 * ★A STALE entry, unlike a missed one, DOES lose coverage — silently. vitest
 * exits 1 when EVERY include misses, but a PARTIAL miss is green with no
 * warning, so `test:git` just runs fewer files than the list claims. That
 * happened: 'test/scripts/check-submodule-sync.test.ts' was moved out of this
 * package by oss d7b6751e (2026-08-04) to packages/daemon-cloud/test/, and
 * `test:git` ran 28/29 for 17 days without a signal. The entry is removed here
 * rather than repointed because the file now lives in a different package with
 * its own suite (`test:daemon-cloud`), outside this config's roots.
 *
 * Guard against a repeat: every path below must exist. If you remove or move a
 * suite, update this list in the same commit — a stale entry is invisible at
 * runtime.
 */
export const GIT_HEAVY_SUITES: string[] = [
  'test/approval-policy/standing-publish-l1.test.ts',
  'test/transfer/remote-project-scope.test.ts',
  'test/mesh/host-handoff/two-daemon-handoff.test.ts',
  'test/mesh/light-workspace.test.ts',
  'test/mesh/mesh-orphan-worktree-reaper.test.ts',
  'test/mesh/worktree-stale-discard.test.ts',
  'test/mesh/light-task-result.test.ts',
  'test/mesh/light-land.test.ts',
  'test/mesh/stage-pipeline-store.test.ts',
  'test/mesh/stage-ports-default.test.ts',
  'test/commands/worktree-cleanup-parentless-fallback.test.ts',
  'test/commands/mesh-clone-node-registration.test.ts',
  'test/commands/mesh-clone-host-platform-tags.test.ts',
  'test/commands/mesh-clone-registration-rollback.test.ts',
  'test/commands/mesh-coordinator.test.ts',
  'test/commands/mesh-crud-clone-sync-submodule-generic.test.ts',
  'test/commands/mesh-crud-oss-clone-sync-guard.test.ts',
  'test/commands/mesh-fast-forward-node.test.ts',
  'test/commands/mesh-fast-forward-node-submodule.test.ts',
  'test/commands/mesh-fast-forward-node-ledger-push.test.ts',
  'test/mesh/publish-destination-policy.test.ts',
  'test/commands/mesh-refine-batch.test.ts',
  'test/commands/mesh-refine-batch-convergence.test.ts',
  'test/commands/mesh-refine-no-op-guard.test.ts',
  'test/commands/mesh-refine-validation.test.ts',
  'test/commands/mesh-refine-validation-merge-evidence.test.ts',
  'test/commands/mesh-refine-validation-submodule-convergence.test.ts',
  'test/commands/mesh-refine-validation-plan.test.ts',
  'test/commands/refine-public-oss-publish-guard.test.ts',
  'test/commands/refine-public-oss-publish-guard-approval.test.ts',
  'test/commands/refine-public-oss-publish-guard-review.test.ts',
  'test/commands/mesh-refine-branch-dirty-gate.test.ts',
  'test/commands/mesh-session-cleanup.test.ts',
  'test/commands/mesh-status.test.ts',
  'test/commands/mesh-status-node-state.test.ts',
  'test/commands/mesh-node-state-restart-handshake.test.ts',
  'test/commands/mesh-worktree-bootstrap.test.ts',
  'test/commands/refine-base-cas-fetch-undeterminable.test.ts',
  'test/commands/refine-diverged-gitlink-converge.test.ts',
  'test/commands/refine-diverged-gitlink-converge-twin.test.ts',
  'test/commands/refine-diverged-gitlink-converge-gates.test.ts',
  // Both spawn real git to build the two-sibling regenerated-bundle scenario (root
  // level and submodule-internal level respectively). The root-level one was missed
  // when it was added with oss 3c8ba90a — a missed entry only costs `test:fast`
  // wall-clock, never coverage, so it is simply added here.
  'test/commands/refine-generated-vendor-bundle-rebase.test.ts',
  'test/commands/refine-submodule-rebase-generated-bundle.test.ts',
  'test/commands/refine-gitlink-ff-undeterminable.test.ts',
  'test/commands/refine-gitlink-trivial-ff.test.ts',
  'test/commands/refine-dry-run-publication-contract.test.ts',
  'test/commands/refine-patch-equivalence-classification.test.ts',
  'test/commands/refine-reachability-fetch-undeterminable.test.ts',
  'test/commands/refine-trivial-ff-gitlink-rebase.test.ts',
  'test/commands/router-direct-mesh-truth.test.ts',
  'test/commands/worktree-cleanup-ghost-convergence.test.ts',
  'test/commands/worktree-cleanup-legacy-path-hint.test.ts',
  'test/commands/worktree-cleanup-patch-equivalence.test.ts',
  'test/commands/worktree-cleanup-submodule-shared-config.test.ts',
  'test/git/git-checkpoint-integration.test.ts',
  'test/git/git-diff.test.ts',
  'test/git/git-executor.test.ts',
  'test/git/git-local-exclude.test.ts',
  'test/git/git-locale.test.ts',
  'test/git/git-status.test.ts',
  // ★REFINE-ACCEPT-BASE-PREFLIGHT: builds real bare-origin + clone topologies to
  // exercise dirty / stash / ahead / diverged base states. The check reads LIVE git
  // state (including a real fetch), so it cannot be covered with a mocked status.
  'test/mesh/mesh-refine-accept-preflight.test.ts',
  'test/mesh/mesh-onboarding-plan.test.ts',
  // Mission git refs (design 2026-11-01-mission-git-refs): real bare-origin + clone topologies (merge, cherry-pick,
  // squash, rebase, shallow clone) judged by ancestry / git cherry / merge-tree residual patch.
  // Production enqueueReviewChild attests the source scope of the stage parent (real git root).
  'test/mesh/stage-ports-attest-scope.test.ts',
  'test/mesh/mission-ref-containment.test.ts',
  'test/mesh/mission-ref-containment-async.test.ts',
  'test/mesh/mission-git-eval.test.ts',
  'test/mesh/preview-freshness.test.ts',
  // BASE-REF-CONFIG-FALLBACK: real repo + worktree cut before .adhdev/refine.json landed on main.
  'test/mesh/refine-config-base-ref-fallback.test.ts',
  'test/mesh/submodule-default-branch.test.ts',
  'test/mesh/worktree-bootstrap-stale-running.test.ts',
  'test/mesh/workspace-git-watcher.test.ts',
  // Grok repo-root trust: real repo + linked worktree to resolve the git
  // common-dir parent that grok keys trust by.
  'test/providers/grok-workspace-trust.test.ts',
  'test/providers/trust-provenance-ledger.test.ts',
  // Driver result artifacts: real repos to prove the generated files never dirty the checkout.
  'test/drivers/driver-artifacts.test.ts',
  'test/commands/driver-artifacts-e2e.test.ts',
  // Browser driver package through DriverService: the screenshot artifact path runs git.
  'test/drivers/browser-driver-package.test.ts',
  // 2026-11-30 ci test diet: real-git suites that were missing from this list (each builds
  // bare-origin/clone/worktree or submodule fixtures per case via real git subprocesses),
  // found by ranking per-file durations of real full runs. A missed entry only cost :fast
  // wall-clock; coverage is unchanged (the default config still runs everything).
  'test/commands/refine-rc28-batch-contract.test.ts',
  'test/commands/refine-rc28-batch-contract-mixed.test.ts',
  'test/commands/refine-rc28-batch-contract-divergent.test.ts',
  'test/commands/refine-rc28-publication.test.ts',
  'test/commands/refine-rc28-publication-push.test.ts',
  'test/commands/mesh-refine-submodule-preflight.test.ts',
  'test/commands/refine-cleanup-session-mode-default.test.ts',
  'test/git/public-push-repo-approval.test.ts',
  'test/git/public-push-round6.test.ts',
  'test/mesh/stage-diff-production-port.test.ts',
  'test/mesh/stage-review-recovery.test.ts',
  'test/mesh/managed-review-slot-admission.test.ts',
  'test/mesh/mesh-round2-boundaries.test.ts',
  'test/mesh/mesh-task-revision.test.ts',
  'test/mesh/light-source-continuation.test.ts',
  'test/mesh/mesh-active-ownership.test.ts',
  'test/transfer/branch-handoff.test.ts',
];
