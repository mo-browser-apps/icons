import { useEffect, useId, useRef, useState, type FormEvent } from "react"
import { LoaderCircle, Paperclip, X } from "lucide-react"
import { Input } from "@/components/ui/input"
import { ipc } from "@/gen/ipc"
import type { FeedbackAttachment } from "@/gen/feedback"
import { cn, EMAIL } from "@/lib/utils"

// The main process enforces the same limits (src/main/lib/feedback.ts).
const MAX_TEXT_LENGTH = 5000
const MAX_ATTACHMENTS = 10
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024

const categories = [
  ["bug", "Bug"],
  ["feature", "Feature"],
  ["question", "Question"],
  ["other", "Other"],
] as const

type Status = "editing" | "sending" | "failed" | "sent" | "sent-without-files"

function formatSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** Why the attached files can't be sent, or an empty string. */
function attachmentProblem(files: FeedbackAttachment[]) {
  const tooLarge = files.filter((file) => file.size > MAX_ATTACHMENT_BYTES)
  if (tooLarge.length === 1) return `“${tooLarge[0].name}” is larger than 20 MB. Remove it to send.`
  if (tooLarge.length > 1) return `${tooLarge.length} files are larger than 20 MB. Remove them to send.`
  const empty = files.filter((file) => file.size === 0)
  if (empty.length === 1) return `“${empty[0].name}” is empty. Remove it to send.`
  if (empty.length > 1) return `${empty.length} files are empty. Remove them to send.`
  const extra = files.length - MAX_ATTACHMENTS
  return extra > 0 ? `You can attach up to ${MAX_ATTACHMENTS} files. Remove ${extra} to send.` : ""
}

const primaryButton = "flex items-center gap-1.5 h-8 px-4 rounded-lg text-xs font-medium bg-primary text-primary-foreground hover:bg-primary/90 transition-colors disabled:opacity-50"
const secondaryButton = "flex items-center gap-1.5 h-8 px-3 rounded-lg text-xs font-medium bg-secondary/60 text-muted-foreground hover:text-foreground hover:bg-secondary transition-colors disabled:opacity-50"

export function FeedbackModal({ onClose }: { onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const id = useId()
  const [text, setText] = useState("")
  const [category, setCategory] = useState("")
  const [email, setEmail] = useState("")
  const [emailLeft, setEmailLeft] = useState(false)
  const [files, setFiles] = useState<FeedbackAttachment[]>([])
  const [pickFailed, setPickFailed] = useState(false)
  const [status, setStatus] = useState<Status>("editing")
  const sending = status === "sending"
  const sent = status === "sent" || status === "sent-without-files"
  const problem = attachmentProblem(files)
  const emailInvalid = !!email.trim() && !EMAIL.test(email.trim())
  const canSend = !!text.trim() && !problem && !emailInvalid && !sending

  // A native modal dialog, so it also opens above the generation settings dialog.
  useEffect(() => {
    const element = dialog.current
    element?.showModal()
    return () => element?.close()
  }, [])

  const attach = async () => {
    setPickFailed(false)
    try {
      const picked = await ipc.feedback.PickAttachments({})
      setFiles((current) => [...current, ...picked.files])
    } catch {
      setPickFailed(true)
    }
  }

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setEmailLeft(true)
    if (!canSend) return
    setStatus("sending")
    try {
      const { result } = await ipc.feedback.Send({
        text: text.trim(),
        category,
        email: email.trim(),
        attachmentIds: files.map((file) => file.id),
      })
      setStatus(result === "sent" || result === "sent-without-files" ? result : "failed")
    } catch {
      setStatus("failed")
    }
  }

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
      <div className="flex items-center justify-between gap-3 px-5 pt-4">
        <h2 id={`${id}-title`} className="text-base font-medium">{sent ? "Thanks for your feedback!" : "Send Feedback"}</h2>
        <button type="button" onClick={onClose} disabled={sending} aria-label="Close feedback" className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg hover:bg-secondary disabled:opacity-50">
          <X className="w-4 h-4" />
        </button>
      </div>

      {sent ? <div className="px-5 pb-5">
        <p role="status" className="mt-1 text-xs text-muted-foreground">
          {status === "sent" ? "Your message was sent." : "Feedback sent. Files couldn’t be attached."}
        </p>
        <div className="mt-5 flex justify-end">
          <button type="button" autoFocus onClick={onClose} className={primaryButton}>Done</button>
        </div>
      </div> : <form onSubmit={(event) => void submit(event)} className="space-y-3 px-5 pt-2 pb-4">
        <div role="group" aria-label="Category" className="flex gap-1 rounded-lg bg-secondary/40 p-1">
          {categories.map(([value, label]) => (
            <button key={value} type="button" aria-pressed={category === value} disabled={sending}
              onClick={() => setCategory((current) => current === value ? "" : value)}
              className={cn("h-7 flex-1 rounded-md text-xs transition-colors", category === value ? "bg-secondary text-foreground" : "text-muted-foreground hover:text-foreground")}>
              {label}
            </button>
          ))}
        </div>

        <div className="space-y-1.5">
          <label htmlFor={`${id}-text`} className="text-xs font-medium">Message</label>
          <textarea id={`${id}-text`} autoFocus required rows={4} maxLength={MAX_TEXT_LENGTH} value={text} disabled={sending}
            placeholder="What happened, or what would you like to change?"
            onChange={(event) => setText(event.target.value)}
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

        {files.length > 0 && <ul aria-label="Attached files" className="space-y-1">
          {files.map((file) => (
            <li key={file.id} className="flex items-center gap-2 rounded-lg bg-secondary/40 py-1 pl-3 pr-1 text-xs">
              <span className="min-w-0 flex-1 truncate">{file.name}</span>
              <span className={cn("shrink-0", file.size > MAX_ATTACHMENT_BYTES ? "text-destructive" : "text-muted-foreground")}>{formatSize(file.size)}</span>
              <button type="button" disabled={sending} aria-label={`Remove ${file.name}`}
                onClick={() => setFiles((current) => current.filter((other) => other.id !== file.id))}
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-secondary hover:text-foreground">
                <X className="w-3.5 h-3.5" />
              </button>
            </li>
          ))}
        </ul>}
        {(problem || pickFailed) && <p role="alert" className="text-xs text-destructive">{problem || "Couldn’t attach the files."}</p>}
        {status === "failed" && <p role="alert" className="text-xs text-destructive">Couldn’t send your feedback. Check your connection and try again.</p>}

        <div className="flex items-center gap-2 pt-1">
          <button type="button" disabled={sending} onClick={() => void attach()} title={`Up to ${MAX_ATTACHMENTS} files, 20 MB each`} className={cn(secondaryButton, "mr-auto")}>
            <Paperclip className="w-3.5 h-3.5" />Attach Files…
          </button>
          <button type="button" disabled={sending} onClick={onClose} className={secondaryButton}>Cancel</button>
          <button type="submit" disabled={!canSend} className={primaryButton}>
            {sending && <LoaderCircle className="w-3.5 h-3.5 animate-spin" />}
            {status === "failed" ? "Try Again" : "Send"}
          </button>
        </div>
      </form>}
    </dialog>
  )
}
