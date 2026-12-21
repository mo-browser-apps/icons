# MōIcons

Create app icons for Windows and macOS from a description and an optional reference image. Generate with ChatGPT or with
an OpenAI, OpenRouter or Google Gemini API key, then export a Windows `.ico` or a macOS `.icns` file.

https://github.com/user-attachments/assets/1c87f99d-993f-408b-bd32-a1eb6552eada

## Features

- Up to three variants per prompt, generated from a description and an optional reference image.
- Refine a chosen variant with new instructions and an optional reference image.
- Preview with zoom and a transparency checkerboard.
- Export a Windows `.ico` (16 to 256 px) or a macOS `.icns` with a companion `.iconset` folder.
- Local history of every generation, to reopen, refine or export again.
- Built with [MōBrowser](https://teamdev.com/mobrowser/), React and TypeScript.

## Download

Download MōIcons for Windows and macOS from [teamdev.com/mo-apps/moicons](https://teamdev.com/mo-apps/moicons/).

## Development

Requirements:

- macOS 14 or later on Apple silicon, or Windows 10 or later on x64.
- [Node.js](https://nodejs.org/en/download/) 24.14.1 or later.

```bash
npm install
npm run gen        # generate IPC code; run again after changing a .proto file
npm run dev        # run the app
npm run dev:mock   # run with fake generation and no API calls; not on Windows
npm test           # unit tests
npm run lint
npm run typecheck
npm run build      # production build for this platform
```

To check the running app with the scripts in `tests/ui/`:

1. Start the app with fake generation: `ICON_PROVIDER=mock npm run dev -- --automation`. In Windows PowerShell, run
   `$env:ICON_PROVIDER = "mock"` first, then `npm run dev -- --automation`.
2. In another terminal, run `node tests/ui/<script>.mjs`. Each script's first comment says what it needs.

| Variable | Effect |
|---|---|
| `ICON_PROVIDER=mock` | Generates fixture artwork instead of calling an image service. |
| `MOICONS_CODEX_PATH` | Absolute path to the Codex executable that the ChatGPT connection uses. Overrides automatic detection, but not a location saved in the app. |
| `OPENROUTER_MODEL` | Initial OpenRouter model until one is saved in the app. |

## Releases

Drover builds, signs and publishes releases with [release.yml](.github/workflows/release.yml).
It also sets `app.updateServerUrl`, so builds from source don't check for updates.

## Project Layout

- `src/main/`: windows, ChatGPT and image services, prompt building, history and ICO/ICNS export.
- `src/renderer/`: the React UI, icon preparation and generation state.
- `tests/unit/`: tests that need no API calls or running app.
- `tests/ui/`: checks that drive the running app.
- `assets/`: the app's own icon. `app-artwork.png` is the untouched source.

## License

MIT. See [LICENSE](LICENSE).
