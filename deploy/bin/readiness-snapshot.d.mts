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
