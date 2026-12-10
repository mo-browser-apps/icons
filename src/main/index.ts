import './sentry';
import { app, BrowserWindow, workspace, ipc, Menu, MenuItem, MenuWithRole, Theme } from '@mobrowser/api';
import { exec } from 'node:child_process';
import { preserveSmallIconAlpha } from './lib/icns-alpha';
import { IconHistoryStore } from './lib/icon-history';
import { registerIconPreview } from './lib/icon-preview';
import { openFeedback, registerFeedbackService } from './lib/feedback';
import { checkForUpdates } from './lib/updates';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import {
  GenerateIconRequest,
  GenerateIconResponse,
  CancelGenerationRequest,
  SetGenerationConnectionRequest,
  GetGenerationSettingsRequest,
  SetGenerationSettingsRequest,
  GetOpenAIApiKeyStatusRequest,
  GetOpenAIApiKeyStatusResponse,
  GetStoredOpenAIApiKeyRequest,
  GetStoredOpenAIApiKeyResponse,
  OpenExternalUrlRequest,
  PickReferenceImageRequest,
  PickReferenceImageResponse,
  SaveIconRequest,
  SaveIconResponse,
  SetOpenAIApiKeyRequest,
  SetOpenAIApiKeyResponse,
  SetThemeRequest,
  SetUnsavedIconStateRequest,
  ShowPathInFinderRequest,
} from './gen/app';
import { AppServiceDescriptor } from './gen/ipc_service';
import { buildPrompt } from './lib/prompt-builder';
import { getProvider, resolveProviderName } from './lib/image-provider';
import { saveImageSettings } from './lib/generation-settings';
import { removeStoredApiKey, saveValidatedApiKey } from './lib/api-key-settings';
import { readGenerationSettings } from './lib/read-generation-settings';
import { getReferenceSupport } from './lib/reference-support';
import { setGenerationConnection } from './lib/set-generation-connection';
import { getCodexStatus, startCodexLogin, cancelCodexLogin, setCodexAppPath } from './lib/codex-account';
import { getCodexAppPath } from './lib/codex-location';
import { closeCodexSessions } from './lib/codex-client';
import { saveCodexModel } from './lib/codex-models';
import {
  getResolvedApiKey,
  getStoredApiProvider,
  hasApiKeyInPrefs,
} from './lib/openai-api-key';

// ---------------------------------------------------------------------------
// Icon resize constants
// ---------------------------------------------------------------------------

// The 10 required macOS icon sizes: [filename, pixel dimension].
const ICON_SIZES: [string, number][] = [
  ['icon_16x16.png',      16],
  ['icon_16x16@2x.png',   32],
  ['icon_32x32.png',      32],
  ['icon_32x32@2x.png',   64],
  ['icon_128x128.png',   128],
  ['icon_128x128@2x.png', 256],
  ['icon_256x256.png',   256],
  ['icon_256x256@2x.png', 512],
  ['icon_512x512.png',   512],
  ['icon_512x512@2x.png', 1024],
];

const GITHUB_REPOSITORY_URL = 'https://github.com/mo-browser-apps/icons';

function run(cmd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    exec(cmd, (err) => (err ? reject(err) : resolve()));
  });
}

/** Normalize save dialog output to .icns path and companion .iconset directory. */
function resolveSaveTargets(pickedPath: string): {
  parentDir: string;
  icnsPath: string;
  iconsetDir: string;
  baseName: string;
} {
  const resolved = path.resolve(pickedPath);
  const parentDir = path.dirname(resolved);
  let base = path.basename(resolved);
  const ext = path.extname(base);
  if (ext.toLowerCase() === '.icns') {
    base = path.basename(base, ext);
  }
  if (!base || base === '.' || base === '..') {
    base = 'App';
  }
  const icnsPath = path.join(parentDir, `${base}.icns`);
  const iconsetDir = path.join(parentDir, `${base}.iconset`);
  return { parentDir, icnsPath, iconsetDir, baseName: base };
}

async function icnsOutputsExist(icnsPath: string, iconsetDir: string): Promise<boolean> {
  try {
    await fs.access(icnsPath);
    return true;
  } catch {
    /* not found. */
  }
  try {
    const st = await fs.stat(iconsetDir);
    return st.isDirectory();
  } catch {
    return false;
  }
}

