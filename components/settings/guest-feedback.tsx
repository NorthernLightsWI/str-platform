"use client"

// Guest feedback scan: the controls (Settings > Integrations) and the proposals to review (Settings > Guest feedback).
// The AI key is write-only here: the browser only learns whether one is saved.

import { useState, useTransition } from "react"
import { Check, X, Loader2, ScanSearch, Power, Eye, EyeOff, Undo2, CheckCheck } from "lucide-react"
import { cn } from "@/lib/utils"
import { saveSettings } from "@/app/actions/settings"
import {
  setGuestFeedbackScanEnabled, setGuestFeedbackLimits, scanGuestFeedbackNow, reviewGuestFeedback, undoGuestFeedback,
} from "@/app/actions/guest-feedback"
import type { GuestFeedbackPanel, ProposalGroup } from "@/lib/guest-feedback/review"

type Result = { ok?: boolean; error?: string; message?: string } | null
const NOTE_MAX = 200

function Msg({ result }: { result: Result }) {
  if (!result) return null
  return result.ok
    ? <span className="flex items-center gap-1 text-xs text-emerald-500"><Check className="size-3" />{result.message ?? "Done"}</span>
    : <span className="flex items-center gap-1 text-xs text-red-500"><X className="size-3" />{result.error}</span>
}

