import type { Interface, Tone } from "./model.ts"

export const DEFAULT_INTERFACES = [
  { id: "can", name: "CAN", color: "#2563A6", dash: [], width: 2 },
  { id: "ros2", name: "ROS2", color: "#167D72", dash: [], width: 1.8 },
  { id: "shm", name: "SHM", color: "#7955A6", dash: [], width: 2.4 },
  { id: "uart", name: "UART", color: "#A66A21", dash: [8, 3], width: 1.7 },
  { id: "gmsl", name: "GMSL", color: "#A34872", dash: [], width: 2.6 },
  { id: "ethernet", name: "Ethernet", color: "#397C38", dash: [], width: 2.1 },
  { id: "modbus", name: "Modbus", color: "#846034", dash: [6, 3, 2, 3], width: 1.8 },
  { id: "power", name: "Power", color: "#B9443E", dash: [], width: 3 },
  { id: "signal", name: "Signal", color: "#526477", dash: [], width: 1.5 },
] as const satisfies readonly Readonly<Omit<Interface, "dash"> & { dash: readonly number[] }>[]

export const OPTIONAL_LINK_DASH = [10, 6] as const

const tones = {
  neutral: { fill: "#F6F7F9", border: "#667085" },
  blue: { fill: "#EAF2FC", border: "#547DAA" },
  teal: { fill: "#E8F5F3", border: "#438F87" },
  green: { fill: "#EDF5E9", border: "#638D55" },
  amber: { fill: "#FBF3E4", border: "#AD8546" },
  violet: { fill: "#F1ECF8", border: "#876BA9" },
  rose: { fill: "#FAECEF", border: "#AA687D" },
} as const satisfies Record<Tone, { fill: string; border: string }>

export const TONE_PALETTE = {} as Record<Tone, { fill: string; border: string; groupFill: string }>
for (const tone of Object.keys(tones) as Tone[]) {
  const colors = tones[tone]
  TONE_PALETTE[tone] = { ...colors, groupFill: `${colors.fill}40` }
}
