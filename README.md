# KotoImmerse — Local-First Japanese Immersion & Anki Sentence Mining Suite

A local-first Japanese immersion and Anki sentence-mining suite split into a local Python FastAPI backend and a Manifest V3 Chromium extension.

## Features

- **Multi-Platform Video Subtitle Overlay**: Shadow DOM subtitle overlay for **YouTube**, **Netflix** (automatic Japanese TTML/WebVTT capture & sync), **Crunchyroll**, **Prime Video**, **Disney+**, **Bilibili**, **NicoNico**, **Twitch**, **Vimeo**, **Abema**, **TVer**, generic HTML5 videos, and a built-in **Local Video Player** (`.mp4`/`.mkv`/`.webm` + `.srt`/`.vtt`/`.xml`).
- **Local GPU AI Subtitle Generation**: `faster-whisper` transcription (`auto`, `large-v3`, `anime-whisper`, `large-v3-turbo`, `kotoba-v2.2`) with Silero VAD and SudachiPy `SplitMode.C` bunsetsu-aware cue segmentation.
- **Interactive Japanese Dictionary & Word Tracking**: Kanji-aligned furigana, JMdict definitions, Kanjium pitch-accent SVG graphs, JPDB v2.2 frequency rankings, and AnkiConnect known/learning/unknown word syncing with $i+1$ sentence highlighting.
- **Webpage Text Scanner (Yomitan-Style)**: Hold `Shift` (configurable) and hover over Japanese text on any webpage to look up words, read contextual explanations, and mine sentences directly to Anki.
- **Batch Word Mining**: Paste a list of Japanese words in the **Batch add words** tab to automatically skip existing Anki cards, look up dictionary metadata, generate natural AI example sentences + neural Japanese sentence audio, and add them to Anki sequentially.
- **Migaku-Style Audio & Clean HD Screenshots**:
  - Real episode audio via **Tab Audio Capture** (`Alt+Shift+K`, adjustable padding buffer starting at `±500ms`), backend `ffmpeg` slicing, or live `<video>` buffer — never TTS on video cards.
  - Clean 720p HD screenshots with player controls and extension popups automatically hidden during capture, plus responsive card image styling for Lapis and custom note types.
- **AI Explain & AI Example Sentences**: Optional OpenAI-compatible LLM integration (defaults to Gemini `gemini-3.5-flash-lite` or any local Ollama endpoint) for contextual explanations and Migaku-style example sentences, translations, notes, and neural Japanese TTS sentence audio (`edge-tts` `ja-JP-NanamiNeural`) on word-only text cards.

---

## Project Structure

- `backend/` — FastAPI server (`faster-whisper`, `SudachiPy`, JMdict/Kanjium/JPDB SQLite dictionary, `ffmpeg`/`yt-dlp` audio slicing, `edge-tts`, LLM proxy, and folder watcher CLI).
- `extension/` — Chrome/Edge Manifest V3 extension (Preact + TypeScript + Vite + Tailwind + Shadow DOM).
- `start-backend.bat` — One-click Windows launcher that stops any stale port `8000` backend process and starts `uvicorn`.

---

## Setup

### Prerequisites

- **Python 3.12+** (CUDA GPU recommended for local Whisper transcription)
- **Node.js 20+** and `npm`
- **FFmpeg** on `PATH` (for media audio slicing/transcoding)
- **Anki Desktop** with the [AnkiConnect](https://ankiweb.net/shared/info/2055492159) add-on (`2055492159`)

### 1. Backend (`/backend`)

1. Create a virtual environment and install dependencies:
   ```powershell
   cd backend
   python -m venv .venv
   .\.venv\Scripts\python.exe -m pip install -r requirements.txt
   ```
2. Copy the environment template and configure your local settings:
   ```powershell
   copy .env.example .env
   ```
   Edit `backend/.env` (ignored by git — never commit API keys):
   - *(Optional)* Set `LLM_API_KEY` (e.g. from [Google AI Studio](https://aistudio.google.com/apikey) with `LLM_MODEL=gemini-3.5-flash-lite`) or point `LLM_BASE_URL` to a local Ollama server (`http://127.0.0.1:11434/v1`) for **Explain in Context**, **AI example**, and **Batch add words**.
   - *(Optional)* Set `HF_HOME`, `DICT_DIR`, `CACHE_DIR`, and `AUDIO_CACHE_DIR` if storing models/caches on another drive.
3. *(One-time)* Build the local JMdict + Kanjium + JPDB SQLite dictionary database:
   ```powershell
   .\.venv\Scripts\python.exe -m app.services.dictionary
   ```
4. Start the backend server:
   - **Windows 1-click:** double-click `start-backend.bat` in the repository root, or
   - **Manual:**
     ```powershell
     .\.venv\Scripts\python.exe -m uvicorn app.main:app --host 127.0.0.1 --port 8000
     ```

### 2. Chromium Extension (`/extension`)

```powershell
cd extension
npm install
npm run build
```

1. Open `chrome://extensions` (or `edge://extensions`) and enable **Developer mode**.
2. Click **Load unpacked** and select `extension/dist`.
3. Open **Anki Desktop** (with your profile loaded), click the **KotoImmerse** toolbar icon, configure your deck/note type (Lapis, Migaku, JPMN, or custom field mappings), and click **Sync**.

---

## Optional: Batch Folder Subtitle Watcher

Watch a folder and automatically generate `.ja.srt` subtitles for new video files:

```powershell
cd backend
.\.venv\Scripts\python.exe -m app.services.watcher "path\to\videos" --scan-existing -r
```

---

## Hotkeys

- `A` — Previous subtitle line (or restart current line if > 1.2s in)
- `S` — Replay current subtitle line
- `D` — Next subtitle line
- `Space` — Toggle play/pause
- `Esc` — Close open dictionary popup
- `Alt+Shift+K` — Toggle Tab Audio Capture on the active tab
- `Shift + Hover` — Scan Japanese text on any webpage (configurable in the popup)

---

## Development & Tests

```powershell
# Extension typecheck + build (app pages, content.js, netflixMainWorld.js, textScanner.js)
cd extension
npm run build

# Extension unit tests (Vitest + happy-dom)
npm test
```
