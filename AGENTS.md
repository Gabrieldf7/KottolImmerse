# AGENTS.md

## Verification
- Extension typecheck + build: `cd extension && npm run build` (runs `tsc --noEmit` and the four vite builds into `extension/dist`: app pages, `content.js`, `netflixMainWorld.js`, `textScanner.js`)
- Extension unit tests: `cd extension && npm test` (vitest + happy-dom, `src/**/*.test.ts`)
- Backend: use `backend/.venv/Scripts/python.exe` (run from `backend/`); settings come from `backend/.env` (audio cache lives at `AUDIO_CACHE_DIR`, not `backend/data`)

## Notes
- Sentence audio on video-mined Anki cards must always come from the real media (tab capture, backend ffmpeg slice, or live `<video>` buffer) — never TTS.
- The webpage text scanner (`src/content/textScanner/`, all-URLs content script) mines text cards via `src/core/textMiner.ts`; regular text-mined cards leave `SentenceAudio`/`Picture` empty, while AI-generated example sentences (`ai-sentence` tag) synthesize neural Japanese TTS `SentenceAudio` for the generated sentence via `fetchTtsAudioViaWorker`.
- The repo mixes LF and CRLF files; preserve each file's existing line endings when editing.
- AI card fields (Migaku-style): when the mined line is just the word (`isWordOnlyLine` in `src/core/aiCardFields.ts`, toggle `anki.aiFillWordOnly`) or the popup's "AI example" was used, `resolveAiCardFields`/`applyAiCardFields` in `ankiMiner.ts` fill Sentence/SentenceFurigana, translation (mapped `sentenceTranslation` field, else appended to the explanation field), notes and a definition fallback from backend `POST /api/card-ai/generate`; such notes get the `ai-sentence` tag (keeping real-media `SentenceAudio` on video cards, and using TTS `SentenceAudio` on text-mined cards).
- Batch word mining: the popup's "Batch add words" opens `src/pages/batch/` (a full tab so a run survives the popup closing). `mineBatchWord` in `src/core/batchMiner.ts` processes words sequentially: tokenize -> `findCards` skip if the mapped word field already has a note -> dictionary lookup -> `requestAiCardFields` (no source line) -> `mineTextToAnki` with the AI preset (word audio + TTS `SentenceAudio`, `ai-sentence` tag). A failed AI call fails the word rather than adding a sentence-less card. The card's word is always the typed text.
