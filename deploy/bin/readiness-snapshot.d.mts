export const SNAPSHOT_KEYS: string[]
export type Deps = {
  readFile: (file: string) => string
  exists: (file: string) => boolean
  docker: (args: string[]) => string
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
export function mirrorPackChain(
  opts: { name: string; slot: string; release: string; envJson: string; target: string; imsGid: number; outFile?: string },
  deps: { docker: (args: string[]) => string; chown?: (file: string, uid: number, gid: number) => void; rootUid?: number; ancestorUids?: number[]; lstat?: (p: string) => { uid: number; mode: number; isDirectory: () => boolean; isSymbolicLink: () => boolean } },
  now?: Date,
): { runs: number; source: string }
export function parseArgs(argv: string[]): { out: string; mirror: string | undefined; account: string } | null
export const PACK_TMP_NAME_RE: RegExp
