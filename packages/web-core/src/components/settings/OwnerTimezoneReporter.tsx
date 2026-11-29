import { useEffect, useRef, useState } from 'react'
import { useBaseDaemons } from '../../context/BaseDaemonContext'
import { useTransport } from '../../context/TransportContext'
import { OWNER_TIMEZONE_REPORT_COMMAND, browserTimeZone } from './scheduledJobsModel'

/**
 * Tells every online daemon this browser's IANA time zone when the dashboard
 * opens (and again after a reconnect, a tab refocus with a changed zone, or
 * travel), so "follow my device" scheduled jobs (design 2026-11-29 §2) run at
 * local times. Renders nothing; failures are silent (the daemon keeps its
 * last known zone). Shared by the cloud and standalone dashboards.
 */
export function OwnerTimezoneReporter() {
    const baseDaemons = useBaseDaemons()
    const transport = useTransport()
    const sendRef = useRef(transport.sendCommand)
    sendRef.current = transport.sendCommand
    const reported = useRef(new Map<string, string>())
    const [zoneTick, setZoneTick] = useState(0)

    const onlineIds = (baseDaemons?.ides ?? [])
        .filter((d: any) => d?.type === 'adhdev-daemon' && typeof d?.id === 'string' && (d.status ?? 'online') !== 'offline')
        .map((d: any) => d.id as string)
        .sort()
        .join('|')

    useEffect(() => {
        const onVisible = () => { if (document.visibilityState === 'visible') setZoneTick((n) => n + 1) }
        document.addEventListener('visibilitychange', onVisible)
        return () => document.removeEventListener('visibilitychange', onVisible)
    }, [])

    useEffect(() => {
        const tz = browserTimeZone()
        if (!tz) return
        const online = new Set(onlineIds ? onlineIds.split('|') : [])
        // A daemon that went away is re-reported when it comes back.
        for (const id of [...reported.current.keys()]) if (!online.has(id)) reported.current.delete(id)
        for (const id of online) {
            if (reported.current.get(id) === tz) continue
            reported.current.set(id, tz)
            Promise.resolve()
                .then(() => sendRef.current(id, OWNER_TIMEZONE_REPORT_COMMAND, { timeZone: tz }))
                .catch(() => { if (reported.current.get(id) === tz) reported.current.delete(id) })
        }
    }, [onlineIds, zoneTick])

    return null
}
