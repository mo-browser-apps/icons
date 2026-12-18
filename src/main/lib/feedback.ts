import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { app, BrowserWindow, ipc, session, systemSettings } from '@mobrowser/api';
import { FeedbackServiceDescriptor } from '../gen/ipc_service';

const feedbackEvents = ipc.registerService(FeedbackServiceDescriptor);

/*
 * Sends what the user wrote in the renderer's feedback form to Drover.
 *
 * Only what the user typed, the files they attached and the app/system/runtime fields below leave
 * the machine: no prompts, icons or API keys, no file paths (only an attached file's own name), no user or host
 * names, no hardware ids.
 */

const OS = { darwin: 'macos', win32: 'windows', linux: 'linux' } as const;
const ARCH = { x64: 'x64', arm64: 'arm64' } as const;

let osVersion: Promise<string | undefined> | undefined;

/**
 * The OS version, e.g. "15.5" on macOS, "10.0.26100" on Windows, the kernel release on Linux.
 * macOS reports its kernel (Darwin) version through Node, so ask `sw_vers` there instead.
 */
function readOsVersion(): Promise<string | undefined> {
  osVersion ??= (async () => {
    if (process.platform !== 'darwin') return os.release() || undefined;
    try {
      const { stdout } = await promisify(execFile)('/usr/bin/sw_vers', ['-productVersion'], { timeout: 2000 });
      return stdout.trim() || undefined;
    } catch {
      return undefined;
    }
  })();
  return osVersion;
}

/** The app version, system and runtime sent with every message. */
async function systemInfo() {
  return {
    version: app.version,
    system: {
      os: OS[process.platform as keyof typeof OS],
      arch: ARCH[process.arch as keyof typeof ARCH],
      version: await readOsVersion(),
      locale: systemSettings.languageCode || undefined,
    },
    runtime: { chromium: /Chrome\/([\d.]+)/.exec(session.userAgent)?.[1] },
  };
}

// Where this app's feedback goes. The key identifies the app and is not a secret.
const FEEDBACK_URL = 'https://ingest.appdrover.com/v1';
const FEEDBACK_KEY = '8e6eafa333bd66438221bacfd56efe34';

export type FeedbackCategory = 'bug' | 'feature' | 'question' | 'other';
const CATEGORIES: readonly string[] = ['bug', 'feature', 'question', 'other'] satisfies FeedbackCategory[];

export const MAX_TEXT_LENGTH = 5000;

/** A file the user attached. */
export interface Attachment {
  name: string;
  /** MIME type, such as image/png. */
  type: string;
  /** Backed by a plain ArrayBuffer, which fetch accepts as a request body. */
  data: Uint8Array<ArrayBuffer>;
}

/** Files a message can carry, each up to 20 MB. Check them in the form before sending. */
export const MAX_ATTACHMENTS = 10;
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;

export interface Feedback {
  /** Up to 5,000 characters. */
  text: string;
  category?: FeedbackCategory;
  /** Only what the user typed in the optional email field. */
  email?: string;
  /** The app's own fields as text values, up to 20. */
  data?: Record<string, string>;
  attachments?: Attachment[];
}

/** 'sent-without-files' when the message arrived but its files couldn't be attached. */
export type SendResult = 'sent' | 'sent-without-files' | 'failed';

interface Upload {
  uploadUrl: string;
  headers: Record<string, string>;
}

/** Sends one feedback message to Drover, then uploads its files, each once. */
export async function sendFeedback({
  text,
  category,
  email,
  data,
  attachments = [],
}: Feedback): Promise<SendResult> {
  let response: Response;
  try {
    response = await fetch(FEEDBACK_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'feedback',
        key: FEEDBACK_KEY,
        ...(await systemInfo()),
        text,
        category,
        email: email || undefined,
        data,
        attachments:
          attachments.length > 0
            ? attachments.map((file) => ({ name: file.name, size: file.data.byteLength, type: file.type }))
            : undefined,
      }),
    });
  } catch {
    return 'failed';
  }
  if (response.status !== 202) return 'failed';
  if (attachments.length === 0) return 'sent';
  try {
    const body = (await response.json()) as { attachments?: Upload[] | 'rejected' };
    if (!Array.isArray(body.attachments)) return 'sent-without-files';
    const uploads = body.attachments;
    const results = await Promise.all(
      attachments.map((file, i) =>
        fetch(uploads[i]!.uploadUrl, { method: 'PUT', headers: uploads[i]!.headers, body: file.data })
          .then((upload) => upload.ok)
          .catch(() => false),
      ),
    );
    return results.every(Boolean) ? 'sent' : 'sent-without-files';
  } catch {
    return 'sent-without-files';
  }
}

/** MIME types by extension for the files people usually attach; anything else is binary. */
const MIME_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.heic': 'image/heic',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.log': 'text/plain',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.zip': 'application/zip',
  '.mov': 'video/quicktime',
  '.mp4': 'video/mp4',
};

function mimeType(fileName: string): string {
  return MIME_TYPES[path.extname(fileName).toLowerCase()] ?? 'application/octet-stream';
}

/** Brings the window forward and opens its feedback form. */
export function openFeedback(win: BrowserWindow): void {
  if (win.isMinimized) win.restore();
  win.show();
  win.focus();
  feedbackEvents.OnOpen({});
}

/**
 * The feedback form's IPC. Picked files stay in the main process: the renderer gets an id, the
 * file's name and size, and sends the ids back with the message.
 */
export function registerFeedbackService(win: BrowserWindow): void {
  const picked = new Map<string, { path: string; name: string; type: string }>();

  ipc.registerService(FeedbackServiceDescriptor, {
    async PickAttachments() {
      const result = await app.showOpenDialog({
        parentWindow: win,
        title: 'Attach Files',
        buttonLabelOpen: 'Attach',
        selectionPolicy: 'files',
        features: { allowMultiple: true },
      });
      if (result.canceled) return { canceled: true, files: [] };
      const files = [];
      for (const filePath of result.paths) {
        try {
          const info = await stat(filePath);
          if (!info.isFile()) continue;
          const id = randomUUID();
          const name = path.basename(filePath);
          const type = mimeType(name);
          picked.set(id, { path: filePath, name, type });
          // The size as it is now; the form checks it against the limit before sending.
          files.push({ id, name, size: info.size, type });
        } catch {
          // Unreadable: leave it out.
        }
      }
      return { canceled: false, files };
    },

    async Send(request) {
      const text = request.text.trim();
      if (!text || text.length > MAX_TEXT_LENGTH) return { result: 'failed' };
      const ids = request.attachmentIds.slice(0, MAX_ATTACHMENTS);

      // Read the attached files. One that has gone or grown past the limit since it was picked is
      // left out, and the user hears that the files couldn't be attached.
      const attachments: Attachment[] = [];
      let missing = request.attachmentIds.length > ids.length;
      for (const id of ids) {
        const file = picked.get(id);
        try {
          if (!file) throw new Error('unknown attachment');
          const info = await stat(file.path);
          if (!info.isFile() || info.size === 0 || info.size > MAX_ATTACHMENT_BYTES) throw new Error('empty or too large');
          attachments.push({ name: file.name, type: file.type, data: new Uint8Array(await readFile(file.path)) });
        } catch {
          missing = true;
        }
      }

      const result = await sendFeedback({
        text,
        category: CATEGORIES.includes(request.category) ? (request.category as FeedbackCategory) : undefined,
        email: request.email.trim() || undefined,
        attachments,
      });
      if (result !== 'failed') for (const id of ids) picked.delete(id);
      return { result: result === 'sent' && missing ? 'sent-without-files' : result };
    },
  });
}