async function removeIcnsOutputs(icnsPath: string, iconsetDir: string): Promise<void> {
  await fs.rm(iconsetDir, { recursive: true, force: true });
  await fs.unlink(icnsPath).catch(() => {});
}

/** Resize the finished preview PNG, preserving its transparent margins and shadow. */
async function buildIcnsAt(imageData: Buffer, iconsetDir: string, icnsPath: string): Promise<void> {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'moicons-'));
  const srcPng = path.join(tmp, 'icon_1024.png');
  await fs.writeFile(srcPng, Buffer.from(imageData));
  try {
    await fs.mkdir(iconsetDir, { recursive: true });
    for (const [name, size] of ICON_SIZES) {
      await run(
        `sips -z ${size} ${size} "${srcPng}" --out "${path.join(iconsetDir, name)}"`,
      );
    }
    await run(`iconutil -c icns "${iconsetDir}" --output "${icnsPath}"`);
    const [icns, png16, png32] = await Promise.all([
      fs.readFile(icnsPath),
      fs.readFile(path.join(iconsetDir, 'icon_16x16.png')),
      fs.readFile(path.join(iconsetDir, 'icon_32x32.png')),
    ]);
    await fs.writeFile(icnsPath, preserveSmallIconAlpha(icns, png16, png32));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
}

async function showAboutDialog() {
  const result = await app.showMessageDialog({
    parentWindow: win,
    type: 'info',
    message: `${app.name} ${app.version}`,
    informativeText: `${app.description}\n\nPowered by MōBrowser framework.\n\n${app.copyright}`,
    buttons: [
      { label: 'Close', type: 'primary' },
      { label: 'Open GitHub Repository...', type: 'secondary' },
    ],
  });
  if (result.button.type === 'secondary') {
    workspace.openUrl(GITHUB_REPOSITORY_URL);
  }
}

// Set the theme to dark by default.
app.setTheme('dark');

// ---------------------------------------------------------------------------
// Main App Menu
// ---------------------------------------------------------------------------

const macAppMenu = new MenuWithRole({
  role: 'macAppMenu',
  items: [
    new MenuItem({
      id: 'about',
      label: 'About ' + app.name,
      action: (_item: MenuItem) => {
        showAboutDialog();
      }
    }),
    // MōBrowser leaves this item out of builds without an update server.
    'checkForUpdates',
    'separator',
    'macHideApp',
    'macHideOthers',
    'macShowAll',
    'separator',
    'quit',
  ]
})

const fileMenu = new MenuWithRole({
  role: 'fileMenu',
  items: [
    'closeWindow',
  ]
})

const editMenu = new MenuWithRole({
  role: 'editMenu',
  items: [
    'undo',
    'redo',
    'separator',
    'cut',
    'copy',
    'paste',
    'pasteAndMatchStyle',
    'delete',
    'selectAll',
  ]
})

const viewMenu = new Menu({
  label: 'View',
  items: [
    new MenuItem({ id: 'actualSize', label: 'Actual Size', shortcut: 'CommandOrControl+0', action: () => {
      if (!iconPreview.zoom('actual')) win.browser.zoom.reset();
    } }),
    new MenuItem({ id: 'zoomIn', label: 'Zoom In', shortcut: 'CommandOrControl+Plus', action: () => {
      if (!iconPreview.zoom('in')) win.browser.zoom.in();
    } }),
    new MenuItem({ id: 'zoomOut', label: 'Zoom Out', shortcut: 'CommandOrControl+-', action: () => {
      if (!iconPreview.zoom('out')) win.browser.zoom.out();
    } }),
    new MenuItem({ id: 'fitPreview', label: 'Fit Icon Preview', shortcut: 'CommandOrControl+9', action: () => {
      iconPreview.zoom('fit');
    } }),
    'separator',
    'fullScreen',
  ]
})

const windowMenu = new MenuWithRole({
  role: 'windowMenu',
  items: [
    'minimizeWindow',
  ]
})

