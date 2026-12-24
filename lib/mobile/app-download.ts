/**
 * The downloadable builds of the Android scanner app. The operator copies APKs into getScannerAppDir(); the newest release version is
 * offered on Settings > Scanners and served by app/api/scanner-app (and its signed link) and by the scanner API (app/api/mobile/v1/app). No name or path ever comes from a client.
 */
import { constants } from 'node:fs'
import { access, lstat, readdir } from 'node:fs/promises'
import path from 'node:path'
import { getScannerAppDir } from '@/lib/upload-storage'

// Release builds only. No leading zeros, so two different names can never be the same version.
const RELEASE_APK = /^ims-scanner-(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})-release\.apk$/

export type ScannerAppDownload = {
  version: string
  filename: string
  path: string
  size: number
}

/**
 * The highest version by numeric comparison, or null when there is nothing to offer. Never throws: a missing folder is the normal
 * "nothing published" state, and any other read failure is logged and also answers null. Only regular files count (no symlinks).
 */
export async function findLatestScannerApp(): Promise<ScannerAppDownload | null> {
  const directory = getScannerAppDir()
  try {
    const entries = await readdir(directory, { withFileTypes: true })
    let latest: { filename: string; parts: number[] } | null = null
    for (const entry of entries) {
      if (!entry.isFile()) continue
      const match = RELEASE_APK.exec(entry.name)
      if (!match) continue
      const parts = match.slice(1).map(Number)
      if (!latest || compareVersions(parts, latest.parts) > 0) latest = { filename: entry.name, parts }
    }
    if (!latest) return null

    const filePath = path.join(directory, latest.filename)
    const info = await lstat(filePath)
    if (!info.isFile()) return null
    // An unreadable file would only fail after the response headers had gone out, so refuse to offer it here.
    await access(filePath, constants.R_OK)
    return { version: latest.parts.join('.'), filename: latest.filename, path: filePath, size: info.size }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.error(`[scanner-app] cannot read ${directory}`, error)
    }
    return null
  }
}

function compareVersions(a: number[], b: number[]): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2]
}
