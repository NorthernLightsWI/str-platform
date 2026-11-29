import Link from "next/link"
import { Bell } from "lucide-react"
import { cn } from "@/lib/utils"

/** Bell with the number of open thermostat alerts. */
export function AlertsBadge({ count, className }: { count: number; className?: string }) {
  return (
    <Link
      href="/alerts"
      aria-label={count === 1 ? "1 open alert" : `${count} open alerts`}
      title="Open alerts"
      className={cn(
        "relative flex size-8 shrink-0 items-center justify-center rounded-md text-sidebar-foreground/60 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground transition-colors",
        className,
      )}
    >
      <Bell className="size-4" />
      {count > 0 && (
        <span className="absolute -right-0.5 -top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-red-500 px-1 text-[10px] font-semibold leading-none text-white">
          {count > 99 ? "99+" : count}
        </span>
      )}
    </Link>
  )
}
