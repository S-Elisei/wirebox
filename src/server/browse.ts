import { execFile } from "node:child_process"
import { join, resolve } from "node:path"
import { promisify } from "node:util"
import type { BrowseResult } from "../shared/protocol.ts"
import { DocumentError } from "./documents.ts"

const execFileAsync = promisify(execFile)
const SUFFIX = ".wirebox.json"

function psSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`
}

function buildWindowsDialogScript(kind: "open" | "save", defaultName?: string, initialDir?: string): string {
  const lines = [
    "$ErrorActionPreference = 'Stop'",
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
    "Add-Type -AssemblyName System.Windows.Forms",
    "[System.Windows.Forms.Application]::EnableVisualStyles()",
    "$owner = New-Object System.Windows.Forms.Form",
    "$owner.TopMost = $true",
    "$owner.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen",
    "$owner.ShowInTaskbar = $false",
    "$owner.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::FixedToolWindow",
    "$owner.Opacity = 0",
    "$owner.Width = 1",
    "$owner.Height = 1",
    "$owner.Show()",
    "$owner.Activate()",
  ]
  if (kind === "open") {
    lines.push(
      "$dlg = New-Object System.Windows.Forms.OpenFileDialog",
      "$dlg.Title = 'Open Wirebox diagram'",
      "$dlg.Filter = 'Wirebox diagrams (*.wirebox.json)|*.wirebox.json|All files (*.*)|*.*'",
      "$dlg.CheckFileExists = $true",
      "$dlg.Multiselect = $false",
      "$dlg.RestoreDirectory = $true",
    )
  } else {
    lines.push(
      "$dlg = New-Object System.Windows.Forms.SaveFileDialog",
      "$dlg.Title = 'Save Wirebox diagram'",
      "$dlg.Filter = 'Wirebox diagrams (*.wirebox.json)|*.wirebox.json'",
      "$dlg.DefaultExt = 'wirebox.json'",
      "$dlg.AddExtension = $true",
      "$dlg.OverwritePrompt = $false",
      "$dlg.RestoreDirectory = $true",
    )
    if (defaultName?.trim()) lines.push(`$dlg.FileName = ${psSingleQuote(defaultName.trim())}`)
  }
  if (initialDir?.trim()) {
    lines.push(
      `$dir = ${psSingleQuote(initialDir.trim())}`,
      "if (Test-Path -LiteralPath $dir -PathType Container) { $dlg.InitialDirectory = $dir }",
    )
  }
  lines.push(
    "try {",
    "  if ($dlg.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {",
    "    [Console]::Out.WriteLine($dlg.FileName)",
    "  }",
    "} finally {",
    "  $dlg.Dispose()",
    "  $owner.Dispose()",
    "}",
  )
  return lines.join("\n")
}

async function runCommandOptional(command: string, args: string[]): Promise<{ found: boolean; cancelled: boolean; output: string }> {
  try {
    const { stdout } = await execFileAsync(command, args, { encoding: "utf8", maxBuffer: 64 * 1024 })
    return { found: true, cancelled: false, output: stdout.trim() }
  } catch (error) {
    const code = (error as { code?: number | string }).code
    if (code === "ENOENT") return { found: false, cancelled: false, output: "" }
    if (code === 1) return { found: true, cancelled: true, output: "" }
    throw error
  }
}

async function pickLinuxFile(kind: "open" | "save", defaultName?: string, initialDir?: string): Promise<string | undefined> {
  const initial = initialDir?.trim()
  const suggested = defaultName?.trim()
  const zenityArgs = [
    "--file-selection",
    `--title=${kind === "open" ? "Open Wirebox diagram" : "Save Wirebox diagram"}`,
    "--file-filter=Wirebox diagrams | *.wirebox.json",
    "--file-filter=All files | *",
  ]
  if (kind === "save") zenityArgs.push("--save")
  if (initial && suggested && kind === "save") zenityArgs.push(`--filename=${join(initial, suggested)}`)
  else if (initial) zenityArgs.push(`--filename=${initial.endsWith("/") ? initial : `${initial}/`}`)
  else if (suggested && kind === "save") zenityArgs.push(`--filename=${suggested}`)

  const zenity = await runCommandOptional("zenity", zenityArgs)
  if (zenity.found) return zenity.cancelled || !zenity.output ? undefined : zenity.output

  const kdialogStart = initial && suggested && kind === "save"
    ? join(initial, suggested)
    : initial || (kind === "save" && suggested ? suggested : ".")
  const kdialogArgs = [
    kind === "open" ? "--getopenfilename" : "--getsavefilename",
    kdialogStart,
    "Wirebox diagrams (*.wirebox.json)",
    "--title",
    kind === "open" ? "Open Wirebox diagram" : "Save Wirebox diagram",
  ]
  const kdialog = await runCommandOptional("kdialog", kdialogArgs)
  if (kdialog.found) return kdialog.cancelled || !kdialog.output ? undefined : kdialog.output

  throw new DocumentError({
    code: "IO_ERROR",
    message: "Install zenity or kdialog to use the native file picker on Linux, or use 'Open by path'.",
  })
}

async function pickMacFile(kind: "open" | "save", defaultName?: string, initialDir?: string): Promise<string | undefined> {
  const quote = (value: string) => `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`
  const parts = [kind === "open" ? "choose file with prompt \"Open Wirebox diagram\"" : "choose file name with prompt \"Save Wirebox diagram\""]
  if (kind === "save" && defaultName?.trim()) parts.push(`default name ${quote(defaultName.trim())}`)
  if (initialDir?.trim()) parts.push(`default location (POSIX file ${quote(initialDir.trim())})`)
  const script = `POSIX path of (${parts.join(" ")})`
  try {
    const { stdout } = await execFileAsync("osascript", ["-e", script], { encoding: "utf8", maxBuffer: 64 * 1024 })
    return stdout.trim() || undefined
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (message.includes("-128")) return undefined
    throw error
  }
}

export async function browseDiagramFile(
  kind: "open" | "save",
  defaultName?: string,
  initialDir?: string,
): Promise<BrowseResult> {
  let chosen: string | undefined
  if (process.platform === "win32") {
    const script = buildWindowsDialogScript(kind, defaultName, initialDir)
    const encoded = Buffer.from(script, "utf16le").toString("base64")
    const { stdout } = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-STA", "-WindowStyle", "Hidden", "-EncodedCommand", encoded],
      { windowsHide: true, encoding: "utf8", maxBuffer: 64 * 1024 },
    )
    chosen = stdout.trim() || undefined
  } else if (process.platform === "linux") {
    chosen = await pickLinuxFile(kind, defaultName, initialDir)
  } else if (process.platform === "darwin") {
    chosen = await pickMacFile(kind, defaultName, initialDir)
  } else {
    throw new DocumentError({ code: "IO_ERROR", message: `Native file browser is not supported on ${process.platform}.` })
  }

  if (!chosen) return { cancelled: true }

  let fullPath = resolve(chosen)
  if (kind === "save" && !fullPath.toLowerCase().endsWith(SUFFIX)) {
    fullPath = `${fullPath}${SUFFIX}`
  }
  if (!fullPath.toLowerCase().endsWith(SUFFIX)) {
    throw new DocumentError({ code: "PATH_DENIED", message: `Selected file must end with ${SUFFIX}.` })
  }
  return { cancelled: false, ref: { root: "file", path: fullPath } }
}
