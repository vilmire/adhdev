/**
 * Delete only one worktree's own submodule checkouts — never the shared repository config.
 *
 * git refuses to remove a worktree whose submodules are populated; `git submodule deinit` would get past
 * that but deletes the `[submodule ...]` sections from the SHARED `.git/config`, breaking every sibling
 * worktree. Callers delete the checkouts with this instead and then force-remove the worktree.
 *
 * `lsFilesStage` is `git ls-files --stage -z` output from the worktree. A submodule path that is absolute,
 * climbs out (`..`), is or passes through a symlink, or is not a real directory inside the worktree is
 * skipped — never followed — so nothing outside the worktree can be deleted.
 */
import * as nodePath from 'node:path';
import * as nodeFs from 'node:fs/promises';

export async function removeWorktreeSubmoduleCheckouts(workspace: string, lsFilesStage: string): Promise<void> {
    const realRoot = await nodeFs.realpath(workspace);
    for (const entry of lsFilesStage.split('\0')) {
        const m = /^160000 [0-9a-f]+ \d\t(.+)$/.exec(entry);
        if (!m) continue;
        const rel = nodePath.normalize(m[1]!);
        if (nodePath.isAbsolute(rel) || rel.split(nodePath.sep).includes('..')) continue;
        let cur = realRoot;
        let safe = true;
        for (const part of rel.split(nodePath.sep).filter(Boolean)) {
            cur = nodePath.join(cur, part);
            try {
                const st = await nodeFs.lstat(cur);
                if (st.isSymbolicLink() || !st.isDirectory()) { safe = false; break; }
            } catch { safe = false; break; }
        }
        if (!safe) continue;
        let realSub: string;
        try { realSub = await nodeFs.realpath(cur); } catch { continue; }
        if (realSub !== cur || !realSub.startsWith(realRoot + nodePath.sep)) continue;
        await nodeFs.rm(realSub, { recursive: true, force: true });
    }
}
