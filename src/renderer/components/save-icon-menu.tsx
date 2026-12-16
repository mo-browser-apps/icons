import { Menu } from "@base-ui/react/menu"
import { ChevronDown, Download } from "lucide-react"
import { IconFormat } from "@/gen/app"

export const exportFormats = [
  { format: IconFormat.ICNS, label: "macOS (.icns)" },
  { format: IconFormat.ICO, label: "Windows (.ico)" },
] as const

export function SaveIconMenu({ label, disabled, className, onSave, align = "end" }: {
  label: string
  disabled: boolean
  className: string
  onSave: (format: IconFormat) => void
  align?: "start" | "end"
}) {
  return <Menu.Root>
    <Menu.Trigger className={className} disabled={disabled}>
      <Download size={14} />{label}<ChevronDown size={12} />
    </Menu.Trigger>
    <Menu.Portal><Menu.Positioner className="z-[80] non-draggable" align={align} sideOffset={4}>
      <Menu.Popup className="history-menu" aria-label="Icon format">
        {exportFormats.map(({ format, label }) => <Menu.Item key={format} className="history-menu-item"
          onClick={() => onSave(format)}>{label}</Menu.Item>)}
      </Menu.Popup>
    </Menu.Positioner></Menu.Portal>
  </Menu.Root>
}
