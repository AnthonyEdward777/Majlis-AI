# Majlis AI — development handoff

Internal notes for the four of us (Anthony, Vincent, Zein, Malek). These describe the code on `main` as of
2026-11-21 (commit `6e1c0da`). The task board is `docs/TASKS.md`. Setup is covered by `docs/DATABASE.md` and
by the README on the submission branch. This file is left out of the submission branch (`vincent/submission`).

## 1. Architecture

One Flask app (`app.py`) serves the pages and the API. Everything runs on the local machine and no external
AI API is called.

| File | Role |
|---|---|
| `app.py` | Flask app, the Cohere ASR loader, and `/analyze` (the whole pipeline) |
| `accounts.py` | Blueprint: login, logout, first-run setup, roles, teams, the reports API, the admin API, and saving meetings |
| `db.py` | PostgreSQL connection (psycopg 3), `.env` loading, the schema (`init_db()` runs at startup), `audit()` |
| `eagle_diar.py` | EAGLE-Diar speaker diarization: energy gate, sliding windows, ReDimNet2 embeddings, cosine match to enrolled voices |
| `alignment.py` | Word alignment: torchaudio `MMS_FA` plus uroman romanization; assigns words to speaker turns |
| `insights.py` | Ollama (`qwen2.5:7b-instruct`) returns the summary, decisions and action items as schema-constrained JSON |
| `docx_export.py` | DOCX report writer (standard library only, Arabic written right-to-left) |
| `chat.py` | Blueprint: "Ask" chat. This meeting = whole transcript to Qwen; all my meetings = `bge-m3` retrieval over `chat_chunks`, filtered by the same `READABLE_WHERE` as the reports. Answers cite numbered sources. Needs `ollama pull bge-m3` |
| `graph.py` | Blueprint: People page (knowledge graph). Links speakers to people by saved voice fingerprint, then name; matches free-text task owners to people on read; rename and merge people. Same `READABLE_WHERE` permissions |
| `templates/index.html`, `templates/script.js` | Single-page app (`script.js` is served at `/script.js`) |
| `templates/login.html`, `static/auth.css` | Sign-in and first-run setup page |
| `static/vendor/` | GSAP, Lucide and fonts served locally, so the UI works offline (a test enforces this) |

## 2. The `/analyze` pipeline, in order

1. **Upload and validation.** One meeting recording with up to 20 speakers. Select employees who attended
   from the directory of voices enrolled by an admin. Guest speakers use a name and a per-meeting sample.
   The uploader selects the reviewer when several executives attended. Files go to `uploads/` under random
   names and are deleted in `finally` unless the meeting recording was kept for playback.
2. **ASR.** `transcribe_audio()` in `app.py` uses the Cohere checkpoint `CohereLabs/cohere-transcribe-arabic-07-2026`
   through `transformers` (`CohereAsrForConditionalGeneration`). Audio is loaded as mono 16 kHz
   (`soundfile` + `soxr`). Chunks are encoded `TRANSCRIBE_CHUNKS_PER_BATCH=2` at a time to cap memory. The
   model is read from `models/cohere-transcribe-arabic-07-2026` (override with `COHERE_MODEL_PATH`); if that
   folder is missing, it falls back to the Hugging Face cache (`token=True`, so `huggingface-cli login` is needed once).
   A small class replaces librosa's mel filter with the transformers implementation (to avoid numba).
3. **Diarization.** `eagle_diar.diarize()`: speech regions come from frame RMS energy (0.2 s frames, -55 dBFS).
   A 2 s window around every 0.5 s step is embedded with ReDimNet2-B6, and each step takes the most similar
   enrolled speaker. Same-speaker turns less than 1.2 s apart are joined. It never invents a speaker. ReDimNet2 is loaded with
   `torch.hub.load("PalabraAI/redimnet2", ...)`, which **needs internet the first time** (cached in
   `~/.cache/torch/hub`). `EAGLE_MODEL` env var picks the size (default `b6`).
4. **Insights.** `generate_insights(transcript)`. The model returns only the summary, decisions and action
   items (description, responsible person, deadline), never the transcript, because rewriting long
   transcripts made it loop. `keep_alive=0` unloads it afterwards to free about 5 GB for alignment.
   A broken reply falls back to summary-only.
5. **Alignment.** `align_transcript_words()`: digits are spelled out as Arabic words (`num2words`) and each word is
   romanized with uroman. MMS_FA emissions are computed in 30 s windows with 1 s of context on each side, so memory
   stays flat. If alignment fails, the summary is still returned, with `alignment_error` set.
6. **Speaker transcript.** `assign_speakers_to_words()` and `group_words_by_speaker_turn()`.
7. **Save.** `accounts.save_meeting()`. A database error is logged and the analysis is still returned.

## 3. Languages, as implemented

- ASR is **one Arabic checkpoint run with `language="ar"`** (env `TRANSCRIPTION_LANGUAGE`). There is **no
  dialect-specific handling** (Egyptian, Gulf or otherwise), and nothing detects the dialect.
