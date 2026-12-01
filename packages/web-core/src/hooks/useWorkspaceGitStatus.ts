import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { GitDiffSummary, GitFileDiff, GitRepoStatus, GitWorkspaceUpdate, SubscribeRequest } from '@adhdev/daemon-core'
import { useTransport } from '../context/TransportContext'
import { subscriptionManager } from '../managers/SubscriptionManager'

export interface UseWorkspaceGitStatusOptions {
    daemonId?: string | null
    workspace?: string | null
    enabled?: boolean
    includeDiffSummary?: boolean
    /**
     * Review mode: summarize `<baseRef>...HEAD` (what this branch adds over the
     * base) instead of the working tree. The live workspace.git subscription
     * has no base parameter, so base mode fetches on open and on refresh only.
     */
    baseRef?: string | null
    intervalMs?: number
}

export interface UseWorkspaceGitStatusResult {
    status: GitRepoStatus | null
    diffSummary: GitDiffSummary | null
    loading: boolean
    error: string | null
    refresh: () => Promise<void>
}

export const DEFAULT_WORKSPACE_GIT_REFRESH_MS = 5_000

/**
 * Subscription key for a workspace's git feed.
 *
 * The daemonId is part of the key because the client multiplexes subscriptions
 * by `topic:key` alone: two daemons watching the same workspace path (a shared
 * repo path across machines is ordinary in a mesh) would otherwise collide on
 * one entry, and whichever subscribed last would silently retarget the other's
 * feed. The daemon treats the key as opaque, so widening it costs nothing there.
 */
export function getWorkspaceGitSubscriptionKey(workspace: string, daemonId?: string | null): string {
    return daemonId ? `git:${daemonId}:${workspace}` : `git:${workspace}`
}

export function buildWorkspaceGitSubscribeRequest({
    workspace,
    daemonId,
    includeDiffSummary = false,
    intervalMs = DEFAULT_WORKSPACE_GIT_REFRESH_MS,
}: {
    workspace: string
    daemonId?: string | null
    includeDiffSummary?: boolean
    intervalMs?: number
}): SubscribeRequest {
    return {
        type: 'subscribe',
        topic: 'workspace.git',
        key: getWorkspaceGitSubscriptionKey(workspace, daemonId),
        params: {
            workspace,
            includeDiffSummary,
            intervalMs,
        },
    }
}

function unwrapDaemonCommandResult(response: any): any {
    if (response && typeof response === 'object' && 'result' in response && response.result && typeof response.result === 'object') {
        return response.result
    }
    return response
}

function getErrorMessage(value: unknown, fallback: string): string {
    if (value instanceof Error) return value.message
    if (value && typeof value === 'object') {
        const record = value as Record<string, unknown>
        if (typeof record.error === 'string' && record.error.trim()) return record.error
        if (typeof record.message === 'string' && record.message.trim()) return record.message
    }
    return fallback
}

export function readGitStatusCommandResponse(response: any): { status: GitRepoStatus | null; error: string | null } {
    const body = unwrapDaemonCommandResult(response)
    if (body?.success === false) {
        return { status: null, error: getErrorMessage(body, 'Git status request failed') }
    }
    if (body?.status) return { status: body.status as GitRepoStatus, error: null }
    return { status: null, error: getErrorMessage(body, 'Git status response did not include status') }
}

export function readGitDiffSummaryCommandResponse(response: any): { diffSummary: GitDiffSummary | null; error: string | null } {
    const body = unwrapDaemonCommandResult(response)
    if (body?.success === false) {
        return { diffSummary: null, error: getErrorMessage(body, 'Git diff summary request failed') }
    }
    if (body?.diffSummary) return { diffSummary: body.diffSummary as GitDiffSummary, error: null }
    return { diffSummary: null, error: getErrorMessage(body, 'Git diff summary response did not include diffSummary') }
}

function isOptionalBoolean(value: unknown): boolean {
    return value === undefined || typeof value === 'boolean'
}

function isGitFileDiff(value: unknown): value is GitFileDiff {
    if (!value || typeof value !== 'object') return false
    const record = value as Record<string, unknown>
    return typeof record.path === 'string'
        && typeof record.diff === 'string'
        && isOptionalBoolean(record.binary)
        && isOptionalBoolean(record.truncated)
        && isOptionalBoolean(record.staged)
}

