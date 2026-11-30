/**
 * @adhdev/mesh-shared — pure, dependency-free mesh/git status normalizers shared
 * by daemon-core (standalone / local IPC) and web-core (cloud / P2P transit).
 *
 * This package exists to kill a recurring bug class: the cloud and standalone
 * transports each used to carry their own hand-synced copy of these normalizers,
 * and they drifted (cloud would strip/reshape fields, the web filter would drop
 * entries the standalone path kept). Both cores now import this single source of
 * truth. It MUST stay a pure leaf — types + pure functions on plain JS objects,
 * no Node/DOM APIs, no git exec, no transport, and an empty dependency set.
 */

export * from './json'
export * from './types'
export * from './git-normalize'
export * from './session-normalize'
export * from './node-normalize'
export * from './node-facts'
export * from './quota-freshness'
export * from './workspace-normalize'
export * from './daemon-normalize'
export * from './git-summarize'
export * from './git-diff'
export * from './brain-routing'
export * from './slot-proposal'
export * from './interpolation'
export * from './mesh-tool-names'
export * from './mesh-status-probe'
export * from './rpc-chunking'
export * from './semver-compare'
export * from './ws-protocol'
export * from './interactive-prompt-constants'
export * from './session-status'
export * from './mesh-vocabulary'
export * from './outbound-message'
export * from './worker-protocol'
export * from './assistant-protocol'
export * from './assistant-tool-schemas'
export * from './assistant-remote-tiers'
export * from './json-fit'
export * from './schedules'
export * from './protocol'
export * from './turn-evidence'
export * from './session-launch'
export * from './turn-ipc'
export * from './path-ownership'
export * from './mission-brief'
export * from './mission-items'
export * from './approval-policy'
export * from './mission-git-state'
export * from './release'
export * from './decision-push-relay'
export * from './keyed-doc-delta'
export * from './provider-approval'
export * from './provider-question'
export * from './launch-defaults'

export * from './role-launch';
export * from './task-source-phase';
export * from './light-task';
export * from './relay-reprobe'
export * from './task-stages'
