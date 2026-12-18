import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { app, BrowserWindow, ipc, session, systemSettings } from '@mobrowser/api';
import { CrashReportServiceDescriptor } from '../gen/ipc_service';

const OS = { darwin: 'macos', win32: 'windows', linux: 'linux' } as const;
const ARCH = { x64: 'x64', arm64: 'arm64' } as const;

/** The app version, system and runtime sent with every message. */
function systemInfo() {
  return {
    version: app.version,
    system: {
      os: OS[process.platform as keyof typeof OS],
      arch: ARCH[process.arch as keyof typeof ARCH],
      locale: systemSettings.languageCode,
    },
    runtime: { chromium: /Chrome\/([\d.]+)/.exec(session.userAgent)?.[1] },
  };
}

// Where this app's crash reports go. The key identifies the app and is not a secret.
const CRASH_URL = 'https://ingest.appdrover.com/v1';
const CRASH_KEY = '8e6eafa333bd66438221bacfd56efe34';

/** Exactly what is sent about a crash, besides what the user adds. */
export interface CrashReport {
  /** The app version that crashed. */
  version: string;
  system: Record<string, string | undefined>;
  runtime: Record<string, string | undefined>;
  error: { name: string; message: string; stack?: string };
  crashedAt: string;
}

/** A crash from an earlier launch, and the files the user can add to its report. */
export interface PendingCrash {
  report: CrashReport;
  hasLog: boolean;
  hasDump: boolean;
}

/** What the user chose in the dialog. */
export interface CrashAnswer {
  /** Up to 1,000 characters. */
  comment?: string;
  email?: string;
  includeLog?: boolean;
  includeDump?: boolean;
}

/**
 * 'sent-without-files' when the report arrived but its files couldn't be attached. 'refused' reports are
 * dropped; after 'failed', such as without a network, the next launch asks again.
 */
export type SendResult = 'sent' | 'sent-without-files' | 'refused' | 'failed';

interface Attachment {
  name: string;
  type: string;
  data: Uint8Array<ArrayBuffer>;
}

interface Upload {
  uploadUrl: string;
  headers: Record<string, string>;
}

const MAX_BODY_BYTES = 16 * 1024;
/** The addresses Drover takes. */
const EMAIL =
  /^(?!\.)(?!.*\.\.)(?=.{1,254}$)[A-Za-z0-9_'+\-.]*[A-Za-z0-9_+-]@([A-Za-z0-9][A-Za-z0-9-]*\.)+[A-Za-z]{2,}$/;

/** Replaces the home folder and the user name, which say who the person is. */
function redact(text: string, home: string): string {
  const user = home.split(/[\\/]/).filter(Boolean).pop();
  if (!user) return text;
  let result = text.replaceAll(home, '~');
  // Encoded too, as in file URLs.
  for (const name of new Set([user, encodeURI(user)])) {
    const escaped = name.replace(/[.*+?^$()|[\]\\{}]/g, '\\$&');
    result = result.replace(new RegExp('(^|\\W)' + escaped + '(?=\\W|$)', 'gi'), '$1<user>');
  }
  return result;
}

/**
 * The same crash in the same version, so one person sends it once. Undefined for a crash without a stack,
 * such as a renderer's or a native one, as nothing tells it from another.
 */
function signature({ version, error }: CrashReport): string | undefined {
  const frame = error.stack?.split('\n').find((line) => /^\s+at /.test(line));
  return frame && [version, error.name, frame.trim()].join('|');
}

async function postReport(
  { error, ...report }: CrashReport,
  { comment, email }: CrashAnswer,
  attachments: Attachment[],
): Promise<SendResult> {
  let stack = error.stack;
  const body = () =>
    JSON.stringify({
      type: 'crash',
      key: CRASH_KEY,
      ...report,
      error: { ...error, stack: stack || undefined },
      comment: comment?.trim().slice(0, 1000) || undefined,
      // A mistyped address would have the whole report refused.
      email: email && EMAIL.test(email.trim()) ? email.trim() : undefined,
      attachments:
        attachments.length > 0
          ? attachments.map((file) => ({ name: file.name, size: file.data.byteLength, type: file.type }))
          : undefined,
    });
  // The end of a long stack matters least.
  while (stack && new TextEncoder().encode(body()).length > MAX_BODY_BYTES) stack = stack.slice(0, -500);
  // AbortSignal.timeout is missing in older web views.
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 30_000);
  let response: Response;
  try {
    response = await fetch(CRASH_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: body(),
      signal: abort.signal,
    });
  } catch {
    return 'failed';
  } finally {
    clearTimeout(timer);
  }
  if (response.status >= 400 && response.status < 500 && response.status !== 429) return 'refused';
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