- English inside Arabic speech depends on the model. Fully English meetings are **not supported or tested**.
- The LLM prompt accepts "Arabic, English or a mix" and answers in the transcript's main language.
- The UI is bilingual-aware (`dir="auto"` on mixed fields).

## 4. What is NOT in the app (do not claim it)

- **Whisper / WhisperX:** not used. The `faster-whisper` models in the local HF cache are leftovers.
- **pyannote:** removed when T-001 landed. What's left: a mock in `tests/_testdb.py`, and old reports in the
  UI that use `SPEAKER_00` labels.
- **WER/DER evaluation:** there is no evaluation code in this repo. The "10.0 % DER vs 24.4 % pyannote"
  figure in `eagle_diar.py` comes from the external benchmark (`diar-bench/run_eagle.py`, not in this repo).
- **Standalone VAD:** none. The EAGLE energy gate does this job.

## 5. Database

PostgreSQL 17. The schema is in `db.py` and described in `docs/DATABASE.md`. Tables: `roles`, `users`,
`meetings`, `speakers`, `transcripts`, `decisions`, `action_items`, `audit_log`. Roles: 1 Admin, 2 Executive,
3 Normal User. Admins can't upload or read meetings.
The first visit shows a one-time setup page that creates the admin.

Admins can set company job titles independently of account permissions. They can record or upload a short
voice sample. The employee account stores its ReDimNet2 embedding and enrollment date.
Team membership grants no report access. Executives need an attendee entry even for their own uploads.
Reports created before attendee tracking have no executive reviewer. The selected attending executive can
edit the private draft and publish it. Other readers see the last published version and its edit history.

## 6. Environment

- Python venv in `.venv/` (`pip install -r requirements.txt`). PyTorch with CUDA if there is a GPU; otherwise
  it runs on CPU.
- `.env` (copy `.env.example`): `DATABASE_URL`, `TEST_DATABASE_URL` (the DB name must end in `_test`).
- `.secret_key` is created on first run (gitignored).
- Ollama running with `ollama pull qwen2.5:7b-instruct`.
- Vincent's machine: Postgres from the zip in `C:\dev\majlis-postgres`. Start it with
  `powershell -File C:\dev\majlis-postgres\start.ps1`.
- Personal editor and tool settings stay out of git through each person's own `.git/info/exclude`, not `.gitignore`.

## 7. Run and debug

```powershell
powershell -File C:\dev\majlis-postgres\start.ps1   # or your own Postgres
.venv\Scripts\python.exe app.py                      # http://localhost:5000  (PORT env var overrides)
.venv\Scripts\python.exe -m pytest tests/ -q         # 40 tests, needs Postgres + TEST_DATABASE_URL
```

- If tests hang at collection for minutes, Postgres isn't running (psycopg `ConnectionTimeout`).
- The tests mock torch, transformers, ollama and torchaudio (`tests/_testdb.py`). `test_alignment_windows.py`
  runs real torch in a subprocess. **No test loads the real models.** Check the pipeline with a real recording in the UI.
- Analysis errors are logged with `app.logger.exception` and returned as `{"error": ...}`.
- A test fails if a page links to an external URL (offline UI).

## 8. Tests that exist

`test_accounts.py` (login, lockout, roles, teams, permissions per role pair, audit log, CSRF origin check,
local-assets-only page), `test_app.py` (ASR chunking, `/analyze` validation and cleanup, enrollment, saving,
numbers to Arabic words), `test_eagle_diar.py` (energy regions, windows, merging, labelling), `test_insights.py` (JSON
parsing), `test_alignment_windows.py` (windowed emissions equal a single pass).
Status on 2026-11-21: **40 passed** on `main`.

## 9. Progress, known issues, next steps

Done: the SRS functional requirements 1–24 listed in `docs/SRS-ALIGNMENT.md`.

Known issues:
- `docs/TASKS.md` still shows T-001 as `in-progress`, but EAGLE-Diar is merged (2d123eb). Anthony should tick it.
- The first run needs internet for ReDimNet2 (torch.hub) and MMS_FA, which conflicts with the "fully offline" goal.
  Fix: pre-download them and point to local copies.
- `app.py.before_alignment.bak` and `templates/script.js.before_alignment.bak` are migration leftovers
  (removed on the submission branch only).
- `tests/_testdb.py` still mocks `pyannote.audio` (harmless).
- No LICENSE file. Check the licenses of the vendored assets (GSAP, Lucide, Inter, Cairo) and the models
  (the Cohere checkpoint, MMS_FA, ReDimNet2, Qwen2.5).
- English or mixed meetings are untested. There is no WER/DER evaluation of the full app.

Possible next steps (the team decides; add them to `docs/TASKS.md` before starting):
- Measure WER on Arabic test recordings and DER on the app's own output.
- Make the first run fully offline (local ReDimNet2 and MMS_FA paths).
- Decide how English and code-switched meetings are handled.

## 10. Submission branch

`vincent/submission` (worktree `C:\dev\Majlis-AI-submission`) = `main` + README, minus the two `.bak` files,
`docs/TASKS.md` and this file. **Never merge it into `main`.** To rebuild it after `main` moves on, branch from
`main` again and repeat those changes.
