import { homedir } from 'node:os'
import { dirname } from 'node:path'

const WSL_SHARE = /^(?:[\\/]{2}[?.][\\/]UNC[\\/]|[\\/]{2})(?:wsl\.localhost|wsl\$)[\\/][^\\/]/i
const DRIVE_PATH = /^[a-z]:[\\/]/i

export function agyProcessCwd(workspace) {
  if (process.platform !== 'win32' || typeof workspace !== 'string' || !WSL_SHARE.test(workspace)) return workspace

  // Windows agy cannot see the existing login when launched from a WSL share.
  // ACP still receives the original workspace in session/new.
  const hostCwd = process.cwd()
  if (DRIVE_PATH.test(hostCwd)) return hostCwd
  const home = homedir()
  return DRIVE_PATH.test(home) ? home : dirname(process.execPath)
}