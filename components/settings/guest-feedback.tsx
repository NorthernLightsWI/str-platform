"use client"

// Guest feedback scan: the controls (Settings > Integrations) and the proposals to review (Settings > Guest feedback).
// The AI key is write-only here: the browser only learns whether one is saved.

import { useState, useTransition } from "react"
import { Check, X, Loader2, ScanSearch, Power, Eye, EyeOff } from "lucide-react"
import { cn } from "@/lib/utils"
import { saveSettings } from "@/app/actions/settings"
import {
  setGuestFeedbackScanEnabled, scanGuestFeedbackNow, approveGuestFeedback, dismissGuestFeedback,
} from "@/app/actions/guest-feedback"
import type { GuestFeedbackPanel, ProposalRow } from "@/lib/guest-feedback/review"

type Result = { ok?: boolean; error?: string; message?: string } | null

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

export function GuestFeedbackCard({ panel }: { panel: GuestFeedbackPanel }) {
  const [key, setKey] = useState("")
  const [show, setShow] = useState(false)
  const [keySet, setKeySet] = useState(panel.aiKeySet)
  const [enabled, setEnabled] = useState(panel.enabled)
  const [savingKey, startSaveKey] = useTransition()
  const [switching, startSwitch] = useTransition()
  const [scanning, startScan] = useTransition()
  const [keyResult, setKeyResult] = useState<Result>(null)
  const [switchResult, setSwitchResult] = useState<Result>(null)
  const [scanResult, setScanResult] = useState<Result>(null)

  if (!panel.available) {
    return (
      <div className="rounded-xl border border-border bg-card p-5 space-y-2" data-testid="guest-feedback-card">
        <p className="text-sm font-semibold text-foreground">Guest feedback scan</p>
        <p className="text-xs text-muted-foreground">Not available yet: the guest feedback database migration is not applied.</p>
      </div>
    )
  }

  return (
    <div className="rounded-xl border border-border bg-card p-5 space-y-4" data-testid="guest-feedback-card">
      <div className="space-y-1">
        <p className="text-sm font-semibold text-foreground">Guest feedback scan</p>
        <p className="text-xs text-muted-foreground">
          Reads new guest messages in OwnerRez (read only) and asks an AI whether a guest reported a problem or suggested an
          upgrade. Findings appear under Settings &gt; Guest feedback for you to approve or dismiss. Message text is never stored.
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
            className="w-full rounded-lg border border-input bg-white px-3 py-2 pr-9 text-sm text-gray-900 placeholder:text-gray-400 outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/20"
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
      </div>
    </div>
  )
}

const CATEGORY_LABEL: Record<string, string> = { maintenance: "Maintenance", upgrade: "Upgrade idea", other: "Other" }

function ProposalItem({ p, onDone }: { p: ProposalRow; onDone: (id: string, status: "approved" | "dismissed") => void }) {
  const [busy, start] = useTransition()
  const [result, setResult] = useState<Result>(null)
  const act = (kind: "approve" | "dismiss") => start(async () => {
    setResult(null)
    const r = kind === "approve" ? await approveGuestFeedback(p.id) : await dismissGuestFeedback(p.id)
    if (r.error) setResult(r); else onDone(p.id, kind === "approve" ? "approved" : "dismissed")
  })
  return (
    <li className="flex flex-wrap items-start justify-between gap-3 py-3" data-testid="guest-feedback-item">
      <div className="min-w-0 space-y-1">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="font-medium text-foreground">{p.property_name}</span>
          <span className={cn("rounded-full px-2 py-0.5", p.category === "maintenance" ? "bg-amber-500/15 text-amber-600" : "bg-sky-500/15 text-sky-600")}>
            {CATEGORY_LABEL[p.category] ?? p.category}
          </span>
          <span className="text-muted-foreground">message {fmt(p.message_date)}</span>
        </div>
        <p className="text-sm text-foreground">{p.note}</p>
        <Msg result={result} />
      </div>
      {p.status === "new" ? (
        <div className="flex items-center gap-2">
          <button
            onClick={() => act("approve")}
            disabled={busy}
            data-testid="guest-feedback-approve"
            className="flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/80 disabled:opacity-50"
          >
            {busy ? <Loader2 className="size-3 animate-spin" /> : <Check className="size-3" />}
            Approve
          </button>
          <button
            onClick={() => act("dismiss")}
            disabled={busy}
            data-testid="guest-feedback-dismiss"
            className="flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-xs font-medium text-muted-foreground hover:bg-muted disabled:opacity-50"
          >
            <X className="size-3" />
            Dismiss
          </button>
        </div>
      ) : (
        <span className="text-xs text-muted-foreground">
          {p.status === "approved" ? "Approved: maintenance issue created" : "Dismissed"} {fmt(p.reviewed_at)}
        </span>
      )}
    </li>
  )
}

export function GuestFeedbackTab({ panel }: { panel: GuestFeedbackPanel }) {
  const [rows, setRows] = useState(panel.proposals)
  const done = (id: string, status: "approved" | "dismissed") =>
    setRows(rs => rs.map(r => (r.id === id ? { ...r, status, reviewed_at: new Date().toISOString() } : r)))
  const open = rows.filter(r => r.status === "new")
  const reviewed = rows.filter(r => r.status !== "new")
  return (
    <div className="space-y-4" data-testid="guest-feedback-tab">
      <div className="rounded-xl border border-border bg-card p-5 space-y-2">
        <p className="text-sm font-semibold text-foreground">To review ({open.length})</p>
        <p className="text-xs text-muted-foreground">
          Notes written by the AI from guest messages (no names or contact details). Approve creates an open maintenance
          issue for the property; Dismiss hides it. The scan is controlled under Integrations.
        </p>
        {!panel.available ? (
          <p className="text-sm text-muted-foreground">The guest feedback database migration is not applied yet.</p>
        ) : open.length === 0 ? (
          <p className="text-sm text-muted-foreground py-2">Nothing to review.</p>
        ) : (
          <ul className="divide-y divide-border">{open.map(p => <ProposalItem key={p.id} p={p} onDone={done} />)}</ul>
        )}
      </div>
      {reviewed.length > 0 && (
        <div className="rounded-xl border border-border bg-card p-5 space-y-2">
          <p className="text-sm font-semibold text-foreground">Recently reviewed</p>
          <ul className="divide-y divide-border">{reviewed.map(p => <ProposalItem key={p.id} p={p} onDone={done} />)}</ul>
        </div>
      )}
    </div>
  )
}
