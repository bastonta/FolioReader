# Folio Reader — Project Rules & Guidelines

Welcome to **Folio Reader**, a modern, high-performance, cross-platform e-book reader application designed for desktop (Linux, Windows, macOS) and mobile (Android). Built with **Tauri v2**, **React 19**, **TypeScript**, and a native **Rust runtime**, Folio Reader operates both as a standalone local reader and as an offline-first companion client for the [Folio](https://github.com/bastonta/folio) digital library ecosystem.

This document serves as the single source of truth for architecture, coding conventions, and operational rules for both human developers and AI assistants working in this repository.

---

## 1. Project Architecture & Workspace Layout

Folio Reader combines a React 19 SPA frontend with a multi-threaded Rust core managed through Tauri v2 IPC:

```text
FolioReader/
├── src/                          # Frontend Application (React 19 + TypeScript + Vite)
│   ├── api/                      # Remote Folio REST client & token lifecycle
│   │   ├── authApi.ts            # Login, 2FA, session verify, token refresh
│   │   ├── client.ts             # HTTP transport & header handling
│   │   ├── libraryApi.ts         # Remote library catalog & book download API
│   │   ├── profileApi.ts         # User profile and 2FA settings
│   │   └── tokenManager.ts       # In-memory access token cache
│   ├── components/               # React UI Components
│   │   ├── common/               # Modals, settings dialogs, theme switches
│   │   ├── library/              # LibraryView, BrowseView, FolderStackCover, BookCard
│   │   └── reader/               # FoliateReader, FootnoteModal, ReaderControls, ReaderSidebar
│   ├── context/                  # Application React contexts (Auth, Settings, Theme)
│   ├── foliate-js/               # Vendored Foliate.js reading engine (EPUB, MOBI, PDF, CBZ)
│   ├── libs/                     # Self-contained modules (edgeTTS.ts: Microsoft Edge read-aloud protocol; edgeVoices.ts: generated voice list)
│   ├── services/                 # Frontend bridge services (dbService, syncService, storageService)
│   ├── types/                    # Shared TypeScript interfaces (books, annotations, progress, IPC)
│   └── utils/                    # Formatting, file size, gesture, and debounce utilities
├── src-tauri/                    # Native Rust Core (Tauri v2 + Tokio + SQLite)
│   ├── Cargo.toml                # Rust dependencies & release profile optimizations
│   └── src/
│       ├── lib.rs                # Tauri plugin registrations, app data dir resolution, invoke handlers
│       ├── main.rs               # Executable desktop entrypoint
│       ├── auth_proxy.rs         # Reqwest client with native cookie-jar for resilient auth sessions
│       ├── chapters_book.rs      # Chapters books: chapter-by-chapter download/update of the whole book or single volumes
│       ├── chapters_epub.rs      # EPUB 3 builder for Chapters books (chapters → XHTML, nav, OPF, manifest, CFI helpers)
│       ├── db.rs                 # Embedded SQLite (sqlx) schema, migrations, and local CRUD
│       ├── fs_manager.rs         # Local book scanning, streaming downloads, custom font management
│       ├── reader_commands.rs    # Tauri IPC invoke commands bridging frontend to SQLite & Sync
│       ├── sync_manager.rs       # Bi-directional cloud sync engine, conflict resolution & offline queue
│       ├── tts/                  # Offline text-to-speech: Silero voice pack from the Folio server, ONNX Runtime synthesis,
│       │                         #   text normalization (numbers, Roman numerals) and silero-stress port
│       └── audio_tracks.rs       # Audiobooks read aloud on the Folio server, downloaded for offline listening
├── package.json                  # Node dependencies & frontend scripts
├── vite.config.ts                # Vite bundler configuration
└── tsconfig.json                 # TypeScript compiler configuration
```

---

## 2. Core Architectural & Synchronization Principles

### A. Offline-First Synchronization

- **Local SQLite as Immediate Source of Truth**: Every user action (reading position updates, bookmarks, highlights, and notes) is written immediately to the local SQLite database (`folio_local.db`) via `db.rs`.
- **Background Sync Queue**:
  - When the device is online, changes are debounced and synchronized bi-directionally with the Folio server.
  - When offline or disconnected, modifications are flagged in the local database and processed automatically once connectivity is restored (`sync_all_pending`).
  - When pulling progress from the server, the client resolves conflicts by comparing timestamps (`updated_at`).

### B. Secure Rust Auth Proxy (`auth_proxy.rs`)

- Standard WebViews (especially on Android) have strict cross-origin cookie restrictions and ephemeral storage.
- Authentication requests (login, 2FA, token refresh, and logout) are routed through the native Rust `AuthHttpClient` which maintains a persistent in-memory cookie jar and passes Bearer access tokens to the frontend.

### C. Reading Engine & Location Precision (`foliate-js`)

- EPUB rendering is powered by `foliate-js`.
- Reading progress and bookmarks are tracked using **EPUB Canonical Fragment Identifiers (CFI)** (e.g. `epubcfi(/6/8!/4/2/1:0)`).
- When communicating with the Folio server, positions are submitted with format negotiation (CFI or CFL) to ensure cross-device consistency with KOReader (`FolioSync`).

### D. Books Without a File (`Chapters` Kind)

- Folio stores some books as separate chapters (`kind = "Chapters"`); they have no file and `/download` answers `409`. The core downloads the chapters (`GET /books/{id}/chapters`, `/chapters/{chapterId}`, `/images/{file}`, `/cover`) and builds a local EPUB (`chapters_book.rs`, `chapters_epub.rs`): one `ch-<chapterId>.xhtml` per chapter, nothing but chapters in the spine, and `META-INF/folio-chapters.json` listing what the file holds. Running the download again updates the file, reusing unchanged chapters and illustrations. The layout is shared with the server compiler and FolioSync — change it in all three together.
- **Copies**: a book can be downloaded whole (one file) or one volume at a time (`GET /books/{id}/volumes`, `/chapters?volume=N`): every volume is a file of its own (`{name} - Vol 03.epub`, title `{title} — Том 3`, series metadata, manifest fields `volume` / `chaptersBefore` / `bookChapters`) that is updated independently. A file is the copy of (book, volume) only if its manifest says so; copies never overwrite one another.
- **Bookkeeping** (`db.rs`): `chapter_copies` records which part of which server book a local file holds, `chapter_copy_chapters` its chapter order. Reading state of a copy (progress, recent entry, bookmarks, annotations, sessions) is stored under its **local id only** — never under the server id, which several copies share (`related_row_ids`). Books downloaded as files keep the "local id or server id" lookup.
- **Sync** (`sync_manager.rs`): the position goes to the server as `ch:<chapterId>`. A volume copy translates between its own scale and the whole book: percentages (`chaptersBefore`, chapters in the copy, `bookChapters`), the read flag (finishing a volume finishes the book only if it is the last one, and never clears the flag), and the spine index of bookmarks and annotations (shifted by `chaptersBefore`; server items outside the copy are ignored, never deleted).

### E. Read Aloud (`tts.rs`, `services/ttsPlayer.ts`, `services/edgeTtsClient.ts`, `audio_tracks.rs`, `services/serverTtsPlayer.ts`)

- **Engine** (`tts/`): Silero TTS v5_ru (5 voices: xenia, baya, kseniya, aidar, eugene; 48 kHz) and silero-stress 1.5, converted to ONNX by `folio/tools/silero_export` and run with `ort` (`=2.0.0-rc.15`). `silero.rs` does what the Python package does around its graphs: duration rules (`duration_frames`, the speed is its `durs_rate`), length regulator, ISTFT (`realfft`). `stress.rs` (+ `bert.rs`) is a port of silero-stress: phrase rules, then the BERT homograph solver (inputs padded to the longest homograph of the sentence, as the Python batch is — the padding changes the result), then the n-gram accentor; keep its quirks, the pack's `fixtures.json` (outputs of the original Python models) checks it: `FOLIO_SILERO_PACK=<pack dir> cargo test tts -- --include-ignored`. The pipeline is `normalize` → `SileroVoice::prepare` (lower case, the model's symbols only) → `Stress::apply` → `SileroVoice::synthesize`, text longer than 400 symbols in pieces.
- **Normalization** (`normalize.rs`, `numerals.rs`): Silero reads only Russian letters, so numbers, dates, times, units, `№`/`§` and common abbreviations become words. Numerals agree by rules, not a morphological analyzer: a written ending (`5-го`, `XX-м`, `1990-х`), a known noun after them (`NOUNS`: год, век, глава, …; Arabic digits only when the noun is not in the form a count would put it in — `5 лет`, `три года` stay cardinals), an adjective + noun (`II мировой войны`), the noun or name before a Roman numeral (`NOUNS_BEFORE_ROMAN`, `name_form` with a list of feminine names), a month (`1 мая`), a unit, the preposition. Roman numerals without such context are cardinals, and letter strings like `CD`/`MC`/`XL` without I/V/X stay letters. Cardinals are always nominative. Add cases to the tests in `normalize.rs`.
- **Voices** (one pack, `PACK_ID` = `silero-v5-ru`): the Folio server lists it (`GET /api/tts/device-models`, from `TTS_DEVICE_MODELS_PATH`); the frontend downloads it file by file with a fresh token each (`tts_download_pack_file`: staging dir `{base}/tts/.silero-v5-ru.download/`, SHA-256 checked, intact files kept so a retry resumes), then `tts_install_pack` moves it to `{base}/tts/silero-v5-ru/` with its `manifest.json`. A server pack with a higher `version` is offered as an update. Installing or deleting removes the Piper voices of earlier builds (`{base}/tts/voices`, `espeak-ng-data`). Without a server the panel can only explain where the voices come from; an installed pack works offline. English text: `deviceSynthesize` throws `TtsUnsupportedLanguageError` unless the book marks the passage Russian.
- **Synthesis**: `tts_synthesize` returns raw PCM (`u32` LE sample rate + mono `f32` LE samples) that the frontend plays with the Web Audio API. The engine (all sessions) is loaded on first use and serves one synthesis at a time.
- **Playback**: `TtsPlayer` drives foliate-js `TTS` (`view.initTTS('sentence')`): one utterance per sentence mark, two sentences synthesized ahead, sentence highlight via the CSS Custom Highlight API. foliate-js TTS knows the marks of one block at a time, so the next block is read only after `setMark` of the last sentence of the current one.
- **Edge voices** (`libs/edgeTTS.ts`, `services/edgeTtsClient.ts`, `components/reader/EdgeTtsSection.tsx`): the `edge` engine (`ReaderSettings.ttsEngine`), offered with or without a server and never chosen by default (the text goes to Microsoft). `TtsPlayer` reads with it sentence by sentence like with the device voices: its `synthesize` option returns PCM (`TtsAudio`) or an encoded `Blob` (Edge MP3), decoded with `decodeAudioData` before playback. `edgeTTS.ts` is FolioReader's own implementation of the Edge Read Aloud protocol (`Sec-MS-GEC` v2 token, `wss://api.msedgeservices.com`, one connection per sentence, LRU of 200 results + in-flight dedupe); do not paste code from other clients into it (readest is AGPL, FolioReader MIT). When Edge breaks, compare the wire values (Edge version, endpoint, token algorithm) with rany2/edge-tts. The voice list `libs/edgeVoices.ts` is generated from Microsoft's own list: `node scripts/update-edge-voices.mjs`. The socket goes through `tauri-plugin-websocket` (Rust, `websocket:default` capability) because Edge checks `Origin`, `User-Agent` and `Cookie`, which a WebView WebSocket cannot set — so Edge voices do not work in the browser preview (`npm run dev`). The speed goes into the SSML `prosody rate`; one voice per language (`ttsEdgeVoiceRu` / `ttsEdgeVoiceEn`, `EDGE_DEFAULT_VOICES` when unset). A sentence answered without audio is skipped; a failed connection stops playback with `EdgeTtsUnavailableError`.
- **Android**: desktop builds link ONNX Runtime statically (`ort` `download-binaries`); Android uses `load-dynamic`: `build.rs` downloads the official `onnxruntime-android` `.aar` (`ORT_ANDROID_VERSION`, SHA-256 pinned) into `target/<triple>/` and copies `libonnxruntime.so` into `gen/android/app/src/main/jniLibs/<abi>/` (ignored by git); `tts/onnx.rs` loads it with `ort::init_from`. Upgrading `ort` may need a newer AAR (its `api-*` feature is the minimum ONNX Runtime).
- **Server voices** (`services/serverTtsPlayer.ts`, `components/reader/ServerTtsSection.tsx`, `api/audioApi.ts`): the second engine of the panel (`ReaderSettings.ttsEngine`, `resolveTtsEngine`). It reads a section (the spine document on screen) block by block with the blocks of `utils/textBlocks.ts` — a **copy** of the Folio web client's `web/src/utils/textBlocks.ts` (the DOM port of the server's `cfl::epub_text`); keep the copies the same. Audio of a section: a downloaded track, else `POST /tts/synthesize` per block (prefetched two ahead), else the track on the server. EPUB tracks number manifest paragraphs by block index; tracks of a `Chapters` book number them by the chapter's `content` and are matched to the local `<h2>` + `<p>` blocks by text (`matchParagraphs`), keyed by the `ch-<chapterId>.xhtml` name of the spine item. Audio plays from blob URLs: the CSP allows no remote media and the server wants the token in a header. `apiFetch` aborts after 10 s unless given a signal, so synthesis requests always pass one.
- **Downloaded audio** (`audio_tracks.rs`, `services/audioDownloads.ts`): tracks of `GET /books/{id}/audio` are kept per server book in `{base}/audio/{serverBookId}/` (`{trackId}.{format}`, `{trackId}.json` manifest, `tracks.json` index of the server's track objects). Track ids are immutable on the server, so a present file is never fetched again; a newer track of the same section, voice and format replaces the old one. Volume copies share their book's audio (the panel offers only the tracks of the copy's chapters). `cargo test audio_tracks -- --include-ignored` with `FOLIO_AUDIO_TEST_URL` / `_TOKEN` / `_BOOK` checks a download against a live server.

### F. Platform-Native Integrations

- **Android Navigation**: Uses hardware back button handlers (`useBackButton`) to dismiss modals, drawers, and reader views before allowing the app to background.
- **Dynamic Status Bar**: Updates system UI colors on mobile to match the active reader theme (`Light`, `Sepia`, `Gray`, `Dark`, `Solarized`).
- **Storage Paths**: Base directories are dynamically resolved using `get_app_base_dir()` (`app_local_data_dir()` or `dev_data/` in development).

---

## 3. Essential CLI Commands

Run commands from the repository root:

### Frontend (React & TypeScript)

```bash
# Install frontend dependencies
npm install

# Start Vite dev server for browser preview
npm run dev

# Typecheck and build the production bundle
npm run build
```

### Tauri Desktop (Linux, Windows, macOS)

```bash
# Run desktop development application
npm run tauri:dev

# Build release desktop bundle (deb, rpm, AppImage, msi, dmg)
npm run tauri build
```

### Tauri Mobile (Android)

```bash
# Run Android app on connected device / emulator
npm run tauri:android:dev

# Build Android release APK (aarch64)
npm run tauri:android:build:dev
```

### Rust Core (`src-tauri`)

```bash
# Fast check of the Tauri Rust core
cargo check --manifest-path src-tauri/Cargo.toml

# Lint Rust code with Clippy
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets

# Format Rust code
cargo fmt --manifest-path src-tauri/Cargo.toml

# Run Rust unit tests (SQLite CRUD, sync queue, book checks)
cargo test --manifest-path src-tauri/Cargo.toml
```

---

## 4. Coding Conventions & Best Practices

### A. TypeScript & React

- **Strict Type Safety**: Do not use `any`. Always define explicit interfaces in `src/types/` for data models and Tauri IPC payloads.
- **IPC Invocations**: Encapsulate all `invoke(...)` calls in `src/services/` or `src/api/` rather than calling `invoke` raw inside UI components.
- **Debounced Updates**: Debounce rapid reader events (page turns, scrubber drag, resize) before dispatching SQLite or network updates.
- **Sanitize HTML**: Always sanitize user notes, HTML book descriptions, and footnote contents using `DOMPurify` before injecting with `dangerouslySetInnerHTML`.

### B. Rust Core (`src-tauri/src/`)

- **Error Resilience**: Never use `unwrap()` or `expect()` inside IPC command handlers. Return `Result<T, String>` so that errors are passed gracefully as rejected Promises to the frontend.
- **Database Migrations**: SQLite schema changes in `db.rs` must include migration steps (`CREATE TABLE IF NOT EXISTS`, `ALTER TABLE ... ADD COLUMN ...` with existence checks).
- **Asynchronous Execution**: Perform all file I/O, network requests, and database queries asynchronously via `tokio`.

---

## 5. AI Assistant Operating Guidelines

When modifying code in this repository:

1. **Dual-Stack Verification**: Any modification that affects IPC contracts or data structures requires verifying both sides:
   - Run `npm run build` to verify TypeScript types and JSX compilation.
   - Run `cargo check --manifest-path src-tauri/Cargo.toml` to verify Rust code.
   - Run `cargo test --manifest-path src-tauri/Cargo.toml` if modifying `db.rs` or `sync_manager.rs`.
2. **Preserve Offline Capability**: Never write code that assumes network connectivity is guaranteed. The reader must always remain functional offline.
3. **Preserve Documentation Integrity**: Do not remove existing code comments, docstrings, or test cases unless directly replaced by updated architectural patterns.
4. **Git Commit Style**: Use Conventional Commits with appropriate scopes:
   - `feat(reader): ...`, `fix(sync): ...`, `feat(library): ...`, `fix(auth): ...`, `chore(release): ...`.
5. **Releases & Versioning**: Follow Keep a Changelog in `CHANGELOG.md` and use the `.agents/skills/release` skill when preparing releases and cutting tags (`vX.Y.Z`).
   - Follow **Variant 1 (Clean Release without `-dev` in Git)**: commit exact clean versions in `package.json`, `src-tauri/Cargo.toml`, and `src-tauri/tauri.conf.json`, tag the release commit, and do not make subsequent commits adding `-dev`.
   - Differentiate debug/development builds dynamically at runtime via `import.meta.env.DEV` (`IS_DEBUG`) and `cfg!(debug_assertions)` rather than dirtying tracked version strings.
