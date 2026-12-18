import { useCallback, useEffect, useRef, useState } from "react"
import { History } from "lucide-react"
import { IconHistory } from "@/components/icon-history"
import type { GetIconHistoryResponse, IconFormat, ReferenceSupportResponse } from "@/gen/app"
import type { PendingCrashResponse } from "@/gen/crash_report"
import { MacOSIcon } from "@/components/macos-icon"
import { PromptInput, type PrimaryAction } from "@/components/prompt-input"
import { GenerationSettings } from "@/components/generation-settings"
import { ErrorModal, generationErrorSuggestsConnectionIssue } from "@/components/error-modal"
import { CrashReportModal } from "@/components/crash-report-modal"
import { FeedbackModal } from "@/components/feedback-modal"
import { SaveIconMenu } from "@/components/save-icon-menu"
import { SaveSuccessModal } from "@/components/save-success-modal"
import { SquircleClipDefs } from "@/components/squircle-clip-defs"
import { TitleBarStatus } from "@/components/title-bar-status"
import type { IconState } from "@/components/icon-types"
import { useIconPipeline } from "@/lib/icon-pipeline"
import { ipc } from "@/gen/ipc"
import { cn } from "@/lib/utils"

type ResumeAfterCancel = "idle" | "generated" | "refine"

