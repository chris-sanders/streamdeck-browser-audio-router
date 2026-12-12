# Browser Audio Router for Stream Deck

Give each browser its own audio channel. A key or dial launches a browser instance with its own data folder, pins that instance's sound to the playback device you choose, and puts its window back where you left it. Windows doesn't keep per-app devices for browsers reliably; this plugin re-applies the device whenever the browser's audio process starts or restarts.

Routing works with any Windows playback device. With a GoXLR, it puts each browser on its own fader (Game, Music, Sample, …). The optional **Chat Mic** toggle needs a GoXLR running [GoXLR Utility](https://github.com/GoXLR-on-Linux/goxlr-utility).

## Actions

### Browser to Audio Device (key)

| Input | Does |
| --- | --- |
| Press | Launch the browser instance, or place its window if it's already open |
| Hold ½ second | Toggle this channel to the GoXLR **Chat Mic** (optional) |

The key shows the channel name, a browser icon coloured by status, and a **→ Chat Mic** pill when the hold action is enabled. It also works as a step inside a multi-action, where it always acts as a short press.

**On press** modes:
- **Launch browser, route its sound** (default)
- **Only route sound**: route a browser that another action launches
- **Close this browser**: close the instance that uses this data folder, the way closing its windows would (so it restores its tabs next time), and force it only if it is still running after 15 seconds. Useful in a Multi Action Switch to end a session.

A saved window position is shared by every action that uses the same data folder, so a copy of the action inside a multi-action restores the position saved on the key or dial.

### Close App (key)

Closes every window of an app, such as `obs64.exe`, the same way clicking X does, so the app exits normally. Useful as the last step of an end-of-session multi-action. Optionally force it if it is still running after 10 or 30 seconds. Off by default, because some apps, OBS among them, warn on the next launch after a forced close.

### Browser Channel Dial (Stream Deck +)

| Input | Does |
| --- | --- |
| Turn | Volume of the playback device |
| Press | Mute / unmute |
| Tap the screen | Launch the browser instance, or place its window |
| Long touch | Toggle this channel to the GoXLR **Chat Mic** (optional) |

### Colours

| Colour | Means |
| --- | --- |
| Green | Routed, or sent to Chat Mic |
| Yellow | Browser open, waiting for it to play sound |
| Grey | Browser closed, or not sent to Chat Mic |
| Red | Muted |

## Requirements

- Windows 10 or 11, Stream Deck 6.5 or later
- [NirSoft SoundVolumeView](https://www.nirsoft.net/utils/sound_volume_view.html), installed separately:
  ```
  winget install --id NirSoft.SoundVolumeView --exact
  ```
- A Chromium-based browser (Brave by default; Chrome and Edge should work the same way)
- Optional: GoXLR with GoXLR Utility, for the Chat Mic toggle

## Setup

1. Install `com.chrissanders.browser-audio.streamDeckPlugin` from the latest release.
2. Add **Browser to Audio Device** to a key or **Browser Channel Dial** to a dial.
3. Pick **Sound to** (the playback device), a **Data folder** (for example `C:\Temp\BrowserGame`), and the URL to open.
4. Press the key or tap the dial screen to launch it. Sign in to sites once; each data folder keeps its own logins.
5. Optional: place the window, then click **Save current position**. Each press puts it back on the same monitor.

### Why a separate data folder?

Chromium browsers play all sound for one running instance from a single audio process, and one data folder is one instance. To send two browsers to two devices they must use two data folders. Brave Sync (or your browser's equivalent) can carry bookmarks, passwords and extensions across them.

## How it works

- The plugin finds the browser's main process by its `--user-data-dir`, then its `audio.mojom.AudioService` child process, and calls SoundVolumeView `/SetAppDefault <device> all <pid>`. It checks every 2.5 seconds and re-applies when that process changes.
- Window placement (`scripts/window.ps1`) runs per-monitor DPI aware and stores positions relative to the monitor's work area, matching the monitor by device name, then by size and position.
- The Chat Mic toggle flips the GoXLR Utility route `<input> → Chat Mic` through its local API (`localhost:14564`).

Log: `%TEMP%\browser-audio-router.log`

## Building

```
npm install
npm test        # unit tests (no Windows needed)
npm run pack    # bundle and package into dist/
```

## Releasing

Versions follow [semantic versioning](https://semver.org) with no `v` prefix. To release:

1. Set the version in `package.json` (for example `0.3.0`) and in the plugin manifest (`0.3.0.0`, since Stream Deck uses four parts).
2. Commit, then tag and push: `git tag 0.3.0 && git push origin 0.3.0`
   (or create a release named `0.3.0` on GitHub with a new tag `0.3.0`; the workflow attaches the plugin to it)

The tag triggers a GitHub Actions workflow. It runs the tests, checks that both versions match the tag, packs the plugin, and publishes a GitHub release with the `.streamDeckPlugin` file attached.

## License

MIT
