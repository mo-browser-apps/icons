import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { encodeIcon } from './icon-formats';

export function iconPathFor(pickedPath: string, format: 'ico' | 'icns'): string {
  const fullPath = path.resolve(pickedPath);
  const name = path.basename(fullPath);
  if (/^\.(ico|icns)$/i.test(name)) return path.join(path.dirname(fullPath), `App.${format}`);
  if (path.extname(name).toLowerCase() === `.${format}`) return fullPath;
  return fullPath.replace(/\.(ico|icns)$/i, '') + `.${format}`;
}

export function companionIconset(iconPath: string): string | undefined {
  if (path.extname(iconPath).toLowerCase() === '.icns') return iconPath.slice(0, -5) + '.iconset';
}

export async function exists(target: string): Promise<boolean> {
  try { await fs.lstat(target); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** Stage both macOS outputs before replacing either of the user's originals. */
export async function writeIcon(source: Buffer, iconPath: string, replace: string[]) {
  const iconset = companionIconset(iconPath);
  const encoded = encodeIcon(source, iconset ? 'icns' : 'ico');
  const temp = await fs.mkdtemp(path.join(path.dirname(iconPath), '.moicons-'));
  const stagedIcon = path.join(temp, 'icon');
  const stagedSet = path.join(temp, 'new.iconset');
  const backup = path.join(temp, 'previous.iconset');
  let backedUp = false;
  let installedSet = false;
  try {
    await fs.writeFile(stagedIcon, encoded.icon);
    if (iconset) {
      await fs.mkdir(stagedSet);
      for (const [name, png] of encoded.iconset) await fs.writeFile(path.join(stagedSet, name), png);
      if (replace.includes(iconset)) {
        await fs.rename(iconset, backup);
        backedUp = true;
      } else if (await exists(iconset)) {
        throw new Error(`An iconset already exists at ${iconset}.`);
      }
      await fs.rename(stagedSet, iconset);
      installedSet = true;
    }
    if (replace.includes(iconPath)) await fs.rename(stagedIcon, iconPath);
    else await fs.copyFile(stagedIcon, iconPath, fs.constants.COPYFILE_EXCL);
    backedUp = false; // The old iconset can now be discarded.
  } catch (error) {
    if (iconset && installedSet) await fs.rename(iconset, stagedSet);
    if (iconset && backedUp) {
      await fs.rename(backup, iconset);
      backedUp = false;
    }
    throw error;
  } finally {
    // Preserve the backup if the filesystem also rejected rollback.
    if (!backedUp) await fs.rm(temp, { force: true, recursive: true });
  }
}