const helpMenu = new MenuWithRole({
  role: 'helpMenu',
  items: [
    new MenuItem({
      id: 'sendFeedback',
      label: 'Send Feedback…',
      action: (_item: MenuItem) => {
        openFeedback(win);
      }
    }),
    new MenuItem({
      id: 'openGitHub',
      label: 'Open GitHub Repository...',
      action: (_item: MenuItem) => {
        workspace.openUrl(GITHUB_REPOSITORY_URL);
      }
    }),
  ]
})

const appMenu = new Menu({
  items: [
    macAppMenu,
    fileMenu,
    editMenu,
    viewMenu,
    windowMenu,
    helpMenu,
  ]
})
app.setMenu(appMenu)

// ---------------------------------------------------------------------------
// Window
// ---------------------------------------------------------------------------

let hasUnsavedIcon = false;
let historyStore: IconHistoryStore | undefined;
function iconHistory() {
  const dataDirectory = app.getPath('userData');
  if (!dataDirectory) throw new Error('The application data folder is unavailable.');
  return historyStore ??= new IconHistoryStore(path.join(dataDirectory, 'icon-history'));
}
const generations = new Map<string, AbortController>();

async function closeGenerationSessions() {
  for (const controller of generations.values()) controller.abort();
  await cancelCodexLogin();
  await closeCodexSessions();
}

// Create the main app window.
const win = new BrowserWindow({
  url: app.url,
  size: { width: 550, height: 520 },
  resizable: false,
  windowTitleVisible: false,
  windowTitlebarVisible: false,
  windowButtonPosition: { x: 20, y: 20 },
  windowButtonVisible: {
    maximize: false,
    zoom: false,
  }
});
win.centerWindow();
win.show();
const iconPreview = registerIconPreview(win);
registerFeedbackService(win);
void checkForUpdates(win);

win.handle('close', async () => {
  if (!hasUnsavedIcon) {
    await closeGenerationSessions();
    return 'close';
  }
  const result = await app.showMessageDialog({
    parentWindow: win,
    type: 'warning',
    title: 'Quit without saving?',
    message:
      'Some generated icons have not been kept in History. If you quit now, those variants will be lost.',
    buttons: [
      { label: 'Cancel', type: 'secondary' },
      { label: 'Quit Anyway', type: 'primary' },
    ],
  });
  if (result.button.type === 'primary') {
    await closeGenerationSessions();
    return 'close';
  }
  return 'cancel';
});

// ---------------------------------------------------------------------------
// IPC service
// ---------------------------------------------------------------------------

