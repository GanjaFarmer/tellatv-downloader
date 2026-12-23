# Tella Video Downloader

A Chromium Manifest V3 extension (`v4.0.16`) that saves videos locally as MP4 files directly in your browser.

## Install

- **Microsoft Edge:** [Microsoft Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/cbpjmfjmbaaacjineedolhnbaodjpcpc)
- **Firefox:** [Firefox Add-ons](https://addons.mozilla.org/en-US/firefox/addon/tellatv-downloader/)
- **Chrome, Brave, Opera, Vivaldi (Manual install):** `tellatv-downloader-v4.0.16.zip` from [GitHub Releases](https://github.com/GanjaFarmer/tellatv-downloader/releases) — see *Loading Unpacked Locally*.

## How Tella Recordings Are Captured

Tella hosts screen recordings, walkthroughs, and team clips via adaptive HLS and progressive video streams. This Manifest V3 extension detects playable streams on Tella share pages you can access and saves them locally as standard MP4 files.

### What It Does

- **Adaptive quality selection:** lists detected stream resolutions on Tella video pages so you can save the quality you need.
- **Local HLS-to-MP4 muxing:** fetches playlists and video segments locally in your browser—recordings are never uploaded to external servers.
- **Works with shared & authenticated links:** supports Tella recordings you already have access to view in your browser session.
- **Progress & completion alerts:** live download progress inside the popup plus desktop completion notifications.

## Repository Layout

```text
.
├── extension/                     # Unpacked MV3 extension (load this folder directly)
│   ├── manifest.json              # v4.0.16
│   ├── background-enhanced.js       # Service worker and download handling
│   ├── popup.html                   # Toolbar popup and account activation
│   └── icons/
├── scripts/package-extension.mjs  # Manifest validator and ZIP release packager
├── CHANGELOG.md
└── LICENSE
```

## Loading Unpacked Locally

1. Download `tellatv-downloader-v4.0.16.zip` from [GitHub Releases](https://github.com/GanjaFarmer/tellatv-downloader/releases), or build it from this checkout:
   ```bash
   node scripts/package-extension.mjs
   ```
2. Extract the archive to a local folder (or point your browser directly at `extension/`).
3. Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select the folder.
4. Open a Tella video link you have access to, play or load the recording, and click the toolbar extension icon to save it as MP4.

## Permissions

- **Host permissions:** `https://api.github.com/*`, `https://auth.serp.co/*`, `https://www.tella.tv/*`, `https://*.tella.tv/*`, `https://prod-stream.tella.tv/*`
- `downloads`
- `activeTab`
- `storage`
- `tabs`
- `scripting`
- `offscreen`
- `cookies`
- `declarativeNetRequestWithHostAccess`

## Links

- Product page: https://serp.store
- Support: https://serp.store/support
- Privacy policy: https://apps.serp.co/privacy
