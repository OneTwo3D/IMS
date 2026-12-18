export const SNAPSHOT_KEYS: string[]
export type Deps = {
  readFile: (file: string) => string
  exists: (file: string) => boolean
  docker: (args: string[], opts?: { timeoutMs?: number }) => string
  sleep?: (ms: number) => void
  headerSlot: () => string | null
}
export function dockerChildEnv(env?: Record<string, string | undefined>): NodeJS.ProcessEnv
export function defaultDeps(frontUrl?: string): Deps
export function parseContainerEnv(json: string): Record<string, string>
export function readServedDeployment(opts?: { deployDir?: string }, deps?: Deps): { slot: 'blue' | 'green'; release: string; buildId: string; env: Record<string, string> }
export function buildSnapshot(served: { slot: string; release: string; buildId: string; env: Record<string, string> }, now?: Date): { version: 1; generatedAt: string; slot: string; release: string; buildId: string; env: Record<string, string> }
export function writeSnapshotFile(target: string, snapshot: object): void
export function interpreterProblem(execPath?: string, stat?: (p: string) => { uid: number; mode: number }, real?: (p: string) => string): string | null
export const PACK_RUN_ID_RE: RegExp
export const PACK_REPORT_FILE_NAMES: string[]
export const PACK_DEFAULT_REPORT_DIR: string
export const PACK_STATE_ROOT: string
export const PACK_MIRROR_STAMP_FILE: string
export function packSourceDir(envJson: string): string
export function accountGid(passwdText: string, account: string): number
export const PACK_LOCK_FILE: string
export const PACK_MIRROR_MAX_BYTES: number
export const PACK_MIRROR_MAX_ENTRIES: number
export const PACK_COPY_TIMEOUT_MS: number
export const PACK_COPY_ATTEMPTS: number
export const PACK_COPY_RETRY_DELAY_MS: number
export const STALE_STAGING_MIN_AGE_MS: number
export type MirrorDeps = {
  docker: (args: string[], opts?: { timeoutMs?: number }) => string
  chown?: (file: string, uid: number, gid: number) => void
  rename?: (from: string, to: string) => void
  remove?: (dir: string) => void
  sleep?: (ms: number) => void
  rootUid?: number
  ancestorUids?: number[]
  lstat?: (p: string) => { uid: number; mode: number; isDirectory: () => boolean; isSymbolicLink: () => boolean }
}
export function assertCopyWithinCaps(root: string, maxBytes?: number, maxEntries?: number): void
export function mirrorPackChain(
  opts: { name: string; slot: string; release: string; envJson: string; target: string; imsGid: number; outFile?: string },
  deps: MirrorDeps,
  now?: Date,
): { runs: number; source: string; warnings: string[] }
export function invalidateMirror(target: string, deps?: Pick<MirrorDeps, 'rootUid' | 'ancestorUids' | 'lstat'>): string | null
export function main(
  argv: string[],
  io?: {
    getuid?: () => number
    interpreterProblem?: () => string | null
    readServed?: () => { slot: 'blue' | 'green'; release: string; buildId: string; env: Record<string, string> }
    deps?: MirrorDeps
    readPasswd?: () => string
    log?: (line: string) => void
  },
): number
export function parseArgs(argv: string[]): { out: string; mirror: string | undefined; account: string } | null
export const PACK_TMP_NAME_RE: RegExp
