import { app, BrowserWindow, MessageDialogOptions } from '@mobrowser/api';

/**
 * The silent update check at startup. The 'checkForUpdates' item in the app menu covers checks
 * the user starts. Builds without `app.updateServerUrl` in mobrowser.conf.json skip both.
 */
const UPDATE_SERVER_URL = __UPDATE_SERVER_URL__;

function show(parentWindow: BrowserWindow, options: Omit<MessageDialogOptions, 'parentWindow'>) {
  return app.showMessageDialog({ ...options, parentWindow });
}

/** Checks the update server and offers to download and install a newer version. */
export async function checkForUpdates(parentWindow: BrowserWindow): Promise<void> {
  if (UPDATE_SERVER_URL === '') return;
  try {
    const result = await app.checkForUpdate(UPDATE_SERVER_URL);
    if (!result) return;
    if (typeof result === 'string') {
      console.warn('Update check failed:', result);
      return;
    }

    const offer = await show(parentWindow, {
      type: 'info',
      title: 'Update Available',
      message: `${app.name} ${result.version} is available`,
      informativeText: `You have version ${app.version}. Download and install the update now?`,
      buttons: [
        { label: 'Later', type: 'secondary' },
        { label: 'Download', type: 'primary' },
      ],
    });
    if (offer.button.type !== 'primary') {
      result.dismiss();
      return;
    }

    const download = await result.download();
    if (!download.success) {
      await show(parentWindow, {
        type: 'error',
        title: 'Update Available',
        message: "Couldn't download the update",
        informativeText: download.error ?? '',
        buttons: [{ label: 'OK', type: 'primary' }],
      });
      return;
    }

    const restart = await show(parentWindow, {
      type: 'info',
      title: 'Update Ready',
      message: `${app.name} ${result.version} is ready to install`,
      informativeText: `Restart ${app.name} to finish updating.`,
      buttons: [
        { label: 'Later', type: 'secondary' },
        { label: 'Restart Now', type: 'primary' },
      ],
    });
    if (restart.button.type === 'primary') app.restart();
  } catch (error) {
    console.warn('Update check failed:', error);
  }
}