ipc.registerService(AppServiceDescriptor, {
  async RecordIconHistory(request) {
    const entries = await iconHistory().record(request);
    hasUnsavedIcon = false;
    return { entries, hasMore: false, warning: '' };
  },
  async ListIconHistory(request) {
    return iconHistory().list(request.offset);
  },
  async GetIconHistory(request) {
    return iconHistory().get(request.id);
  },
  async RemoveIconHistory(request) {
    await iconHistory().remove(request.id);
    return {};
  },
  async RevealIconHistoryExport(request) {
    const { entry } = await iconHistory().get(request.id);
    if (!entry.exportPath) throw new Error('This icon has not been exported yet. Choose Save as… first.');
    try { await fs.access(entry.exportPath); }
    catch { throw new Error('The exported file was moved or deleted. You can save another copy from History.'); }
    workspace.showPath(entry.exportPath);
    return {};
  },
  async GetApplicationMetadata() {
    return {
      name: app.name,
      version: app.version,
    };
  },

  async SetTheme(request: SetThemeRequest) {
    app.setTheme(request.theme as Theme);
    return {};
  },

  async SetUnsavedIconState(request: SetUnsavedIconStateRequest) {
    hasUnsavedIcon = request.unsaved;
    return {};
  },

  async SaveIcon(request: SaveIconRequest): Promise<SaveIconResponse> {
    const stored = request.historyId ? await iconHistory().get(request.historyId) : null;
    const imageData = stored ? Buffer.from(stored.preparedPng.split(',')[1], 'base64') : request.imageData;
    const savedResult = async (savedPath: string, icnsPath: string): Promise<SaveIconResponse> => {
      let historyWarning = '';
      if (request.historyId) {
        try { await iconHistory().setExportPath(request.historyId, icnsPath); }
        catch { historyWarning = 'Your icon was exported, but its location could not be remembered in History.'; }
      }
      return { savedPath, icnsPath, canceled: false, historyWarning };
    };
    let saveDialogDefault = path.join(app.getPath('userHome'), 'Desktop', 'app.icns');
    if (stored?.entry.exportPath) saveDialogDefault = stored.entry.exportPath;

    for (;;) {
      const pick = await app.showSaveDialog({
        parentWindow: win,
        title: 'Save icon',
        buttonLabelSave: 'Save',
        defaultPath: saveDialogDefault,
        filters: [{ name: 'macOS icon', extensions: ['icns'] }],
        features: { canCreateDirectories: true },
      });

      if (pick.canceled || !pick.path) {
        return { savedPath: '', canceled: true, icnsPath: '', historyWarning: '' };
      }

      const { parentDir, icnsPath, iconsetDir } = resolveSaveTargets(pick.path);

      if (await icnsOutputsExist(icnsPath, iconsetDir)) {
        const names = `${path.basename(icnsPath)}\n${path.basename(iconsetDir)}`;
        const confirm = await app.showMessageDialog({
          parentWindow: win,
          type: 'warning',
          title: 'Already exists',
          message:
            `A file or folder with this name is already in the destination folder:\n\n${names}\n\n` +
            'Replace them, or choose another name or folder.',
          buttons: [
            { label: 'Cancel', type: 'secondary' },
            { label: 'Choose Different…', type: 'regular' },
            { label: 'Replace', type: 'primary' },
          ],
        });

        if (confirm.button.type === 'primary') {
          await removeIcnsOutputs(icnsPath, iconsetDir);
          await buildIcnsAt(imageData, iconsetDir, icnsPath);
          return savedResult(parentDir, icnsPath);
        }
        if (confirm.button.type === 'regular') {
          saveDialogDefault = icnsPath;
          continue;
        }
        return { savedPath: '', canceled: true, icnsPath: '', historyWarning: '' };
      }

      await buildIcnsAt(imageData, iconsetDir, icnsPath);
      return savedResult(parentDir, icnsPath);
    }
  },

  async ShowPathInFinder(request: ShowPathInFinderRequest) {
    if (request.path) {
      workspace.showPath(request.path);
    }
    return {};
  },

  async OpenExternalUrl(request: OpenExternalUrlRequest) {
    const url = request.url.trim();
    if (url) {
      workspace.openUrl(url);
    }
    return {};
  },

  async PickReferenceImage(
    _request: PickReferenceImageRequest
  ): Promise<PickReferenceImageResponse> {
    // Use the native open dialog rather than an HTML <input type=file>: in
    // MoBrowser the native picker is the reliable way to choose a file from the
    // sandboxed renderer.
    const pick = await app.showOpenDialog({
      parentWindow: win,
      title: 'Choose reference image',
      buttonLabelOpen: 'Attach',
      selectionPolicy: 'files',
      filters: [
        { name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif'] },
      ],
    });

    if (pick.canceled || pick.paths.length === 0) {
      return { imageB64: '', mime: '', canceled: true, error: '' };
    }

    try {
      const picked = pick.paths[0];
      const bytes = await fs.readFile(picked);
      const ext = path.extname(picked).toLowerCase();
      const mime =
        ext === '.jpg' || ext === '.jpeg'
          ? 'image/jpeg'
          : ext === '.webp'
            ? 'image/webp'
            : ext === '.gif'
              ? 'image/gif'
              : 'image/png';
      return {
        imageB64: bytes.toString('base64'),
        mime,
        canceled: false,
        error: '',
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { imageB64: '', mime: '', canceled: false, error: message };
    }
  },

  async GenerateIcon(request: GenerateIconRequest): Promise<GenerateIconResponse> {
    if ([...generations.values()].some((controller) => !controller.signal.aborted)) {
      return { images: [], error: 'An image generation is already running.' };
    }
    const controller = new AbortController();
    generations.set(request.requestId, controller);
    try {
      if (request.additionalReferenceImage) {
        if (!request.referenceImage) throw new Error('Select an icon before adding an extra reference.');
        const support = await getReferenceSupport();
        if (support.status !== 'supported') throw new Error(support.message);
      }
      controller.signal.throwIfAborted();
      const { positive, negative } = buildPrompt(request.prompt, !!request.additionalReferenceImage);
      const result = await getProvider().generate({
        positivePrompt: positive,
        negativePrompt: negative,
        referenceImageB64: request.referenceImage || undefined,
        additionalReferenceImageB64: request.additionalReferenceImage || undefined,
        count: 3,
        signal: controller.signal,
      });
      if (controller.signal.aborted) return { images: [], error: 'Generation stopped.' };
      if (result.images.length) hasUnsavedIcon = true;
      return { images: result.images, error: '' };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { images: [], error: message };
    } finally {
      if (generations.get(request.requestId) === controller) generations.delete(request.requestId);
    }
  },

  async CancelGeneration(request: CancelGenerationRequest) {
    generations.get(request.requestId)?.abort();
    return {};
  },

  async GetCodexStatus() { return getCodexStatus(); },
  async GetCodexAppPath() { return { appPath: getCodexAppPath(), error: '' }; },
  async PickCodexApp() {
    const pick = await app.showOpenDialog({
      parentWindow: win,
      title: 'Choose ChatGPT',
      message: 'Select the ChatGPT app on your Mac.',
      buttonLabelOpen: 'Use this app',
      defaultPath: getCodexAppPath() || '/Applications',
      selectionPolicy: 'files',
      filters: [{ name: 'Applications', extensions: ['app'] }],
      features: { canCreateDirectories: false, treatPackageAsDirectories: false },
    });
    return { appPath: pick.paths[0] || '', canceled: pick.canceled || pick.paths.length === 0 };
  },
  async SetCodexAppPath(request) {
    return setCodexAppPath(request.appPath, () => [...generations.values()].some((controller) => !controller.signal.aborted));
  },
  async StartCodexLogin() { return startCodexLogin((url) => workspace.openUrl(url)); },
  async CancelCodexLogin() { await cancelCodexLogin(); return {}; },

  async SetGenerationConnection(request: SetGenerationConnectionRequest) {
    return setGenerationConnection(request.connection,
      [...generations.values()].some((controller) => !controller.signal.aborted));
  },

  async GetOpenAIApiKeyStatus(
    _request: GetOpenAIApiKeyStatusRequest
  ): Promise<GetOpenAIApiKeyStatusResponse> {
    const provider = resolveProviderName();
    return {
      openaiKeyRequired: provider === 'openai' || provider === 'openrouter' || provider === 'gemini',
      hasOpenaiKey: hasApiKeyInPrefs(),
    };
  },

  async GetGenerationSettings(request: GetGenerationSettingsRequest) {
    return readGenerationSettings(request.refresh);
  },

  async GetReferenceSupport() { return getReferenceSupport(); },

  async SetGenerationSettings(request: SetGenerationSettingsRequest) {
    try {
      const provider = resolveProviderName();
      if (request.provider !== provider) throw new Error('Your provider changed. Reopen generation settings.');
      if (provider === 'codex') await saveCodexModel(request.model, request.expectedCodexEmail, request.expectedCodexSelectionId);
      else await saveImageSettings(provider, getResolvedApiKey(), {
        model: request.model, quality: request.quality,
      });
      return { error: '' };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  },

  async GetStoredOpenAIApiKey(
    _request: GetStoredOpenAIApiKeyRequest
  ): Promise<GetStoredOpenAIApiKeyResponse> {
    return { apiKey: getResolvedApiKey(), provider: getStoredApiProvider() };
  },

  async SetOpenAIApiKey(
    request: SetOpenAIApiKeyRequest
  ): Promise<SetOpenAIApiKeyResponse> {
    try {
      const settings = await saveValidatedApiKey(request.apiKey, request.provider);
      return { error: '', settings };
    } catch (err) {
      return { error: err instanceof Error ? err.message : 'Could not check the API key. Try again.', settings: undefined };
    }
  },

  async RemoveApiKey() {
    try {
      removeStoredApiKey();
      return { error: '' };
    } catch (err) {
      return { error: err instanceof Error ? err.message : 'Could not remove the API key. Try again.' };
    }
  },
});