export function readGitDiffFileCommandResponse(response: any): { diff: GitFileDiff | null; error: string | null } {
    const body = unwrapDaemonCommandResult(response)
    if (body?.success === false) {
        return { diff: null, error: getErrorMessage(body, 'Git file diff request failed') }
    }
    if (isGitFileDiff(body?.diff)) return { diff: body.diff, error: null }
    return { diff: null, error: getErrorMessage(body, 'Git file diff response did not include a valid diff object') }
}

export function useWorkspaceGitStatus({
    daemonId,
    workspace,
    enabled = true,
    includeDiffSummary = false,
    baseRef,
    intervalMs = DEFAULT_WORKSPACE_GIT_REFRESH_MS,
}: UseWorkspaceGitStatusOptions): UseWorkspaceGitStatusResult {
    const { sendCommand, sendData } = useTransport()
    const workspacePath = typeof workspace === 'string' ? workspace.trim() : ''
    const active = Boolean(enabled && daemonId && workspacePath)
    const [status, setStatus] = useState<GitRepoStatus | null>(null)
    const [diffSummary, setDiffSummary] = useState<GitDiffSummary | null>(null)
    const [loading, setLoading] = useState(false)
    const [error, setError] = useState<string | null>(null)
    const requestSeqRef = useRef(0)

    const refresh = useCallback(async () => {
        if (!active || !daemonId || !workspacePath) return
        const requestSeq = requestSeqRef.current + 1
        requestSeqRef.current = requestSeq
        setLoading(true)
        setError(null)
        try {
            const statusResult = readGitStatusCommandResponse(
                await sendCommand(daemonId, 'git_status', { workspace: workspacePath }),
            )
            if (requestSeqRef.current !== requestSeq) return
            if (statusResult.error) {
                setStatus(null)
                setDiffSummary(null)
                setError(statusResult.error)
                return
            }
            setStatus(statusResult.status)

            if (!includeDiffSummary) {
                setDiffSummary(null)
                return
            }

            const diffResult = readGitDiffSummaryCommandResponse(
                await sendCommand(daemonId, 'git_diff_summary', baseRef ? { workspace: workspacePath, base: baseRef } : { workspace: workspacePath }),
            )
            if (requestSeqRef.current !== requestSeq) return
            if (diffResult.error) {
                setDiffSummary(null)
                setError(diffResult.error)
                return
            }
            setDiffSummary(diffResult.diffSummary)
        } catch (err) {
            if (requestSeqRef.current !== requestSeq) return
            setError(getErrorMessage(err, 'Git status request failed'))
        } finally {
            if (requestSeqRef.current === requestSeq) setLoading(false)
        }
    }, [active, baseRef, daemonId, includeDiffSummary, sendCommand, workspacePath])

    const request = useMemo(() => {
        if (!workspacePath) return null
        return buildWorkspaceGitSubscribeRequest({ workspace: workspacePath, daemonId, includeDiffSummary, intervalMs })
    }, [daemonId, includeDiffSummary, intervalMs, workspacePath])

    useEffect(() => {
        requestSeqRef.current += 1
        setStatus(null)
        setDiffSummary(null)
        setLoading(false)
        setError(null)
        if (!active || !daemonId || !workspacePath || !request) {
            return
        }

        const unsubscribe = sendData && !baseRef
            ? subscriptionManager.subscribe(
                { sendData },
                daemonId,
                request,
                (update: GitWorkspaceUpdate) => {
                    if (update.workspace !== workspacePath) return
                    setStatus(update.status)
                    setDiffSummary(update.diffSummary ?? null)
                    setError(update.status?.error || update.diffSummary?.error || null)
                    setLoading(false)
                },
                { retryIntervalMs: 1_000 },
            )
            : null

        void refresh()

        return () => {
            requestSeqRef.current += 1
            unsubscribe?.()
        }
    }, [active, baseRef, daemonId, refresh, request, sendData, workspacePath])

    return { status, diffSummary, loading, error, refresh }
}
