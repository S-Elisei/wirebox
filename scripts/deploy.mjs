import { spawnSync } from "node:child_process"
import { copyFile, cp, lstat, mkdir, mkdtemp, open, readFile, realpath, rename, rm, unlink, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("../", import.meta.url))
const configuredDestination = process.env.WIREBOX_PLUGIN_DIR
  ? resolve(process.env.WIREBOX_PLUGIN_DIR)
  : join(homedir(), ".gemini", "config", "plugins", "wirebox")

async function removeDeploymentDirectory(directory, parent) {
  const resolved = await realpath(directory)
  if (resolved !== directory || dirname(resolved) !== parent) {
    throw new Error(`Cannot remove a deployment directory outside ${parent}.`)
  }
  await rm(resolved, { recursive: true })
}

const packagePath = join(root, "package.json")
const { version } = JSON.parse(await readFile(packagePath, "utf8"))
const pluginPath = join(root, "plugin")
const manifestPath = join(pluginPath, "plugin.json")
const manifest = JSON.parse(await readFile(manifestPath, "utf8"))
manifest.version = version

const dist = join(root, "dist")
for (const name of ["wirebox.cjs", "app.html"]) {
  const artifact = join(dist, name)
  const entry = await lstat(artifact)
  if (!entry.isFile()) throw new Error(`Expected a build artifact at ${artifact}.`)
}

const configuredParent = dirname(configuredDestination)
await mkdir(configuredParent, { recursive: true })
const parent = await realpath(configuredParent)
const stageParent = dirname(parent)
const destination = join(parent, basename(configuredDestination))
const lockPath = join(stageParent, ".wirebox-deploy.lock")
let lock
try {
  lock = await open(lockPath, "wx")
} catch (error) {
  if (error.code !== "EEXIST") throw error
  throw new Error(`Deployment lock already exists at ${lockPath}.`, { cause: error })
}

let staging
let backup
let published = false
let retainBackup = false
try {
  await lock.writeFile(`${process.pid}\n`, "utf8")
  staging = await mkdtemp(join(stageParent, ".wirebox-staging-"))

  // Assemble the complete installation outside the watched plugins directory on the same volume.
  await cp(pluginPath, staging, {
    recursive: true,
    filter: source => source !== manifestPath,
  })
  await writeFile(join(staging, "plugin.json"), `${JSON.stringify(manifest, null, 2)}\n`, {
    flag: "wx",
  })
  await copyFile(packagePath, join(staging, "package.json"))
  await copyFile(join(root, "package-lock.json"), join(staging, "package-lock.json"))
  await cp(dist, join(staging, "dist"), { recursive: true })

  const install = spawnSync("npm ci --omit=dev --ignore-scripts", {
    cwd: staging,
    shell: true,
    stdio: "inherit",
    windowsHide: true,
  })
  if (install.error) throw install.error
  if (install.status !== 0) {
    throw new Error(`Production dependency installation failed (${install.signal ?? install.status}).`)
  }

  // Preserve the installed directory until the staged installation is published.
  backup = await mkdtemp(join(stageParent, ".wirebox-backup-"))
  const previous = join(backup, "wirebox")
  const lockfilePath = join(root, "package-lock.json")
  const installedLockPath = join(destination, "package-lock.json")
  let sameLockfile = false
  try {
    const [sourceLock, currentLock] = await Promise.all([
      readFile(lockfilePath, "utf8"),
      readFile(installedLockPath, "utf8"),
    ])
    sameLockfile = sourceLock === currentLock
  } catch {
    sameLockfile = false
  }

  let movedPrevious = false
  let inPlaceUpdated = false
  try {
    const installed = await lstat(destination)
    if (!installed.isDirectory()) {
      throw new Error(`The installation path must be a directory at ${destination}.`)
    }
    try {
      await rename(destination, previous)
      movedPrevious = true
    } catch (renameError) {
      const locked = renameError.code === "EBUSY" || renameError.code === "EPERM"
      if (!locked || !sameLockfile) {
        throw new Error(`Cannot move the current installation at ${destination}.`, { cause: renameError })
      }
      // Active MCP process holds the directory handle; update artifacts in place when dependencies match.
      await cp(pluginPath, destination, {
        recursive: true,
        force: true,
        filter: source => source !== manifestPath,
      })
      await writeFile(join(destination, "plugin.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8")
      await copyFile(packagePath, join(destination, "package.json"))
      await cp(dist, join(destination, "dist"), { recursive: true, force: true })
      inPlaceUpdated = true
    }
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw error
    }
  }

  if (!inPlaceUpdated) {
    try {
      await rename(staging, destination)
      published = true
    } catch (error) {
      if (movedPrevious) {
        try {
          await rename(previous, destination)
        } catch (rollbackError) {
          retainBackup = true
          throw new AggregateError([error, rollbackError],
            `Cannot publish or restore ${destination}. The previous installation is at ${previous}.`)
        }
      }
      throw new Error(`Cannot publish the staged installation at ${destination}.`, { cause: error })
    }
  }
} finally {
  try {
    if (backup !== undefined && !retainBackup) await removeDeploymentDirectory(backup, stageParent)
  } finally {
    try {
      if (staging !== undefined && !published) await removeDeploymentDirectory(staging, stageParent)
    } finally {
      await lock.close()
      await unlink(lockPath)
    }
  }
}
