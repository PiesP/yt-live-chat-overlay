# YouTube Live Chat Overlay

[English](./README.md) | [한국어](./README.ko.md) | [日本語](./README.ja.md)

Display YouTube live chat as NicoNico-style flowing comments over live streams,
premieres, and replays. The project is available as a userscript and as unpacked
Chrome and temporary Firefox extension builds.

## Features

- Right-to-left, left-to-right, top-fixed, and bottom-fixed comment modes
- Text, emoji, Super Chat, sticker, membership, and author badge rendering
- Backlog injection for recent or replayed messages
- Speed, font, opacity, outline, safe-zone, lane, and depth controls
- Six interface languages with automatic or manual selection
- Optional in-browser chat translation when the browser provides the Translator API
- Settings import, export, and cross-tab synchronization
- Main-thread Canvas2D rendering with an OffscreenCanvas worker when available
  ([pause and resume behavior](docs/rendering-timing.md#motion-and-geometry))

## Install

### Userscript

Install [Tampermonkey](https://www.tampermonkey.net/) or
[Violentmonkey](https://violentmonkey.github.io/), then install the
[latest userscript](https://github.com/PiesP/yt-live-chat-overlay/releases/latest/download/yt-live-chat-overlay.user.js).

If an existing installation has a versioned `@downloadURL`, **Check for updates**
can fetch that old version again. After the release with the corrected header is
public, open the latest userscript link above once and confirm installation in
your manager. Future downloads then use the Latest release URL.

The userscript manager can check the metadata URL embedded in the script for
updates. Review an offered update in the manager. The script requests
`unsafeWindow` to observe YouTube's own chat fetches; review any permission
confirmation before approving the update.

### Chrome, Edge, or Brave extension

The release archive is an unpacked developer build; it is not installed from a
browser store and does not update automatically.

1. Download `yt-live-chat-overlay-chrome.zip` from the
   [latest release](https://github.com/PiesP/yt-live-chat-overlay/releases/latest).
2. Extract the archive to a permanent directory.
3. Open `chrome://extensions` and enable **Developer mode**.
4. Select **Load unpacked** and choose the extracted directory.

To update, replace the files in the same directory and reload the extension from
`chrome://extensions`. Check your saved settings after updating.

### Firefox extension

1. Download `yt-live-chat-overlay-firefox.zip` from the
   [latest release](https://github.com/PiesP/yt-live-chat-overlay/releases/latest).
2. Open `about:debugging#/runtime/this-firefox`.
3. Select **Load Temporary Add-on** and choose the ZIP.

This development installation is removed when Firefox restarts. Use the
userscript for a persistent installation.

## Use

Open a YouTube live stream, premiere, or replay with chat. The overlay starts
automatically. Select the gear button added to the player to configure display,
backlog, translation, performance, and accessibility options.

Comment text uses the saved font size in logical pixels rather than scaling with
the viewport. Your settings remain available after updating, but text may look
larger or smaller; adjust **Size (px)** in the comment settings if needed. The
existing **Lane Gap** setting controls separation between comments of different
heights. See the [rendering timing contract](./docs/rendering-timing.md) for the
spacing rules.

## Browser support

| Distribution | Support |
| --- | --- |
| Userscript | Latest stable desktop Chrome, Edge, Firefox, and Safari where Tampermonkey or Violentmonkey supports the browser |
| Chromium extension | Latest stable Chrome and Edge, developer mode; current compatible Chromium browsers such as Brave |
| Firefox extension | Latest stable Firefox with built-in data consent; temporary developer installation |

Manifest minimum versions are installation guards, not a promise to support
older releases. The Chromium minimum remains the API-compatible installation
floor; current-stable browsers are the supported runtime target.

Translation support is detected at runtime and is independent of this browser
policy. Translation requires the browser's built-in Translator API and support
for the selected language pair. Automatic source-language detection uses the
Language Detector API when available and otherwise falls back to in-browser
Unicode heuristics. The browser may download a required language model or
language pack. Without Translator, the overlay continues to work without
translation.

The Firefox extension requires Firefox 147 or later for native navigation
observation. Its built-in data consent was introduced in Firefox 140; see
[Privacy](./PRIVACY.md#firefox-data-consent) for the declared data types.
Use the latest stable Firefox release for normal use and release validation.

## Privacy and security

Chat parsing and rendering happen in the browser. The project does not operate
an analytics, telemetry, translation, or chat-processing server; normal YouTube
and Google media requests still occur. See [Privacy](./PRIVACY.md) for storage
and network details and [Security](./.github/SECURITY.md) for vulnerability
reports.

## Project documentation

One maintainer develops this project with AI assistance. External pull requests
and patches are not accepted.

See the [development guide](./CONTRIBUTING.md) for development setup and validation, and
the [extension guide](./extension/README.md) for extension architecture, builds,
and unpacked loading.

The [rendering timing contract](./docs/rendering-timing.md) describes reservation
safety, entry ordering, reflow capacity, and Worker recovery.

## Support

- Usage and troubleshooting: [Support](./SUPPORT.md)
- Bugs and feature requests: [GitHub Issues](https://github.com/PiesP/yt-live-chat-overlay/issues)
- Release history: [Changelog](./CHANGELOG.md)
- Vulnerabilities: [Security policy](./.github/SECURITY.md)

## License

Project code is available under the [MIT License](./LICENSE). The
[third-party notices](./THIRD_PARTY_NOTICES.txt) cover browser-core, bidi-js and
the Unicode data used by the renderer.

Recipients of the [v0.47.0 GitHub release](https://github.com/PiesP/yt-live-chat-overlay/releases/tag/v0.47.0)
can use these notices with the Chrome and Firefox ZIPs and the standalone
userscript. That release included the bidi-js MIT notice and omitted the
Unicode data notice. The project MIT text also applies to the userscript.
