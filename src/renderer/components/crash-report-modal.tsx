import { useEffect, useId, useRef, useState, type FormEvent } from "react"
import { LoaderCircle, X } from "lucide-react"
import { Input } from "@/components/ui/input"
import { ipc } from "@/gen/ipc"
import type { PendingCrashResponse } from "@/gen/crash_report"
import { EMAIL } from "@/lib/utils"

// The main process enforces the same limit (src/main/lib/crash-reports.ts).
const MAX_COMMENT_LENGTH = 1000

type Status = "asking" | "sending" | "failed" | "refused" | "sent" | "sent-without-files"

// The feedback form's buttons (feedback-modal.tsx).
const primaryButton = "flex items-center gap-1.5 h-8 px-4 rounded-lg text-xs font-medium bg-primary text-primary-foreground hover:bg-primary/90 transition-colors disabled:opacity-50"
const secondaryButton = "flex items-center gap-1.5 h-8 px-3 rounded-lg text-xs font-medium bg-secondary/60 text-muted-foreground hover:text-foreground hover:bg-secondary transition-colors disabled:opacity-50"

/** Asks whether to send the report of the crash in the last launch. */
export function CrashReportModal({ crash, onClose }: { crash: PendingCrashResponse; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const id = useId()
  const [comment, setComment] = useState("")
  const [email, setEmail] = useState("")
  const [emailLeft, setEmailLeft] = useState(false)
  const [includeLog, setIncludeLog] = useState(false)
  const [includeDump, setIncludeDump] = useState(false)
  const [details, setDetails] = useState(false)
  const [status, setStatus] = useState<Status>("asking")
  const sending = status === "sending"
  const done = status === "sent" || status === "sent-without-files" || status === "refused"
  const emailInvalid = !!email.trim() && !EMAIL.test(email.trim())

  useEffect(() => {
    const element = dialog.current
    element?.showModal()
    return () => element?.close()
  }, [])

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setEmailLeft(true)
    if (emailInvalid || sending) return
    setStatus("sending")
    try {
      const { result } = await ipc.crashReport.Send({ comment: comment.trim(), email: email.trim(), includeLog, includeDump })
      setStatus(result === "sent" || result === "sent-without-files" || result === "refused" ? result : "failed")
    } catch {
      setStatus("failed")
    }
  }

  const decline = () => {
    // Asked again next launch if this fails, which is harmless.
    void ipc.crashReport.Decline({}).catch(() => {})
    onClose()
  }

  const title = status === "sent" || status === "sent-without-files" ? "Thanks for the report!" : "MōIcons ran into a problem last time. Send a report?"

  return (
    <dialog
      ref={dialog}
      aria-labelledby={`${id}-title`}
      onCancel={(event) => {
        event.preventDefault()
        if (!sending) onClose()
      }}
      className="dark non-draggable fixed inset-0 m-auto w-[440px] max-w-[calc(100vw-32px)] max-h-[calc(100vh-32px)] overflow-y-auto rounded-2xl border border-border bg-background text-foreground p-0 shadow-2xl backdrop:bg-black/60 backdrop:backdrop-blur-sm"
    >
      <div className="flex items-start justify-between gap-3 px-5 pt-4">
        <h2 id={`${id}-title`} className="pt-1.5 text-base font-medium">{title}</h2>
        <button type="button" onClick={onClose} disabled={sending} aria-label="Close crash report" className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg hover:bg-secondary disabled:opacity-50">
          <X className="w-4 h-4" />
        </button>
      </div>

      {done ? <div className="px-5 pb-5">
        <p role="status" className="mt-1 text-xs text-muted-foreground">
          {status === "sent" ? "Your report was sent." : status === "sent-without-files" ? "Report sent. Files couldn’t be attached." : "The report couldn’t be sent."}
        </p>
        <div className="mt-5 flex justify-end">
          <button type="button" autoFocus onClick={onClose} className={primaryButton}>Done</button>
        </div>
      </div> : <form onSubmit={(event) => void submit(event)} className="space-y-3 px-5 pt-2 pb-4">
        <div className="space-y-1.5">
          <label htmlFor={`${id}-comment`} className="text-xs font-medium">What were you doing? (optional)</label>
          <textarea id={`${id}-comment`} autoFocus rows={3} maxLength={MAX_COMMENT_LENGTH} value={comment} disabled={sending}
            onChange={(event) => setComment(event.target.value)}
            className="block w-full resize-none rounded-md border border-input bg-background px-3 py-2 text-sm placeholder:text-muted-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50" />
        </div>

        <div className="space-y-1.5">
          <label htmlFor={`${id}-email`} className="text-xs font-medium">Email (optional)</label>
          <Input id={`${id}-email`} type="email" value={email} disabled={sending} spellCheck={false} placeholder="you@example.com"
            aria-describedby={`${id}-email-hint`} aria-invalid={emailLeft && emailInvalid} onBlur={() => setEmailLeft(true)}
            onChange={(event) => setEmail(event.target.value)} className="h-9 focus-visible:ring-offset-0" />
          {emailLeft && emailInvalid
            ? <p id={`${id}-email-hint`} role="alert" className="text-xs text-destructive">Enter a valid email address.</p>
            : <p id={`${id}-email-hint`} className="text-xs text-muted-foreground">Only used to reply to you.</p>}
        </div>

        {crash.hasLog && <label className="flex items-start gap-2 text-xs">
          <input type="checkbox" checked={includeLog} disabled={sending} onChange={(event) => setIncludeLog(event.target.checked)} className="mt-0.5 accent-primary" />
          <span><span className="font-medium">Include log</span><span className="block text-muted-foreground">May contain personal data</span></span>
        </label>}
        {crash.hasDump && <label className="flex items-start gap-2 text-xs">
          <input type="checkbox" checked={includeDump} disabled={sending} onChange={(event) => setIncludeDump(event.target.checked)} className="mt-0.5 accent-primary" />
          <span><span className="font-medium">Include crash dump</span><span className="block text-muted-foreground">A copy of part of the app’s memory. May contain personal data</span></span>
        </label>}

        <div className="space-y-1.5">
          <button type="button" aria-expanded={details} onClick={() => setDetails((open) => !open)} className="text-xs font-medium text-muted-foreground hover:text-foreground">
            {details ? "Hide details" : "Show details"}
          </button>
          {details && <>
            <p className="text-xs text-muted-foreground">May contain file names or other personal data</p>
            <pre tabIndex={0} aria-label="Report details" className="max-h-48 overflow-auto rounded-md bg-secondary/40 px-3 py-2 font-mono text-[11px] leading-4 whitespace-pre-wrap break-all">{crash.reportJson}</pre>
          </>}
        </div>

        {status === "failed" && <p role="alert" className="text-xs text-destructive">The report couldn’t be sent. Check your connection and try again.</p>}

        <div className="flex items-center justify-end gap-2 pt-1">
          <button type="button" disabled={sending} onClick={decline} className={secondaryButton}>Don’t Send</button>
          <button type="submit" disabled={sending || emailInvalid} className={primaryButton}>
            {sending && <LoaderCircle className="w-3.5 h-3.5 animate-spin" />}
            {status === "failed" ? "Try Again" : "Send"}
          </button>
        </div>
      </form>}
    </dialog>
  )
}