function fmt(iso: string | null) {
  if (!iso) return "never"
  return new Date(iso).toLocaleString("en-US", { timeZone: "America/Chicago", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
}
function fmtDay(iso: string | null) {
  if (!iso) return ""
  return new Date(iso).toLocaleDateString("en-US", { timeZone: "America/Chicago", month: "short", day: "numeric", year: "numeric" })
}

const inputCls = "w-full rounded-lg border border-input bg-white px-3 py-2 text-sm text-gray-900 placeholder:text-gray-400 outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/20"

export function GuestFeedbackCard({ panel }: { panel: GuestFeedbackPanel }) {
  const [key, setKey] = useState("")
  const [show, setShow] = useState(false)
  const [keySet, setKeySet] = useState(panel.aiKeySet)
  const [enabled, setEnabled] = useState(panel.enabled)
  const [lookback, setLookback] = useState(String(panel.lookbackDays))
  const [cap, setCap] = useState(String(panel.aiDailyCap))
  const [savingKey, startSaveKey] = useTransition()
  const [switching, startSwitch] = useTransition()
  const [scanning, startScan] = useTransition()
  const [savingLimits, startLimits] = useTransition()
  const [keyResult, setKeyResult] = useState<Result>(null)
  const [switchResult, setSwitchResult] = useState<Result>(null)
  const [scanResult, setScanResult] = useState<Result>(null)
  const [limitsResult, setLimitsResult] = useState<Result>(null)

  if (!panel.available) {
    return (
      <div className="rounded-xl border border-border bg-card p-5 space-y-2" data-testid="guest-feedback-card">
        <p className="text-sm font-semibold text-foreground">Guest feedback scan</p>
        <p className="text-xs text-muted-foreground">Not available yet: the guest feedback database migration is not applied.</p>
      </div>
    )
  }

  const waiting = panel.lastRun?.threadsWaiting
  return (
    <div className="rounded-xl border border-border bg-card p-5 space-y-4" data-testid="guest-feedback-card">
      <div className="space-y-1">
        <p className="text-sm font-semibold text-foreground">Guest feedback scan</p>
        <p className="text-xs text-muted-foreground">
          Reads new guest messages in OwnerRez (read only) and asks an AI whether a guest reported a problem or suggested an
          upgrade. Findings appear under Settings &gt; Guest feedback for you to review. Message text is never stored.
        </p>
      </div>

      <div className="space-y-1.5">
        <label className="text-xs font-medium text-muted-foreground uppercase tracking-wider">Anthropic API key</label>
        <div className="relative">
          <input
            type={show ? "text" : "password"}
            value={key}
            onChange={e => setKey(e.target.value)}
            placeholder={keySet ? "Saved. Paste a new key to replace it" : "Not set"}
            autoComplete="off"
            data-testid="anthropic-key-input"
            className={cn(inputCls, "pr-9")}
          />
          <button type="button" onClick={() => setShow(s => !s)} className="absolute right-2.5 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600">
            {show ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
          </button>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <button
            onClick={() => startSaveKey(async () => {
              setKeyResult(null)
              if (!key.trim()) { setKeyResult({ error: "Paste a key first" }); return }
              const r = await saveSettings({ anthropic_api_key: key.trim() })
              if (r.error) setKeyResult(r); else { setKey(""); setKeySet(true); setKeyResult({ ok: true, message: "Saved" }) }
            })}
            disabled={savingKey}
            data-testid="anthropic-key-save"
            className="flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/80 transition-colors disabled:opacity-50"
          >
            {savingKey ? <Loader2 className="size-3.5 animate-spin" /> : <Check className="size-3.5" />}
            Save key
          </button>
          <span className="text-xs text-muted-foreground">{keySet ? "A key is saved." : "No key saved."}</span>
          <Msg result={keyResult} />
        </div>
      </div>

      <div className="border-t border-border pt-4 flex flex-wrap items-center gap-3">
        <button
          role="switch"
          aria-checked={enabled}
          onClick={() => startSwitch(async () => {
            setSwitchResult(null)
            const next = !enabled
            const r = await setGuestFeedbackScanEnabled(next)
            if (r.error) setSwitchResult(r); else { setEnabled(next); setSwitchResult({ ok: true, message: next ? "Scan switched on" : "Scan switched off" }) }
          })}
          disabled={switching}
          data-testid="guest-feedback-switch"
          className={cn(
            "flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-sm font-medium transition-colors disabled:opacity-50",
            enabled ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-600" : "border-border text-muted-foreground hover:bg-muted",
          )}
        >
          {switching ? <Loader2 className="size-3.5 animate-spin" /> : <Power className="size-3.5" />}
          {enabled ? "Scan is ON (click to switch off)" : "Scan is OFF (click to switch on)"}
        </button>
        <button
          onClick={() => startScan(async () => { setScanResult(null); setScanResult(await scanGuestFeedbackNow()) })}
          disabled={scanning || !enabled}
          title={enabled ? undefined : "Switch the scan on first"}
          data-testid="guest-feedback-scan-now"
          className="flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-sm font-medium text-muted-foreground hover:bg-muted hover:text-foreground transition-colors disabled:opacity-50"
        >
          {scanning ? <Loader2 className="size-3.5 animate-spin" /> : <ScanSearch className="size-3.5" />}
          Scan now
        </button>
        <Msg result={switchResult} />
        <Msg result={scanResult} />
      </div>

      <div className="border-t border-border pt-4 space-y-2" data-testid="guest-feedback-limits">
        <div className="flex flex-wrap items-end gap-3">
          <label className="space-y-1">
            <span className="block text-xs font-medium text-muted-foreground uppercase tracking-wider">Look back (days)</span>
            <input type="number" min={1} max={365} step={1} value={lookback} onChange={e => setLookback(e.target.value)} data-testid="guest-feedback-lookback" className={cn(inputCls, "w-28")} />
          </label>
          <label className="space-y-1">
            <span className="block text-xs font-medium text-muted-foreground uppercase tracking-wider">Daily AI limit</span>
            <input type="number" min={0} max={1000} step={1} value={cap} onChange={e => setCap(e.target.value)} data-testid="guest-feedback-cap" className={cn(inputCls, "w-28")} />
          </label>
          <button
            onClick={() => startLimits(async () => {
              setLimitsResult(null)
              const r = await setGuestFeedbackLimits(Number(lookback), Number(cap))
              setLimitsResult(r.error ? r : { ok: true, message: "Saved" })
            })}
            disabled={savingLimits}
            data-testid="guest-feedback-limits-save"
            className="flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-sm font-medium text-muted-foreground hover:bg-muted hover:text-foreground transition-colors disabled:opacity-50"
          >
            {savingLimits ? <Loader2 className="size-3.5 animate-spin" /> : <Check className="size-3.5" />}
            Save limits
          </button>
          <Msg result={limitsResult} />
        </div>
        <p className="text-xs text-muted-foreground">
          Normally 30 days and 50 AI calls a day. For a one-time backfill raise both (e.g. 240 days, 1000 calls): the oldest
          conversations are then read first, 15 per run, and the run continues where it stopped. Set them back when no
          threads are waiting.
        </p>
      </div>

      <div className="text-xs text-muted-foreground space-y-0.5" data-testid="guest-feedback-status">
        <p>
          Runs every 30 minutes while switched on. AI calls today: {panel.aiCallsToday} of {panel.aiDailyCap}.
          {!panel.oauthTokenSet && " The OwnerRez OAuth token (above) is not saved."}
          {!keySet && " The Anthropic API key is not saved."}
        </p>
        <p>
          Last run: {fmt(panel.lastRunAt)}
          {panel.lastRun && ` (${panel.lastRun.status}${panel.lastRun.proposals != null ? `, ${panel.lastRun.proposals} proposals` : ""}${panel.lastRun.failedThreads ? `, ${panel.lastRun.failedThreads} failed` : ""}${panel.lastRun.error ? `: ${panel.lastRun.error}` : ""})`}
          {" · "}Last success: {fmt(panel.lastSuccessAt)}
        </p>
        <p data-testid="guest-feedback-waiting">
          Threads waiting: {waiting == null ? "not known yet" : waiting === 0 ? "none (all caught up)" : `${waiting} (picked up by the next runs)`}
        </p>
      </div>
    </div>
  )
}

const CATEGORY_LABEL: Record<string, string> = { maintenance: "Maintenance", upgrade: "Upgrade idea", other: "Other" }
const reviewedLabel = (g: { status: string; handled: boolean; reviewed_at: string | null }) =>
  g.status === "dismissed" ? `Dismissed ${fmtDay(g.reviewed_at)}` : g.handled ? `Handled ${fmtDay(g.reviewed_at)}` : `Approved ${fmtDay(g.reviewed_at)}: issue created`

function GroupItem({ g, onReviewed, onUndone }: {
  g: ProposalGroup
  onReviewed: (key: string, status: "approved" | "dismissed", handled: boolean) => void
  onUndone: (key: string) => void
}) {
  const [busy, start] = useTransition()
  const [result, setResult] = useState<Result>(null)
  const [noteOpen, setNoteOpen] = useState(false)
  const [note, setNote] = useState("")
  const act = (action: "approve" | "handled" | "dismiss") => start(async () => {
    setResult(null)
    const r = await reviewGuestFeedback(g.key, action, action === "handled" ? note : undefined)
    if (r.error) setResult(r)
    else onReviewed(g.key, action === "dismiss" ? "dismissed" : "approved", action === "handled")
  })
  const undo = () => start(async () => {
    setResult(null)
    const r = await undoGuestFeedback(g.ids)
    if (r.error) setResult(r); else onUndone(g.key)
  })
  return (
    <li className="py-3 space-y-2" data-testid="guest-feedback-item" data-key={g.key}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="font-medium text-foreground">{g.property_name}</span>
            <span className={cn("rounded-full px-2 py-0.5", g.category === "maintenance" ? "bg-amber-500/15 text-amber-600" : "bg-sky-500/15 text-sky-600")}>
              {CATEGORY_LABEL[g.category] ?? g.category}
            </span>
            <span className="text-muted-foreground" data-testid="guest-feedback-when">
              {g.count > 1 ? `mentioned ${g.count} times, latest ${fmtDay(g.latest_date)}` : `message ${fmtDay(g.latest_date)}`}
            </span>
          </div>
          <p className="text-sm text-foreground" data-testid="guest-feedback-note">{g.note}</p>
          {g.similar_to && (
            <p className="text-xs text-muted-foreground" data-testid="guest-feedback-similar">
              Similar to an item {g.similar_to.status === "dismissed" ? "dismissed" : g.similar_to.handled ? "handled" : "approved"} on {fmtDay(g.similar_to.reviewed_at)}
            </p>
          )}
          <Msg result={result} />
        </div>
        {g.status === "new" ? (
          <div className="flex flex-wrap items-center gap-2">
            <button onClick={() => act("approve")} disabled={busy} data-testid="guest-feedback-approve"
              className="flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/80 disabled:opacity-50">
              {busy ? <Loader2 className="size-3 animate-spin" /> : <Check className="size-3" />}
              Approve
            </button>
            <button onClick={() => setNoteOpen(o => !o)} disabled={busy} data-testid="guest-feedback-handled"
              className="flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-xs font-medium text-muted-foreground hover:bg-muted disabled:opacity-50">
              <CheckCheck className="size-3" />
              Already handled
            </button>
            <button onClick={() => act("dismiss")} disabled={busy} data-testid="guest-feedback-dismiss"
              className="flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-xs font-medium text-muted-foreground hover:bg-muted disabled:opacity-50">
              <X className="size-3" />
              Dismiss
            </button>
          </div>
        ) : (
          <div className="flex items-center gap-2">
            <span className="text-xs text-muted-foreground" data-testid="guest-feedback-reviewed-label">{reviewedLabel(g)}</span>
            <button onClick={undo} disabled={busy} data-testid="guest-feedback-undo"
              className="flex items-center gap-1 rounded-lg border border-border px-2 py-1 text-xs text-muted-foreground hover:bg-muted disabled:opacity-50">
              {busy ? <Loader2 className="size-3 animate-spin" /> : <Undo2 className="size-3" />}
              Undo
            </button>
          </div>
        )}
      </div>
      {g.status === "new" && noteOpen && (
        <div className="flex flex-wrap items-center gap-2" data-testid="guest-feedback-handled-form">
          <input
            value={note}
            onChange={e => setNote(e.target.value.slice(0, NOTE_MAX))}
            maxLength={NOTE_MAX}
            placeholder="Optional: what was done (no names or contact details)"
            data-testid="guest-feedback-handled-note"
            className={cn(inputCls, "max-w-md text-xs")}
          />
          <span className="text-xs text-muted-foreground">{note.length}/{NOTE_MAX}</span>
          <button onClick={() => act("handled")} disabled={busy} data-testid="guest-feedback-handled-confirm"
            className="flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/80 disabled:opacity-50">
            {busy ? <Loader2 className="size-3 animate-spin" /> : <CheckCheck className="size-3" />}
            Mark as handled
          </button>
        </div>
      )}
    </li>
  )
}

export function GuestFeedbackTab({ panel }: { panel: GuestFeedbackPanel }) {
  const [open, setOpen] = useState(panel.toReview)
  const [reviewed, setReviewed] = useState(panel.reviewed)
  const onReviewed = (key: string, status: "approved" | "dismissed", handled: boolean) => {
    const g = open.find(x => x.key === key)
    if (!g) return
    setOpen(o => o.filter(x => x.key !== key))
    setReviewed(r => [{ ...g, status, handled, reviewed_at: new Date().toISOString() }, ...r])
  }
  const onUndone = (key: string) => {
    const g = reviewed.find(x => x.key === key)
    if (!g) return
    setReviewed(r => r.filter(x => x !== g))
    setOpen(o => [{ ...g, status: "new", handled: false, reviewed_at: null }, ...o.filter(x => x.key !== key)])
  }
  return (
    <div className="space-y-4" data-testid="guest-feedback-tab">
      <div className="rounded-xl border border-border bg-card p-5 space-y-2">
        <p className="text-sm font-semibold text-foreground" data-testid="guest-feedback-open-title">To review ({open.length})</p>
        <p className="text-xs text-muted-foreground">
          Notes written by the AI from guest messages (no names or contact details). Similar notes for the same property
          are grouped and reviewed together. Approve creates an open maintenance issue; Already handled creates one marked
          resolved; Dismiss hides it. The scan is controlled under Integrations.
        </p>
        {!panel.available ? (
          <p className="text-sm text-muted-foreground">The guest feedback database migration is not applied yet.</p>
        ) : open.length === 0 ? (
          <p className="text-sm text-muted-foreground py-2">Nothing to review.</p>
        ) : (
          <ul className="divide-y divide-border">{open.map(g => <GroupItem key={g.key} g={g} onReviewed={onReviewed} onUndone={onUndone} />)}</ul>
        )}
      </div>
      {reviewed.length > 0 && (
        <div className="rounded-xl border border-border bg-card p-5 space-y-2" data-testid="guest-feedback-reviewed">
          <p className="text-sm font-semibold text-foreground">Recently reviewed</p>
          <p className="text-xs text-muted-foreground">Undo puts an item back to review and deletes the maintenance issue it created, unless someone edited that issue since.</p>
          <ul className="divide-y divide-border">{reviewed.map(g => <GroupItem key={`${g.key}|${g.reviewed_at}`} g={g} onReviewed={onReviewed} onUndone={onUndone} />)}</ul>
        </div>
      )}
    </div>
  )
}