export function AppContent() {
  const [iconState, setIconState] = useState<IconState>("idle")
  const [prompt, setPrompt] = useState("")
  const [attachment, setAttachment] = useState<string | null>(null)
  const [attachmentLoading, setAttachmentLoading] = useState(false)
  const [selectedVariant, setSelectedVariant] = useState<number | null>(null)
  const [baseIconSrc, setBaseIconSrc] = useState<string | null>(null)
  // Original artwork for model edits; baseIconSrc is the finished export PNG.
  const [rawBaseIconSrc, setRawBaseIconSrc] = useState<string | null>(null)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [errorTitle, setErrorTitle] = useState("Generation failed")
  const [saveSuccess, setSaveSuccess] = useState<{ folderPath: string; iconPath: string } | null>(
    null
  )
  const [feedbackOpen, setFeedbackOpen] = useState(false)
  const [crash, setCrash] = useState<PendingCrashResponse | null>(null)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [baseHistoryId, setBaseHistoryId] = useState("")
  const [removedIds, setRemovedIds] = useState<Set<string>>(new Set())
  const [savingExport, setSavingExport] = useState(false)
  const [connectionReady, setConnectionReady] = useState<boolean | null>(null)
  const [connectionRequest, setConnectionRequest] = useState(0)
  const [modelRequest, setModelRequest] = useState(0)
  const [settingsRevision, setSettingsRevision] = useState(0)
  const [support, setSupport] = useState<(ReferenceSupportResponse & { revision: number }) | null>(null)
  const settingsChanged = useCallback(() => setSettingsRevision(value => value + 1), [])
  const refining = !!rawBaseIconSrc
  const needsReferenceSupport = refining && !!attachment
  const referenceSupport = needsReferenceSupport
    ? support?.revision === settingsRevision ? support : { status: "checking", message: "Checking reference support…" }
    : null
  const referenceBlocked = !!referenceSupport && referenceSupport.status !== "supported"
  const resumeAfterCancelRef = useRef<ResumeAfterCancel>("idle")
  const unarchivedSelection = useRef<number | null>(null)

  const pipeline = useIconPipeline()

  // A crash in the last launch: ask whether to send its report.
  useEffect(() => {
    ipc.crashReport.Pending({}).then((pending) => { if (pending.found) setCrash(pending) }).catch(() => {})
  }, [])

  // Help ▸ Send Feedback…
  useEffect(() => {
    const subscription = ipc.feedback.OnOpen({}).subscribe({ next: () => setFeedbackOpen(true) })
    return () => subscription.unsubscribe()
  }, [])

  useEffect(() => {
    if (!needsReferenceSupport) { setSupport(null); return }
    let current = true
    ipc.app.GetReferenceSupport({}).then(response => {
      if (current) setSupport({ ...response, revision: settingsRevision })
    }).catch(() => {
      if (current) setSupport({ status: "error", message: "Couldn’t check reference support. Try again.", revision: settingsRevision })
    })
    return () => { current = false }
  }, [needsReferenceSupport, settingsRevision])

  useEffect(() => {
    const selected = unarchivedSelection.current
    if (selected !== null && pipeline.historyIds[selected]) {
      setBaseHistoryId(pipeline.historyIds[selected])
      unarchivedSelection.current = null
    }
  }, [pipeline.historyIds])

  // Sync iconState with pipeline status changes.
  useEffect(() => {
    if (pipeline.status === "done") {
      setSelectedVariant(null)
      const hasAny = pipeline.variants.some((v) => v !== null)
      setIconState(hasAny ? "generated" : "idle")
    } else if (pipeline.status === "error") {
      // Restore the icon display to what it was before generation started.
      setIconState(resumeAfterCancelRef.current)
      // Surface the error in a modal. Strip the "Error: " prefix added by the pipeline.
      const raw = pipeline.progress.label
      setErrorTitle("Generation failed")
      setErrorMessage(raw.startsWith("Error: ") ? raw.slice(7) : raw)
    }
  }, [pipeline.status]) // eslint-disable-line react-hooks/exhaustive-deps

  const startGeneration = () => {
    if (!prompt.trim() || iconState === "generating" || attachmentLoading || referenceBlocked || pipeline.historyError || savingExport) return
    if (!connectionReady) {
      setConnectionRequest((request) => request + 1)
      return
    }
    resumeAfterCancelRef.current =
      iconState === "refine" ? "refine" : iconState === "generated" ? "generated" : "idle"
    setIconState("generating")
    // Retain the same base and reference when regenerating a refinement batch.
    const referenceImage = rawBaseIconSrc ?? attachment
    pipeline.generate(prompt, referenceImage ?? undefined, refining && !removedIds.has(baseHistoryId) ? baseHistoryId : "",
      refining ? attachment ?? undefined : undefined)
  }

  const stopGeneration = () => {
    if (pipeline.status === "saving") return
    pipeline.cancel()
    setIconState(resumeAfterCancelRef.current)
  }

  const confirmSelectedVariant = () => {
    if (iconState !== "generated" || selectedVariant === null) return
    setBaseIconSrc(pipeline.variants[selectedVariant])
    setRawBaseIconSrc(pipeline.rawVariants[selectedVariant])
    setBaseHistoryId(pipeline.historyIds[selectedVariant] || "")
    unarchivedSelection.current = pipeline.historyIds[selectedVariant] ? null : selectedVariant
    setIconState("refine")
    setSelectedVariant(null)
    setPrompt("")
    setAttachment(null)
  }

  const continueFromHistory = (saved: GetIconHistoryResponse) => {
    if (!saved.entry) return
    setBaseIconSrc(saved.preparedPng)
    setRawBaseIconSrc(saved.rawPng)
    setBaseHistoryId(saved.entry.id)
    unarchivedSelection.current = null
    setIconState("refine")
    setSelectedVariant(null)
    setPrompt("")
    setAttachment(null)
    setHistoryOpen(false)
  }

  const saveIcon = async (format: IconFormat, historyId: string, preparedSrc?: string | null) => {
    if (savingExport) return
    setSavingExport(true)
    try {
      const imageData = historyId ? new Uint8Array() : new Uint8Array(await (await fetch(preparedSrc!)).arrayBuffer())
      const saved = await ipc.app.SaveIcon({ imageData, historyId, format })
      if (!saved.canceled && saved.iconPath) {
        setSaveSuccess({ folderPath: saved.savedPath, iconPath: saved.iconPath })
        if (saved.historyWarning) {
          setErrorTitle("History location wasn’t updated")
          setErrorMessage(saved.historyWarning)
        } else return saved.iconPath
      }
    } finally { setSavingExport(false) }
  }

  const handleSave = async (format: IconFormat) => {
    // Export exactly the prepared PNG shown in the preview, including alpha,
    // inset and shadow. No reliance on an OS-provided mask in Finder or DMG.
    const preparedSrc =
      iconState === "refine"
        ? baseIconSrc
        : selectedVariant !== null
          ? pipeline.variants[selectedVariant]
          : null
    if (!preparedSrc) return

    try {
      const id = iconState === "refine" ? baseHistoryId : pipeline.historyIds[selectedVariant!]
      await saveIcon(format, id && !removedIds.has(id) ? id : "", preparedSrc)
    } catch (error) {
      setErrorTitle("Icon couldn’t be saved")
      setErrorMessage(error instanceof Error ? error.message : "Try saving the icon again.")
    }
  }

  const inputPlaceholder =
    refining
      ? attachment ? "Use the reference’s colors and keep this icon’s shape…" : "Describe changes to your icon…"
      : "Describe your app icon…"

  const primaryAction: PrimaryAction =
    iconState === "generating"
      ? "stop"
      : iconState === "generated" && selectedVariant !== null
        ? "select"
        : iconState === "generated" && selectedVariant === null
          ? "refresh"
          : "submit"

  const primaryEnabled =
    iconState === "generating"
      ? true
      : primaryAction === "select"
        ? selectedVariant !== null
        : primaryAction === "refresh" || primaryAction === "submit"
          ? connectionReady !== null && prompt.trim().length > 0
          : false

  const onPrimary = () => {
    if (primaryAction === "stop") {
      stopGeneration()
      return
    }
    if (primaryAction === "select") {
      confirmSelectedVariant()
      return
    }
    startGeneration()
  }

  const canSave = iconState === "refine" && baseIconSrc != null

  const showStatus =
    (pipeline.status === "downloading" || pipeline.status === "saving") && pipeline.progress.label !== ""

  const isWindows = navigator.platform === "Win32"
  const saveMenu = (
    <SaveIconMenu
      label={savingExport ? "Saving…" : "Save"}
      disabled={!canSave || historyOpen || savingExport}
      onSave={handleSave}
      align={isWindows ? "start" : "end"}
      className={cn(
        "flex items-center gap-2 px-4 h-8 rounded-lg text-sm font-medium transition-all duration-200 non-draggable",
        canSave
          ? "bg-primary text-primary-foreground hover:bg-primary/90 active:scale-[0.97] shadow-md"
          : "bg-secondary/30 text-muted-foreground/40 cursor-not-allowed"
      )}
    />
  )

  return (
    <div className="dark flex flex-col h-screen bg-background text-foreground overflow-hidden">
      <SquircleClipDefs />

      {errorMessage && (
        <ErrorModal
          title={errorTitle}
          message={errorMessage}
          onClose={() => setErrorMessage(null)}
          onOpenSettings={
            generationErrorSuggestsConnectionIssue(errorMessage)
              ? () => {
                  setErrorMessage(null)
                  setConnectionRequest((request) => request + 1)
                }
              : undefined
          }
        />
      )}

      {feedbackOpen && <FeedbackModal onClose={() => setFeedbackOpen(false)} />}

      {crash && <CrashReportModal crash={crash} onClose={() => setCrash(null)} />}

      {saveSuccess && (
        <SaveSuccessModal
          folderPath={saveSuccess.folderPath}
          iconPath={saveSuccess.iconPath}
          onClose={() => setSaveSuccess(null)}
        />
      )}

      {/* Reserve the native window buttons' side and keep Save at the opposite edge. */}
      <header className={cn("draggable z-40 flex items-center gap-2", isWindows ? "pl-3 pr-24" : "flex-row-reverse pl-24 pr-3")}>
        <div className="flex shrink-0 items-center gap-2">
          {isWindows && saveMenu}
          <button type="button" aria-pressed={historyOpen} disabled={iconState === "generating" || !!pipeline.historyError || savingExport}
            onClick={() => setHistoryOpen(value => !value)}
            className={cn("flex items-center gap-2 px-3 h-8 rounded-lg text-xs font-medium non-draggable disabled:opacity-40", historyOpen ? "bg-secondary text-foreground" : "text-muted-foreground hover:bg-secondary/60 hover:text-foreground")}>
            <History className="w-3.5 h-3.5" />History
          </button>
          {!isWindows && saveMenu}
        </div>
        {showStatus && (
          <TitleBarStatus
            label={pipeline.progress.label}
            fraction={pipeline.progress.fraction}
            isError={pipeline.status === "error"}
          />
        )}
      </header>

      {pipeline.historyError && <div className="absolute top-14 left-4 right-4 z-40 rounded-lg bg-amber-950 text-amber-100 px-3 py-2 text-xs" role="alert">
        {pipeline.historyError} <button className="underline ml-1" onClick={() => void pipeline.retryHistory()} disabled={pipeline.retryingHistory}>{pipeline.retryingHistory ? "Saving…" : "Try again"}</button>
      </div>}

      {historyOpen && <IconHistory onClose={() => setHistoryOpen(false)} onContinue={continueFromHistory}
        onSave={(id, format) => saveIcon(format, id)} onRemoved={id => setRemovedIds(previous => new Set([...previous, id]))}
        revision={pipeline.historyRevision} />}

      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto" inert={historyOpen} style={{ visibility: historyOpen ? "hidden" : undefined }}>

      {/* Make room for the attachment and its compatibility feedback. */}
      <div className={cn("flex flex-1 items-center justify-center px-10 pb-4", attachment ? "min-h-[184px] pt-6" : "min-h-[208px] pt-12", iconState === "generating" && (attachment ? "min-h-[280px]" : "min-h-[304px]"))}>
        <MacOSIcon
          state={iconState}
          selected={selectedVariant}
          onSelect={setSelectedVariant}
          variants={pipeline.variants}
          baseIconSrc={baseIconSrc}
        />
      </div>

      {/* Bottom area — input, pushed to the bottom. */}
      <div className="flex shrink-0 flex-col items-center justify-end gap-6 px-4 pb-4">
        <PromptInput
          value={prompt}
          onChange={setPrompt}
          primaryAction={primaryAction}
          onPrimary={onPrimary}
          primaryEnabled={primaryEnabled && !attachmentLoading && (!referenceBlocked || primaryAction === "select" || primaryAction === "stop") && pipeline.status !== "saving" && !savingExport && (!pipeline.historyError || primaryAction === "select")}
          onRegenerate={primaryAction === "select" ? startGeneration : undefined}
          regenerateEnabled={prompt.trim().length > 0 && !attachmentLoading && !referenceBlocked && !pipeline.historyError && !savingExport}
          inputDisabled={iconState === "generating" || historyOpen}
          refining={refining}
          referenceSupport={referenceSupport}
          onChooseModel={() => setModelRequest(value => value + 1)}
          onRetrySupport={settingsChanged}
          placeholder={inputPlaceholder}
          attachment={attachment}
          onAttachmentChange={setAttachment}
          onAttachmentLoadingChange={setAttachmentLoading}
          settingsControl={<GenerationSettings
            disabled={iconState === "generating"}
            connectionRequest={connectionRequest}
            modelRequest={modelRequest}
            requiresExtraReference={needsReferenceSupport}
            onSettingsChange={settingsChanged}
            onReadyChange={setConnectionReady}
          />}
        />
      </div>
      </div>
    </div>
  )
}