/** The app's own log file, if it writes one. It can then be added to a report. */
const logFile = (): string | undefined => undefined;

const MAX_LOG_BYTES = 1024 * 1024;
const MAX_DUMP_BYTES = 20 * 1024 * 1024;
/** A dump written this close to a report is of the same crash. */
const SAME_CRASH_MS = 10_000;

const folder = () => join(app.getPath('userData'), 'crash-reports');
const reportFile = () => join(folder(), 'report.json');
const stateFile = () => join(folder(), 'state.json');

/** The version that ran last, the time before which dumps are done with, and the crashes already sent. */
interface State {
  version: string;
  since: number;
  sent: string[];
}

const launchedAt = Date.now();
let state: State;
let pending: { report: CrashReport; dump?: string } | undefined;

function read<T>(file: string): T | undefined {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

function write(file: string, value: unknown): void {
  try {
    writeFileSync(file, JSON.stringify(value));
  } catch {
    // Such as a full disk. The app goes on without it.
  }
}

/** What was thrown may not be an error, and then it has no stack. */
const toError = (thrown: unknown): { name: string; message: string; stack?: string } =>
  thrown instanceof Error ? thrown : { name: 'Error', message: String(thrown) };

/** Saves a crash for the next launch. Only the newest is kept. */
function saveCrash(error: { name: string; message: string; stack?: string }): void {
  try {
    const report: CrashReport = {
      ...systemInfo(),
      error: {
        name: error.name.slice(0, 200) || 'Error',
        message: redact(error.message, homedir()).slice(0, 1000),
        stack: error.stack && redact(error.stack, homedir()).slice(0, 6000),
      },
      crashedAt: new Date().toISOString(),
    };
    write(reportFile(), report);
  } catch {
    // Nothing more can be done while crashing.
  }
}

/** Crash dumps of earlier launches, newest first. */
function dumps(): { path: string; time: number; size: number }[] {
  const root = join(app.getPath('userData'), 'Crashpad');
  if (!existsSync(root)) return [];
  return readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter((name) => name.endsWith('.dmp'))
    .map((name) => {
      const path = join(root, name);
      const { mtimeMs, size } = statSync(path);
      return { path, time: mtimeMs, size };
    })
    .filter(({ time }) => time > state.since && time < launchedAt)
    .sort((a, b) => b.time - a.time);
}

/** Deletes what is saved about crashes of earlier launches, but not one of this launch. */
function forget(): void {
  try {
    const saved = read<CrashReport>(reportFile());
    if (saved && Date.parse(saved.crashedAt) < launchedAt) rmSync(reportFile(), { force: true });
    for (const dump of dumps()) rmSync(dump.path, { force: true });
  } catch {
    // Such as a file another process holds.
  }
  // A dump that couldn't be deleted isn't asked about again.
  state.since = launchedAt;
  write(stateFile(), state);
}

/** Finds the crash of an earlier launch, if there is one to ask about. */
function findCrash(): void {
  mkdirSync(folder(), { recursive: true });
  const { version, system, runtime } = systemInfo();
  state = read<State>(stateFile()) ?? { version, since: launchedAt, sent: [] };
  let report = read<CrashReport>(reportFile());
  const found = dumps();
  const [newest] = found;
  // A crash in native code leaves only a dump.
  if (newest && (!report || newest.time > Date.parse(report.crashedAt) + SAME_CRASH_MS)) {
    report = {
      version: state.version,
      system,
      runtime,
      error: { name: 'Native crash', message: '' },
      crashedAt: new Date(newest.time).toISOString(),
    };
    write(reportFile(), report);
  }
  state.version = version;
  write(stateFile(), state);
  if (!report) return;
  const same = signature(report);
  if (same && state.sent.includes(same)) return forget();
  const crashedAt = Date.parse(report.crashedAt);
  const dump = found.find(({ time }) => Math.abs(time - crashedAt) <= SAME_CRASH_MS);
  const sendable = dump && dump.size > 0 && dump.size <= MAX_DUMP_BYTES;
  pending = { report, dump: sendable ? dump.path : undefined };
}

/** Starts saving crashes. Call it once, before anything else in the main process. */
export function startCrashReports(): void {
  // First, as MōBrowser's own listener ends the app.
  process.prependListener('unhandledRejection', (reason) => saveCrash(toError(reason)));
  process.on('uncaughtException', (thrown: unknown) => {
    console.error(thrown);
    saveCrash(toError(thrown));
    process.exit(1);
  });
  try {
    findCrash();
  } catch (error) {
    // Crash reports must never keep the app from starting.
    console.error(error);
  }
}

/** The crash to ask the user about, if the app crashed in an earlier launch. */
export function pendingCrash(): PendingCrash | undefined {
  if (!pending) return undefined;
  const log = logFile();
  return {
    report: pending.report,
    hasLog: log !== undefined && existsSync(log),
    hasDump: pending.dump !== undefined,
  };
}

/** Sends the pending crash with what the user added. */
export async function sendCrash(answer: CrashAnswer): Promise<SendResult> {
  const crash = pending;
  if (!crash) return 'refused';
  // A second click must not send it twice.
  pending = undefined;
  const attachments: Attachment[] = [];
  const log = answer.includeLog ? logFile() : undefined;
  try {
    if (log) {
      const whole = await readFile(log);
      const tail = whole.subarray(-MAX_LOG_BYTES).toString('utf8');
      // A line cut in two could keep part of a name.
      const lines = whole.length > MAX_LOG_BYTES ? tail.slice(tail.indexOf('\n') + 1) : tail;
      const data = new TextEncoder().encode(redact(lines, homedir()));
      if (data.byteLength > 0) attachments.push({ name: 'app.log', type: 'text/plain', data });
    }
    if (answer.includeDump && crash.dump) {
      const data = new Uint8Array(await readFile(crash.dump));
      attachments.push({ name: 'crash.dmp', type: 'application/octet-stream', data });
    }
  } catch {
    // The report matters more than a file that can't be read.
  }
  const result = await postReport(crash.report, answer, attachments);
  if (result === 'failed') {
    pending = crash;
    return result;
  }
  forget();
  const same = signature(crash.report);
  if (same && result !== 'refused') {
    state.sent.push(same);
    write(stateFile(), state);
  }
  return result;
}

/** Deletes the pending crash, as the user chose not to send it. */
export function declineCrash(): void {
  pending = undefined;
  forget();
}

/** The crash dialog's IPC. Only the main window's own page gets answers. */
export function registerCrashReportService(win: BrowserWindow): void {
  const fromWindow = (browser: unknown) => {
    if (browser !== win.browser) throw new Error('Crash reports answer only the main window.');
  };
  ipc.registerService(CrashReportServiceDescriptor, {
    async Pending(_request, ctx) {
      fromWindow(ctx.browser);
      const crash = pendingCrash();
      return {
        found: crash !== undefined,
        reportJson: crash ? JSON.stringify(crash.report, null, 2) : '',
        hasLog: crash?.hasLog ?? false,
        hasDump: crash?.hasDump ?? false,
      };
    },
    async Send(request, ctx) {
      fromWindow(ctx.browser);
      const comment = typeof request.comment === 'string' ? request.comment.trim().slice(0, 1000) : '';
      const email = typeof request.email === 'string' ? request.email.trim() : '';
      const result = await sendCrash({
        comment: comment || undefined,
        email: email || undefined,
        includeLog: request.includeLog === true,
        includeDump: request.includeDump === true,
      });
      return { result };
    },
    async Decline(_request, ctx) {
      fromWindow(ctx.browser);
      declineCrash();
      return {};
    },
  });
}
