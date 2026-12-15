import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import {
  appendFile,
  readFile,
  writeFile,
  readdir,
  stat,
  mkdir,
  rm,
  copyFile,
  lstat,
} from 'node:fs/promises';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { spawnSync } from 'node:child_process';

const env = process.env;
const command = process.argv[2];
const origin = new URL(env.DROVER_RELEASE_URL);
if (origin.protocol !== 'https:') throw new Error('HTTPS release service required');
const base = `${origin.origin}/v1/orgs/${encodeURIComponent(env.DROVER_ORGANIZATION_ID)}/apps/${encodeURIComponent(env.DROVER_APP_ID)}/releases`;
const version = env.RELEASE_VERSION;
const target = env.RELEASE_TARGET;
const platform = target === 'macos-x64' ? 'macos' : target;
const architecture = target === 'macos' ? 'arm64' : 'x64';
const channel = env.RELEASE_CHANNEL || 'production';
if (
  !['macos', 'macos-x64', 'windows', 'linux'].includes(target) ||
  !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[a-z][a-z0-9-]*\.[1-9]\d*)?$/.test(version ?? '') ||
  !/^[a-z][a-z0-9-]{0,19}$/.test(channel)
)
  throw new Error('Invalid release target');
async function call(operation, fields = {}) {
  const url = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
  url.searchParams.set('audience', origin.origin);
  const oidc = await fetch(url, {
    headers: { Authorization: `Bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` },
    signal: AbortSignal.timeout(30000),
  });
  if (!oidc.ok) throw new Error('GitHub identity unavailable');
  const token = (await oidc.json()).value;
  const response = await fetch(`${base}/${operation}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${env.DROVER_RELEASE_TOKEN}`,
      'X-GitHub-OIDC': token,
    },
    body: JSON.stringify({
      version,
      platform,
      architecture,
      notes: env.RELEASE_NOTES ?? '',
      dispatchId: env.RELEASE_DISPATCH_ID ?? '',
      sourceCommit: env.RELEASE_SOURCE_COMMIT,
      // Drover refuses to register a channel release that doesn't echo its channel.
      ...(channel === 'production' ? {} : { channel }),
      ...fields,
    }),
    signal: AbortSignal.timeout(120000),
  });
  if (!response.ok) {
    // The service returns a short error code; show it so a failure is diagnosable from the run log.
    const code = await response
      .json()
      .then((body) => (typeof body?.error === 'string' ? body.error.slice(0, 80) : ''))
      .catch(() => '');
    throw Object.assign(
      new Error(`Release ${operation} failed (${response.status}${code ? ` ${code}` : ''})`),
      { status: response.status },
    );
  }
  return response.json();
}
const targetName = {
  macos: 'macOS (Apple silicon)',
  'macos-x64': 'macOS (Intel)',
  windows: 'Windows',
  linux: 'Linux (x64)',
}[target];
/** Adds a line to the run's summary page, linking to the app in Drover once register knows it. */
async function summary(text) {
  if (!env.GITHUB_STEP_SUMMARY) return;
  const { appUrl } = await readStage();
  const link = appUrl ? ` [Open in Drover](${appUrl})` : '';
  await appendFile(env.GITHUB_STEP_SUMMARY, `**${targetName} ${version}:** ${text}${link}\n`);
}
const stageFile = `${env.RUNNER_TEMP}/drover-release-stage-${platform}.json`;
async function readStage() {
  return JSON.parse(await readFile(stageFile, 'utf8').catch(() => '{}'));
}
async function stage(value) {
  await writeFile(stageFile, JSON.stringify({ ...(await readStage()), ...value }));
}
// Velopack update packages and feed; outside build/, which a production build removes.
const releasesDir = `${env.RUNNER_TEMP}/drover-releases-${platform}`.replaceAll('\\', '/');
// `1.0.1`, or a channel build such as `1.0.1-beta.2`.
const VERSION = /^(\d+)\.(\d+)\.(\d+)(?:-([a-z][a-z0-9-]*)\.(\d+))?$/;
// A pre-release version packs into its channel's own Velopack channel, beside production's feed.
const updateChannel = VERSION.exec(version)[4] ?? '';
if (updateChannel && updateChannel !== channel) throw new Error('Invalid release target');
// Velopack channel MoBrowser packs per target; Apple Silicon keeps the bare `osx`.
const feedTarget = { macos: 'osx', 'macos-x64': 'osx-x64', windows: 'win', linux: 'linux' }[target];
const feedName = `releases.${feedTarget}${updateChannel ? `-${updateChannel}` : ''}.json`;
/** SemVer order of two VERSION matches: `1.0.1` follows its channel builds. */
const compareVersions = (left, right) => {
  const [a, b] = [left, right].map((value) => VERSION.exec(value));
  for (const part of [1, 2, 3]) if (a[part] !== b[part]) return a[part] - b[part];
  if (!a[4] || !b[4]) return Number(!a[4]) - Number(!b[4]);
  return a[4] !== b[4] ? (a[4] < b[4] ? -1 : 1) : a[5] - b[5];
};
/** The installer name: the app name lowercased to `a-z0-9` words joined by dashes, or `app`. */
function installerName(appName, extension) {
  const suffix = `-${version}-${platform}-${architecture}.${extension}`;
  const stem = String(appName ?? '')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '')
    .slice(0, Math.min(100, 160 - suffix.length))
    .replace(/-+$/, '');
  return `${stem || 'app'}${suffix}`;
}
async function digest(file) {
  const md5 = createHash('md5'),
    sha256 = createHash('sha256');
  for await (const chunk of createReadStream(file)) {
    md5.update(chunk);
    sha256.update(chunk);
  }
  return { size: (await stat(file)).size, md5: md5.digest('hex'), sha256: sha256.digest('hex') };
}
/** Seed the latest published full package so the pack step can build a delta from it. */
async function downloadPreviousPackage(updateUrl) {
  let assets;
  try {
    const feed = await fetch(new URL(feedName, updateUrl), { signal: AbortSignal.timeout(30000) });
    if (feed.ok) assets = (await feed.json()).Assets;
    else console.log(`No previous update feed (${feed.status}).`);
  } catch (error) {
    console.log(`Update feed unavailable (${error.message}); publishing without a delta.`);
  }
  const published = (Array.isArray(assets) ? assets : []).filter(
    (asset) =>
      /^[a-zA-Z0-9][a-zA-Z0-9._-]*\.nupkg$/.test(asset?.FileName) && VERSION.test(asset.Version),
  );
  // Clients only move forward, so an older version would never be offered; finalize rejects it too.
  if (published.some((asset) => compareVersions(asset.Version, version) > 0))
    throw new Error(
      `A newer version than ${version} is already published; release a higher version.`,
    );
  // The SDK only builds full packages for Linux.
  if (platform === 'linux') return;
  const previous = published
    .filter((asset) => asset.Type === 'Full' && compareVersions(asset.Version, version) < 0)
    .sort((a, b) => compareVersions(b.Version, a.Version))[0];
  if (!previous) return;
  const file = `${releasesDir}/${previous.FileName}`;
  try {
    const response = await fetch(new URL(previous.FileName, updateUrl), {
      signal: AbortSignal.timeout(900000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    await pipeline(Readable.fromWeb(response.body), createWriteStream(file));
    const actual = await digest(file);
    if (actual.size !== previous.Size || actual.sha256 !== previous.SHA256.toLowerCase())
      throw new Error('checksum mismatch');
  } catch (error) {
    await rm(file, { force: true });
    console.log(`Previous package unavailable (${error.message}); publishing without a delta.`);
  }
}
async function put(target, file, size) {
  const response = await fetch(target.url, {
    method: 'PUT',
    headers: { ...target.headers, 'Content-Length': String(size) },
    body: createReadStream(file),
    duplex: 'half',
    signal: AbortSignal.timeout(900000),
  });
  if (!response.ok && response.status !== 412)
    throw new Error(`Artifact upload failed (${response.status})`);
}
/** Paths of `.cdx.json` files under `directory` written since `since`, outside dependencies. */
async function sbomFiles(directory, since) {
  const found = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = `${directory}/${entry.name}`;
    if (entry.isDirectory() && entry.name !== 'node_modules' && entry.name !== '.git')
      found.push(...(await sbomFiles(path, since)));
    else if (
      entry.isFile() &&
      entry.name.endsWith('.cdx.json') &&
      (await stat(path)).mtimeMs >= since
    )
      found.push(path);
  }
  return found;
}
/**
 * The app's CycloneDX SBOM and its digest when Drover asks for one and the app can make it; null
 * otherwise. An SBOM is extra: the release goes on without it.
 */
async function makeSbom() {
  if (!(await readStage()).sbom) return null;
  try {
    const pkg = JSON.parse(await readFile('package.json', 'utf8'));
    if (!pkg.scripts?.sbom) {
      console.log('No sbom script in package.json; publishing without an SBOM.');
      return null;
    }
    // shortcut: the CLI doesn't document where it writes the SBOM, so find the file it just wrote.
    const since = Date.now() - 2000;
    const { status } = spawnSync('npm', ['run', 'sbom'], {
      stdio: 'inherit',
      shell: process.platform === 'win32',
    });
    if (status !== 0) throw new Error(`npm run sbom exited with ${status}`);
    const files = await sbomFiles('.', since);
    if (files.length !== 1) throw new Error(`found ${files.length} new .cdx.json files, not one`);
    const digested = await digest(files[0]);
    // Drover takes an SBOM of up to 100 MiB.
    if (digested.size === 0 || digested.size > 100 * 1024 ** 2)
      throw new Error(`${files[0]} is ${digested.size} bytes`);
    return { file: files[0], ...digested };
  } catch (error) {
    console.log(`::warning::No SBOM (${error.message}); publishing without one.`);
    return null;
  }
}
/**
 * With a badge, each icon Drover drew for the channel replaces the app icon it was drawn from, in
 * this checkout only. An app icon changed since then keeps its own look.
 */
async function useBadgedIcons() {
  if (channel === 'production' || env.RELEASE_BADGE !== 'true') return;
  const folder = `.drover/channels/${channel}`;
  const isFile = (path) =>
    lstat(path).then(
      (found) => found.isFile(),
      () => false,
    );
  let source = {};
  try {
    if (existsSync(`${folder}/source.json`))
      source = JSON.parse(await readFile(`${folder}/source.json`, 'utf8'));
  } catch {
    console.log(`${folder}/source.json can't be read; the build keeps the app's icons.`);
  }
  if (!Object.keys(source).length)
    console.log(`No badged icons in ${folder}; the build keeps the app's icons.`);
  for (const [path, sha] of Object.entries(source)) {
    // A relative icon path: no `..`, backslash, drive letter or control character.
    const inside =
      /^[^/\\:\p{Cc}][^\\:\p{Cc}]*\.(icns|ico|png)$/iu.test(path) &&
      !path.split('/').includes('..');
    if (!inside || !(await isFile(`${folder}/${path}`))) {
      console.log(`${path} has no badged copy; the build keeps it.`);
      continue;
    }
    const bytes = (await isFile(path)) && (await readFile(path));
    if (
      bytes &&
      createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex') === sha
    )
      await copyFile(`${folder}/${path}`, path);
    else
      console.log(
        `${path} changed since Drover drew its badge; the build keeps it. Update the release files in Drover.`,
      );
  }
}

/**
 * Totals and the first 500 tests of the JUnit report at `file`, sized for Drover, which shows their
 * text as is; the first 50 failed ones keep their failure. `files` are the failed tests' attachments,
 * to upload with the report.
 */
function testReport(file, xml) {
  const decode = (text) =>
    text
      .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
      .replace(/&(lt|gt|quot|apos|amp|#\d+|#x[\da-f]+);/gi, (_, entity) =>
        entity[0] === '#'
          ? String.fromCodePoint(
              entity[1].toLowerCase() === 'x'
                ? parseInt(entity.slice(2), 16)
                : Number(entity.slice(1)),
            )
          : { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' }[entity.toLowerCase()],
      );
  const attributes = (text) =>
    Object.fromEntries(
      [...text.matchAll(/([\w:-]+)="([^"]*)"/g)].map(([, name, value]) => [name, decode(value)]),
    );
  const root = process.cwd().replaceAll('\\', '/');
  // Paths inside the checkout lose its folder; other absolute paths keep their file name.
  const relative = (text) =>
    text
      .replaceAll(`${root}/`, '')
      .replaceAll(`${root.replaceAll('/', '\\')}\\`, '')
      .replace(/(?:[A-Za-z]:)?[\\/](?:[^\s\\/:'"()[\]]+[\\/])+(?=[^\s\\/]+)/g, '');
  const clip = (text, max) => (text && text.length > max ? `${text.slice(0, max - 1)}…` : text);
  // What Drover names each attachment by; others, such as Playwright's error context, go unnamed.
  const kinds = {
    screenshot: /\.(png|jpe?g|webp)$/i,
    trace: /trace.*\.zip$/i,
    video: /\.(webm|mp4)$/i,
    log: /\.(log|txt)$/i,
  };
  let total = 0,
    failed = 0,
    detailed = 0;
  const cases = [],
    files = [];
  for (const [, head, body = ''] of xml.matchAll(
    /<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g,
  )) {
    const test = attributes(head);
    const seconds = Number(test.time);
    const listed = {
      name: clip(test.name ?? 'Unnamed test', 300),
      file: clip(test.classname ? relative(test.classname) : null, 300),
      durationMs: Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds * 1000) : null,
    };
    // Skipped tests neither pass nor fail.
    if (/<skipped\b/.test(body)) {
      cases.push({ ...listed, state: 'skipped' });
      continue;
    }
    total++;
    const failure = /<(failure|error)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1>)/.exec(body);
    if (!failure) {
      cases.push({ ...listed, state: 'passed' });
      continue;
    }
    failed++;
    // Relative to the report's folder.
    const attached = [...body.matchAll(/\[\[ATTACHMENT\|([^\]\n]+)\]\]/g)].map(([, path]) =>
      resolve(dirname(file), path.trim()),
    );
    files.push(...attached);
    if (detailed === 50) {
      cases.push({ ...listed, state: 'failed' });
      continue;
    }
    detailed++;
    // Playwright's text: a heading naming the test, then the error and its context, ANSI-coloured.
    const lines = stripVTControlCharacters(decode(failure[3] ?? '')).split('\n');
    const error = lines.findIndex((line) => /^\s*Error:/.test(line));
    const message =
      attributes(failure[2]).message ||
      (error >= 0 ? lines[error].trim().replace(/^Error:\s*/, '') : null);
    const rest = lines.slice(error >= 0 ? error + 1 : 1);
    while (rest.length && !rest[0].trim()) rest.shift();
    const shown = rest.slice(0, 15);
    const indent = Math.min(
      ...shown.filter((line) => line.trim()).map((line) => /^\s*/.exec(line)[0].length),
    );
    const details = shown
      .map((line) => line.slice(Number.isFinite(indent) ? indent : 0).trimEnd())
      .join('\n')
      .trimEnd();
    cases.push({
      ...listed,
      state: 'failed',
      message: clip(message && relative(message), 500),
      details: clip(relative(details) || null, 2000),
      attachments: Object.keys(kinds).filter((kind) =>
        attached.some((path) => kinds[kind].test(path)),
      ),
    });
  }
  // Failed tests first, as Drover lists them, so a long report keeps them all.
  cases.sort((a, b) => Number(b.state === 'failed') - Number(a.state === 'failed'));
  return { summary: { total, failed, cases: cases.slice(0, 500) }, files };
}

if (command === 'register') {
  const release = await call('register', { separateSigning: platform === 'windows' }).catch(
    async (error) => {
      // 409: no pending reservation for this run. 400: inputs Drover never sends, typed in GitHub.
      if (error.status !== 409 && error.status !== 400) throw error;
      // There is nothing in Drover for this run to record.
      await stage({ unreserved: true });
      await summary('no pending Drover release. Start releases from Drover.');
      throw new Error(
        'Drover has no pending release for this run: it was started or re-run in GitHub, or Drover already ended it. Start releases from Drover.',
      );
    },
  );
  if (
    release.details?.destination !== env.RELEASE_DESTINATION ||
    Boolean(release.details?.signing.profileId) !== (env.RELEASE_SIGN === 'true')
  )
    throw new Error('Workflow inputs do not match reserved settings');
  if (release.updateUrl && new URL(release.updateUrl).protocol !== 'https:')
    throw new Error('HTTPS update URL required');
  // While the app takes feedback: later steps, the app's own build among them, can show a form.
  if (release.feedback) {
    const url = new URL(release.feedback.url);
    if (url.protocol !== 'https:' || !/^[0-9a-f]{32}$/.test(release.feedback.key))
      throw new Error('Invalid feedback address');
    await appendFile(
      env.GITHUB_ENV,
      `DROVER_FEEDBACK_URL=${url.href}\nDROVER_FEEDBACK_KEY=${release.feedback.key}\n`,
    );
  }
  await stage({
    failureStage: 'build',
    updateUrl: release.updateUrl ?? null,
    sbom: release.sbom === true,
    appUrl: release.appUrl?.startsWith('https://') ? release.appUrl : null,
  });
} else if (command === 'prepare') {
  const config = JSON.parse(await readFile('mobrowser.conf.json', 'utf8'));
  // Pre-release versions, update channels and release notes in updates need MōBrowser 2.21.0.
  const cli = await readFile('node_modules/@mobrowser/cli/package.json', 'utf8').catch(() => '{}');
  const [cliMajor = 0, cliMinor = 0] = String(JSON.parse(cli).version ?? '')
    .split('.')
    .map(Number);
  const current = cliMajor > 2 || (cliMajor === 2 && cliMinor >= 21);
  const [, major, minor, patch, label, number] = VERSION.exec(version);
  if (label && !current)
    throw new Error(`${version} needs MōBrowser 2.21.0 or later. Update MōBrowser, then release.`);
  config.app.version = {
    major,
    minor,
    patch,
    ...(label ? { prerelease: `${label}.${number}` } : {}),
  };
  // Undefined drops a channel the repository's config names, so a plain version packs the default one.
  config.app.updateChannel = updateChannel || undefined;
  await useBadgedIcons();
  if (env.RELEASE_SIGN !== 'true') {
    if (config.app.bundle.macOS)
      for (const key of [
        'codesignIdentity',
        'teamID',
        'appleID',
        'password',
        'provisioningProfile',
      ])
        config.app.bundle.macOS[key] = '';
    if (config.app.bundle.Windows) config.app.bundle.Windows.signCommand = '';
  }
  const { updateUrl } = await readStage();
  if (updateUrl) {
    config.app.updateServerUrl ||= updateUrl;
    const pkg = JSON.parse(await readFile('package.json', 'utf8'));
    if (config.app.updateServerUrl !== updateUrl)
      console.log('Custom update server URL; update files will not be published.');
    else if (pkg.scripts?.pack === 'mobrowser pack') {
      pkg.scripts.pack = `mobrowser pack --releases "${releasesDir}"`;
      // The feed carries the notes, which the app reads as `AppUpdate.releaseNotes`.
      if (current && env.RELEASE_NOTES?.trim()) {
        const notes = `${env.RUNNER_TEMP}/drover-release-notes.md`.replaceAll('\\', '/');
        await writeFile(notes, env.RELEASE_NOTES);
        pkg.scripts.pack += ` --release-notes "${notes}"`;
      } else if (env.RELEASE_NOTES?.trim())
        console.log('Release notes need MōBrowser 2.21.0 or later; updates will not include them.');
      await writeFile('package.json', JSON.stringify(pkg, null, 2));
      await mkdir(releasesDir, { recursive: true });
      if (platform === 'linux') await stage({ expectLinuxFeed: true });
      await downloadPreviousPackage(updateUrl);
    } else console.log('Custom pack script; update files will not be published.');
  }
  await writeFile('mobrowser.conf.json', JSON.stringify(config, null, 2));
} else if (command === 'signing') {
  await stage({ failureStage: 'sign' });
  await call('progress', { state: 'signing' });
} else if (command === 'verified') {
  await call('progress', { state: 'signing', signingVerified: true });
} else if (command === 'upload') {
  const sdkPlatform = { macos: 'mac', windows: 'win', linux: 'linux' }[platform];
  const directory = `build/dist/${sdkPlatform}-${architecture}/pack`;
  const extension = { macos: 'dmg', windows: 'exe', linux: 'AppImage' }[platform];
  const files = (await readdir(directory)).filter(
    (name) => name.endsWith(`.${extension}`) && !name.startsWith('rw.'),
  );
  if (files.length !== 1) throw new Error('Expected exactly one installer');
  const file = `${directory}/${files[0]}`;
  const config = JSON.parse(await readFile('mobrowser.conf.json', 'utf8'));
  // A channel build without a pre-release label names its channel: `myapp-beta-1.4.0-macos-arm64.dmg`.
  const name =
    channel === 'production' || updateChannel
      ? config.app?.name
      : `${config.app?.name ?? 'app'} ${channel}`;
  const artifact = {
    filename: installerName(name, extension),
    ...(await digest(file)),
    platform,
    architecture,
  };
  const feedFile = `${releasesDir}/${feedName}`;
  const { updateUrl, expectLinuxFeed } = await readStage();
  const feed =
    updateUrl && (expectLinuxFeed || existsSync(feedFile))
      ? await readFile(feedFile, 'utf8')
      : null;
  const updates = feed
    ? await Promise.all(
        JSON.parse(feed)
          .Assets.filter((asset) => asset.Version === version)
          .map(async ({ FileName }) => ({
            filename: FileName,
            ...(await digest(`${releasesDir}/${FileName}`)),
          })),
      )
    : null;
  const { file: sbomFile, ...sbomDigest } = (await makeSbom()) ?? {};
  const sbom = sbomFile && { filename: installerName(name, 'cdx.json'), ...sbomDigest };
  // Sent now, so the publish job needs none of this runner's files.
  const fields = { artifact, ...(updates && { updates, feed }), ...(sbom && { sbom }) };
  await stage({ failureStage: 'publish' });
  const upload = await call('upload', fields);
  await put(upload, file, artifact.size);
  // Each upload call re-signs the URLs, so a slow installer upload can't expire the next one.
  for (const update of updates ?? []) {
    const { updates: targets } = await call('upload', fields);
    const target = targets.find((value) => value.filename === update.filename);
    await put(target, `${releasesDir}/${update.filename}`, update.size);
  }
  // Drover leaves the SBOM out when the plan no longer includes it, and publishes without one it lacks.
  if (sbom)
    try {
      const target = (await call('upload', fields)).sbom;
      if (target) await put(target, sbomFile, sbom.size);
    } catch (error) {
      console.log(`::warning::SBOM upload failed (${error.message}); publishing without one.`);
    }
  // Publishing waits for every installer, so Drover times this upload apart from that wait.
  await call('progress', { state: 'uploading', uploaded: true }).catch((error) =>
    console.log(`Drover didn’t record the end of the upload (${error.message}).`),
  );
  // release.yml keeps this copy, under the published name, for the GitHub Release.
  const kept = `${env.RUNNER_TEMP}/drover-installer`;
  await mkdir(kept, { recursive: true });
  await copyFile(file, `${kept}/${artifact.filename}`);
  if (env.GITHUB_OUTPUT)
    await appendFile(env.GITHUB_OUTPUT, `installer=${kept}/${artifact.filename}\n`);
  await summary(
    `uploaded \`${artifact.filename}\` (${(artifact.size / 1e6).toFixed(1)} MB); it publishes once every installer uploads.`,
  );
} else if (command === 'publish') {
  let published;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      published = await call('finalize');
      break;
    } catch {
      if (attempt === 3) throw new Error('Publication pending; check Drover');
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
  }
  if (published?.state !== 'published') throw new Error('Publication is not confirmed');
  console.log('Installer published.');
  await summary('published.');
} else if (command === 'failed' || command === 'cancelled') {
  const { unreserved, failureStage = 'setup' } = await readStage();
  if (!unreserved) {
    const during = { setup: 'setup', build: 'the build', sign: 'signing', publish: 'publishing' };
    const release = await call('progress', { state: command, failureStage });
    // A run that ends after the installer is published doesn't change the release.
    if (release?.state !== 'published')
      await summary(command === 'failed' ? `failed during ${during[failureStage]}.` : 'cancelled.');
  }
} else if (command === 'testing') {
  await call('tests', { target, tests: { state: 'running' } }).catch(async (error) => {
    if (error.status !== 409 && error.status !== 400) throw error;
    await stage({ unreserved: true });
    throw new Error(
      'Drover has no pending release for this run: it was started or re-run in GitHub, or Drover already ended it. Start releases from Drover.',
    );
  });
} else if (command === 'test') {
  const script = JSON.parse(await readFile('package.json', 'utf8')).scripts?.test;
  // npm init's placeholder only fails, so it counts as no tests, as Drover's settings say.
  if (typeof script !== 'string' || !script.trim() || script.includes('Error: no test specified')) {
    console.log('No test script in package.json; building without tests.');
    await stage({ tests: 'skipped' });
    await call('tests', { target, tests: { state: 'skipped' } });
  } else {
    const junit = `${process.cwd()}/drover/junit.xml`.replaceAll('\\', '/');
    await rm(junit, { force: true });
    // MōBrowser's e2e tests run on Playwright, which writes a JUnit report Drover shows failures from.
    const playwright = script.trim() === 'mobrowser test:e2e';
    const started = Date.now();
    const { status } = spawnSync(
      'npm',
      playwright ? ['test', '--', '--reporter=list,junit'] : ['test'],
      {
        stdio: 'inherit',
        shell: process.platform === 'win32',
        env: playwright ? { ...env, PLAYWRIGHT_JUNIT_OUTPUT_FILE: junit } : env,
      },
    );
    const report = existsSync(junit) ? testReport(junit, await readFile(junit, 'utf8')) : null;
    await stage({
      tests: status === 0 ? 'passed' : 'failed',
      report: { ...report?.summary, durationMs: Date.now() - started },
    });
    // The results the failure list links to: the report and each failed test's attachments.
    if (env.GITHUB_OUTPUT && report)
      await appendFile(
        env.GITHUB_OUTPUT,
        `results<<EOF\n${[junit, ...report.files.filter((file) => existsSync(file))].join('\n')}\nEOF\n`,
      );
    if (status !== 0) process.exit(1);
  }
} else if (command === 'tested') {
  const { unreserved, tests, report } = await readStage();
  if (!unreserved && tests !== 'skipped') {
    // A run cancelled during tests, or a step before them that failed, still ends the release.
    const state =
      env.JOB_STATUS === 'cancelled' ? 'cancelled' : tests === 'passed' ? 'passed' : 'failed';
    const resultsUrl = env.TEST_RESULTS_URL?.startsWith('https://') ? env.TEST_RESULTS_URL : null;
    const release = await call('tests', {
      target,
      tests: {
        total: null,
        failed: null,
        durationMs: null,
        failures: [],
        cases: [],
        ...report,
        state,
        resultsUrl: state === 'failed' ? resultsUrl : null,
        // Only tests that ran to the end may still release when the app releases anyway.
        completed: (tests === 'passed' || tests === 'failed') && env.JOB_STATUS === 'success',
      },
    });
    if (env.GITHUB_STEP_SUMMARY)
      await appendFile(env.GITHUB_STEP_SUMMARY, `**Tests ${targetName} ${version}:** ${state}.\n`);
    // Drover keeps the release queued to build, or ends it: then no installer builds.
    if (release.state !== 'queued') process.exit(1);
  }
} else throw new Error('Unknown release command');
