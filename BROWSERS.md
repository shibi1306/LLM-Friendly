# Browser Compatibility

This extension supports **Chrome** (Manifest V3) and **Firefox** (Manifest V2). Safari support has not been tested yet.

## Architecture

### API Layer
- Uses `browser.*` API namespace (WebExtensions standard)
- Chrome compatibility via lightweight polyfill in `src/polyfill.js`
- Firefox has native `browser.*` API support — polyfill is a no-op
- Platform-specific code in `src/platform.js` handles Chrome's offscreen API vs Firefox's direct background execution

### Build System
- **Webpack** builds distributions for each target
- Chrome: `dist/` (Manifest V3)
- Firefox: `dist-firefox/` (Manifest V2)

### Manifest
- **Chrome/Edge/Brave:** Standard Manifest V3 (`manifest.json`)
- **Firefox:** Manifest V2 (`manifest.firefox.json`) with `browser_specific_settings` for Gecko compatibility

## Browser-Specific Features

### File System Access API (Folder Picker)
The "Browse" button in settings uses the File System Access API:
- ✅ **Chrome/Edge/Brave:** `window.showDirectoryPicker()` — fully supported
- ❌ **Firefox:** Not available — manual folder path input is used instead

### Content Script Injection
Dynamic content script registration for custom websites:
- ✅ **Chrome/Edge/Brave:** `chrome.scripting.registerContentScripts()` (MV3)
- ✅ **Firefox:** `browser.scripting.registerContentScripts()` (requires `scripting` permission, Firefox 102+)

### Background Script
- **Chrome/Edge/Brave:** Service worker (MV3) with keepalive alarms and port connections to prevent idle termination
- **Firefox:** Non-persistent background page (`persistent: false`, MV2) — no keepalive needed

### OCR (Tesseract.js)
- **Chrome/Edge/Brave:** Runs in an offscreen document via `chrome.offscreen.*` API
- **Firefox:** Runs directly in the background page context, since Firefox MV2 background pages have full Worker and WebAssembly access

### PDF.js Worker
- All browsers use `pdf.worker.js` as a separate Web Worker

## Build Process

### Chrome/Chromium Browsers
```bash
npm run build:chrome
# Output: dist/
# Package: npm run package:chrome → llm-friendly-chrome.zip
```

### Firefox
```bash
npm run build:firefox
# Output: dist-firefox/
# Package: npm run package:firefox → llm-friendly-firefox.zip
```

### Safari (macOS only)
**Note:** Safari build process not yet tested
```bash
npm run build:chrome
xcrun safari-web-extension-converter dist \
  --app-name "LLM Friendly" \
  --bundle-identifier com.markitdown.converter \
  --macos-only
```

Then open the generated Xcode project and build.

## Testing

### Chrome/Edge/Brave
1. Build: `npm run build:chrome`
2. Open `chrome://extensions` (or `edge://extensions`)
3. Enable Developer mode
4. Load unpacked → select `dist/`

### Firefox
1. Build: `npm run build:firefox`
2. Open `about:debugging#/runtime/this-firefox`
3. Click "Load Temporary Add-on…"
4. Select `dist-firefox/manifest.json`

## Distribution

### Chrome Web Store
- Package: `llm-friendly-chrome.zip`
- Submit to: https://chrome.google.com/webstore/devconsole
- Works for Chrome, Edge, Brave, and other Chromium browsers

### Firefox Add-ons (AMO)
- Package: `llm-friendly-firefox.zip`
- Submit to: https://addons.mozilla.org/
- Firefox review required (typically 1-7 days)
- Requires `browser_specific_settings.gecko.id` in manifest

### Safari App Store
**Note:** Safari App Store submission not yet tested
- Requires Apple Developer account ($99/year)
- Must sign with Developer certificate
- Submit via App Store Connect
- Apple review required (typically 2-5 days)

## Known Limitations

### Firefox
- **Folder picker not supported:** `window.showDirectoryPicker()` is Chrome-only. Type the folder name manually in settings.
- **Scripting API:** Requires Firefox 102+. Custom site injection may not work on older versions.
- **Download folder restrictions:** Can only save to Downloads folder + subfolder (browser security).

### Chrome/Chromium Browsers
- **Download folder restrictions:** Can only save to Downloads folder + subfolder (browser security)
- **Content Security Policy:** Some chat sites may block extension scripts (rare)

## Permissions

### Chrome (Manifest V3)
| Permission | Purpose | Privacy Impact |
|------------|---------|----------------|
| `storage` | Save settings and conversion history | Local only, never synced |
| `downloads` | Save converted .md files | No data leaves browser |
| `activeTab` | Get current tab URL for site detection | Only when user clicks extension |
| `scripting` | Register content scripts on custom sites | Only on user-configured sites |
| `offscreen` | Run OCR and other background jobs safely | No data leaves browser |
| `alarms` | Keep service worker alive | No data access |

**No host permissions:** Extension only runs on preset chat sites + user-configured custom sites.

### Firefox (Manifest V2)
| Permission | Purpose | Privacy Impact |
|------------|---------|----------------|
| `storage` | Save settings and conversion history | Local only, never synced |
| `downloads` | Save converted .md files | No data leaves browser |
| `activeTab` | Get current tab URL for site detection | Only when user clicks extension |
| `tabs` | Send messages to content scripts | No browsing history access |
| `scripting` | Register content scripts on custom sites | Only on user-configured sites |
| `alarms` | Background task scheduling | No data access |

**Host permissions:** Specific chat site URLs (for content script injection).

## Development Tips

### Watch Mode
```bash
npm run dev          # Chrome (default)
npm run dev:firefox  # Firefox
```

Rebuilds on file changes. Reload extension in browser after rebuild.

### Debugging
- **Chrome/Edge/Brave:** Right-click extension icon → Inspect popup / Inspect views: service worker
- **Firefox:** Open `about:debugging#/runtime/this-firefox` → Inspect

## Source Code Notes

### Using browser.* API
All source files use `browser.*` instead of `chrome.*` to maintain cross-browser compatibility:

```javascript
// ✅ Correct (works everywhere - designed for cross-browser)
browser.runtime.sendMessage(...)
browser.storage.local.get(...)

// ❌ Wrong (Chrome-only)
chrome.runtime.sendMessage(...)
chrome.storage.local.get(...)
```

The polyfill in `src/polyfill.js` maps `browser` to `chrome` on Chromium browsers automatically.
On Firefox, `browser.*` is native — the polyfill is a no-op.

### Platform Abstraction
`src/platform.js` provides a unified interface for browser-specific features:

- `ensureOffscreenDocument(path)` — creates offscreen document (Chrome); no-op (Firefox)
- `closeOffscreenDocument()` — destroys the offscreen document (Chrome); no-op (Firefox)
- `hasOffscreenAPI()` — check if offscreen API is available
- `runOCRLocally(options)` — run Tesseract OCR directly (Firefox only)
- `downloadLangPackLocally(options)` — download OCR language pack (Firefox only)

### Import Order
Every entry point (`background.js`, `content.js`, `popup.js`, `options.js`) imports the polyfill first:

```javascript
import '../polyfill.js';  // MUST be first
import { convertFile } from '../converters/index.js';
```

## License & Attribution

This extension uses:
- **PDF.js** (Apache 2.0) - Mozilla
- **Mammoth.js** (BSD-2-Clause)
- **SheetJS** (Apache 2.0)
- **Turndown** (MIT)
- **pdfjs-dist** (Apache 2.0)
- **Tesseract.js** (Apache 2.0)

All libraries are compatible with Chrome Web Store, Firefox Add-ons, and Safari App Store policies.
