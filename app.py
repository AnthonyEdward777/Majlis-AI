
import os
import uuid
from datetime import timedelta
from functools import lru_cache
from pathlib import Path

import numpy as np
import soundfile as sf
import soxr
import torch
from flask import Flask, g, jsonify, render_template, request, send_from_directory
from transformers import AutoProcessor, CohereAsrForConditionalGeneration
from transformers.audio_utils import mel_filter_bank
from transformers.models.cohere_asr import feature_extraction_cohere_asr
from werkzeug.utils import secure_filename

import eagle_diar
import accounts
import chat
import graph
from db import audit, connect, init_db
from insights import generate_insights
from alignment import (
    align_transcript_words,
    assign_speakers_to_words,
    group_words_by_speaker_turn,
)


# --------------------------------------------------
# Flask application and configuration
# --------------------------------------------------

app = Flask(__name__)

PROJECT_DIR = Path(__file__).resolve().parent

app.secret_key = accounts.load_secret_key(PROJECT_DIR)
app.config["PERMANENT_SESSION_LIFETIME"] = timedelta(days=30)
app.config["SESSION_COOKIE_SAMESITE"] = "Lax"
init_db()
app.register_blueprint(accounts.bp)
app.register_blueprint(chat.bp)
app.register_blueprint(graph.bp)

UPLOAD_DIR = PROJECT_DIR / "uploads"
UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
accounts.RECORDINGS_DIR.mkdir(parents=True, exist_ok=True)

COHERE_MODEL_ID = "CohereLabs/cohere-transcribe-arabic-07-2026"

COHERE_MODEL_PATH = Path(
    os.environ.get(
        "COHERE_MODEL_PATH",
        str(
            PROJECT_DIR
            / "models"
            / "cohere-transcribe-arabic-07-2026"
        ),
    )
)

TRANSCRIPTION_LANGUAGE = os.environ.get("TRANSCRIPTION_LANGUAGE", "ar")  # the Arabic checkpoint was trained for "ar"
TRANSCRIBE_CHUNKS_PER_BATCH = 2  # audio chunks encoded together; raise it if you have spare RAM
DEVICE = "cuda" if torch.cuda.is_available() else "cpu"

MODEL_DTYPE = (
    torch.bfloat16 if DEVICE == "cuda" else torch.float32
)

SAMPLE_RATE = 16000

# EAGLE speaker enrollment limits (each person reads aloud for about 20 s).
MAX_SPEAKERS = 20
MIN_ENROLL_SECONDS = 3.0


# --------------------------------------------------
# Cohere audio feature-extraction compatibility
# --------------------------------------------------

class _NoNumbaLibrosa:
    """
    Cohere's feature extractor needs librosa.filters.mel.
    Use Transformers' mel filter implementation instead.
    """

    class filters:
        @staticmethod
        def mel(sr, n_fft, n_mels, fmin, fmax, norm):
            filters = mel_filter_bank(
                1 + n_fft // 2,
                n_mels,
                fmin,
                fmax,
                sr,
                norm=norm,
                mel_scale="slaney",
            )
            return filters.T.astype(np.float32)


feature_extraction_cohere_asr.librosa = _NoNumbaLibrosa


# --------------------------------------------------
# Audio loading for Cohere
# --------------------------------------------------

def load_audio(audio_path):
    """Load audio as mono, 16 kHz float32 audio."""

    audio, sample_rate = sf.read(
        audio_path,
        dtype="float32",
        always_2d=True,
    )

    # Convert stereo or multichannel audio to mono.
    audio = audio.mean(axis=1)

    # Resample when the input sample rate differs from 16 kHz.
    if sample_rate != SAMPLE_RATE:
        audio = soxr.resample(
            audio,
            sample_rate,
            SAMPLE_RATE,
        )

    return audio


# --------------------------------------------------
# Cohere ASR model
# --------------------------------------------------

@lru_cache(maxsize=1)
def get_transcription_components():
    """Load the Cohere processor and model once."""

    # Without a local copy, load from the Hugging Face cache (still offline).
    model_source = (
        COHERE_MODEL_PATH
        if COHERE_MODEL_PATH.is_dir()
        else COHERE_MODEL_ID
    )

    processor = AutoProcessor.from_pretrained(
    model_source,
    token=True,
    )

    model = CohereAsrForConditionalGeneration.from_pretrained(
    model_source,
    dtype=MODEL_DTYPE,
    token=True,
    )

    model = model.to(DEVICE).eval()

    return processor, model


def transcribe_audio(audio_path):
    """Transcribe the meeting audio using Cohere."""

    processor, model = get_transcription_components()

    audio = load_audio(audio_path)

    inputs = processor(
        audio,
        sampling_rate=SAMPLE_RATE,
        return_tensors="pt",
        language=TRANSCRIPTION_LANGUAGE,
    )

    audio_chunk_index = inputs.pop("audio_chunk_index", None)

    inputs = inputs.to(
        model.device,
        dtype=model.dtype,
    )

    # Long audio arrives as many chunks. Encoding them all at once needs memory
    # proportional to the recording length, so run a couple at a time.
    pieces = []
    with torch.inference_mode():
        for start in range(0, len(inputs["input_features"]), TRANSCRIBE_CHUNKS_PER_BATCH):
            batch = {
                name: value[start:start + TRANSCRIBE_CHUNKS_PER_BATCH]
                for name, value in inputs.items()
            }
            pieces.append(model.generate(**batch, max_new_tokens=448))

    if len(pieces) == 1:
        output_tokens = pieces[0]
    else:
        # Batches can stop at different lengths: pad to one width, then stack.
        width = max(piece.shape[1] for piece in pieces)
        output_tokens = torch.cat([
            torch.nn.functional.pad(
                piece, (0, width - piece.shape[1]), value=model.config.pad_token_id
            )
            for piece in pieces
        ])

    if audio_chunk_index is not None:
        decoded = processor.decode(
            output_tokens,
            skip_special_tokens=True,
            audio_chunk_index=audio_chunk_index,
            language=TRANSCRIPTION_LANGUAGE,
        )
    else:
        decoded = processor.decode(
            output_tokens,
            skip_special_tokens=True,
        )

    if isinstance(decoded, list):
        return " ".join(
            text.strip() for text in decoded
        ).strip()

    return decoded.strip()


# --------------------------------------------------
# EAGLE speaker diarization (enrolled voices)
# --------------------------------------------------

def diarize_audio(audio_path, enrollment_paths, voices=None, *, saved_voices=None):
    """Return speaker turns with start/end timestamps.

    enrollment_paths maps each speaker's name to a short recording of
    their voice; every detected turn is labelled with one of those names.
    """

    enrollments = {
        name: load_audio(path)
        for name, path in enrollment_paths.items()
    }

    for name, sample in enrollments.items():
        if len(sample) < MIN_ENROLL_SECONDS * SAMPLE_RATE:
            raise ValueError(
                f"The voice sample for {name} is shorter than "
                f"{MIN_ENROLL_SECONDS:g} seconds."
            )

    embed = eagle_diar.make_embedder(torch.device(DEVICE))
    new_vectors = {name: embed([sample])[0].tolist() for name, sample in enrollments.items()}
    if voices is not None:
        voices.update(new_vectors)
    return eagle_diar.diarize_vectors(load_audio(audio_path), {**(saved_voices or {}), **new_vectors}, embed)


def read_enrollment_form(form, files, *, allow_empty=False):
    """Read speaker names and voice samples from the upload form.

    Returns (speakers, error). speakers is a list of (name, file).
    """

    names = [name.strip() for name in form.getlist("speaker_name")]
    samples = files.getlist("speaker_sample")

    if not names and not allow_empty:
        return None, "Record a voice sample for at least one speaker."

    if len(names) > MAX_SPEAKERS:
        return None, f"At most {MAX_SPEAKERS} speakers are supported."

    if len(samples) != len(names) or not all(s and s.filename for s in samples):
        return None, "Every speaker needs a recorded voice sample."

    if not all(names):
        return None, "Every speaker needs a name."

    if len({name.casefold() for name in names}) != len(names):
        return None, "Speaker names must be different."

    return list(zip(names, samples)), None


@app.route("/api/admin/users/<int:user_id>/voice", methods=["POST"])
@accounts.admin_required
def enroll_user_voice(user_id):
    sample = request.files.get("voice")
    if sample is None or not sample.filename:
        return jsonify({"error": "Record or upload a voice sample."}), 400
    if sample.stream.seek(0, 2) > 25 * 1024 * 1024:
        return jsonify({"error": "Voice samples must be 25 MB or smaller."}), 400
    sample.stream.seek(0)
    try:
        info = sf.info(sample.stream)
        if not MIN_ENROLL_SECONDS <= info.duration <= 60:
            return jsonify({"error": "Voice samples must be between 3 and 60 seconds."}), 400
        sample.stream.seek(0)
        audio = load_audio(sample.stream)
    except (sf.LibsndfileError, ValueError):
        return jsonify({"error": "Upload a readable audio file such as WAV, MP3, FLAC or OGG."}), 400
    if sum(end - start for start, end in eagle_diar.energy_regions(audio)) < 2:
        return jsonify({"error": "The sample needs audible speech. Record one person in a quiet room."}), 400
    try:
        embedding = eagle_diar.make_embedder(torch.device(DEVICE))([audio])[0].tolist()
    except Exception:
        app.logger.exception("Voice enrollment failed")
        return jsonify({"error": "The speaker model could not enroll this voice."}), 503
    with connect() as conn:
        user = conn.execute(
            "UPDATE users SET voice_embedding = %s, voice_model = %s, voice_enrolled_at = now()"
            " WHERE id = %s RETURNING username",
            (embedding, eagle_diar.REDIMNET_MODEL, user_id),
        ).fetchone()
        if user is None:
            return jsonify({"error": "Account not found."}), 404
        audit(conn, "voice_enrolled", user["username"], actor=g.user)
    return jsonify({"ok": True})


@app.route("/api/directory")
@accounts.member_required
def speaker_directory():
    with connect() as conn:
        people = conn.execute(
            'SELECT id, username, company_title AS "companyTitle", role_id AS "roleId" FROM users'
            " WHERE is_active AND role_id IN (2, 3) AND voice_embedding IS NOT NULL AND voice_model = %s"
            " ORDER BY lower(username)", (eagle_diar.REDIMNET_MODEL,),
        ).fetchall()
    return jsonify(people)


def meeting_roster(form):
    values = form.getlist("attendee_id")
    if len(values) > MAX_SPEAKERS or any(not v.isascii() or not v.isdecimal() or len(v) > 18 for v in values):
        raise ValueError("Select valid attendees from the speaker directory.")
    ids = [int(v) for v in values]
    if len(ids) != len(set(ids)):
        raise ValueError("Each attendee can be added only once.")
    with connect() as conn:
        rows = conn.execute(
            "SELECT id, username, company_title, role_id, voice_embedding FROM users"
            " WHERE id = ANY(%s) AND is_active AND role_id IN (2, 3)"
            " AND voice_embedding IS NOT NULL AND voice_model = %s",
            (ids, eagle_diar.REDIMNET_MODEL),
        ).fetchall()
    by_id = {row["id"]: row for row in rows}
    if len(by_id) != len(ids):
        raise ValueError("Every registered attendee needs a current voice enrollment from an admin.")
    attendees = [by_id[i] for i in ids]
    executives = [a["id"] for a in attendees if a["role_id"] == accounts.EXECUTIVE]
    if g.user["role_id"] == accounts.EXECUTIVE and g.user["id"] not in executives:
        raise ValueError("Add yourself as an enrolled attendee before analyzing an executive meeting.")
    reviewer = form.get("reviewer_id", "")
    if reviewer:
        if reviewer not in {str(i) for i in executives}:
            raise ValueError("The reviewer must be an executive who attended the meeting.")
        return attendees, int(reviewer)
    if len(executives) > 1:
        raise ValueError("Choose which attending executive will review and publish this report.")
    return attendees, next(iter(executives), None)


# --------------------------------------------------
# Flask pages and JavaScript
# --------------------------------------------------

@app.route("/")
def index():
    return render_template("index.html")


@app.route("/script.js")
def script():
    return send_from_directory(
        str(PROJECT_DIR / "templates"),
        "script.js",
    )


# --------------------------------------------------
# Main meeting-analysis endpoint
# --------------------------------------------------

@app.route("/analyze", methods=["POST"])
@accounts.member_required
def analyze():
    file = request.files.get("audio")

    if not file or not file.filename:
        return jsonify({
            "error": "No audio file uploaded."
        }), 400

    # EAGLE needs every speaker's name and a short voice sample.
    try:
        attendees, reviewer_id = meeting_roster(request.form)
    except ValueError as error:
        return jsonify({"error": str(error)}), 400
    speakers, error = read_enrollment_form(request.form, request.files, allow_empty=bool(attendees))
    if error:
        return jsonify({"error": error}), 400
    saved_voices = {a["username"]: a["voice_embedding"] for a in attendees}
    speaker_names = [*saved_voices, *(name for name, _ in speakers)]
    if len(speaker_names) > MAX_SPEAKERS or len(speaker_names) != len({name.casefold() for name in speaker_names}):
        return jsonify({"error": f"Use up to {MAX_SPEAKERS} speakers with different names."}), 400

    # Generate a unique filename for the uploaded recording.
    extension = Path(
        secure_filename(file.filename)
    ).suffix

    filepath = UPLOAD_DIR / f"{uuid.uuid4().hex}{extension}"
    enrollment_paths = {}

    try:
        file.save(filepath)

        for name, sample in speakers:
            sample_path = UPLOAD_DIR / f"{uuid.uuid4().hex}.wav"
            enrollment_paths[name] = sample_path
            sample.save(sample_path)

        # Validate: the file must be readable audio that is not empty.
        try:
            info = sf.info(filepath)
        except Exception:
            return jsonify({"error": "That file isn't readable audio. Upload a WAV or MP3 recording."}), 400
        if info.frames == 0:
            return jsonify({"error": "The recording is empty."}), 400

        # ------------------------------------------
        # Step 1: Transcribe with Cohere
        # ------------------------------------------

        transcript = transcribe_audio(filepath)

        # ------------------------------------------
        # Step 2: Detect speaker turns with EAGLE
        # ------------------------------------------

        voices = {}
        speaker_segments = (
            diarize_audio(filepath, enrollment_paths, voices, saved_voices=saved_voices)
            if saved_voices else diarize_audio(filepath, enrollment_paths, voices)
        )

        # ------------------------------------------
        # Step 3: Summary, decisions and action items from the local LLM
        # ------------------------------------------

        # The model returns only these small fields, never the transcript itself:
        # asking it to rewrite the whole transcript made long recordings loop.
        insights = generate_insights(transcript)

        result = {
            "summary": insights["summary"],
            "decisions": insights["decisions"],
            "action_items": insights["action_items"],
            # Fallback display when word alignment fails.
            "transcript": [
                {"speaker": "UNKNOWN", "text": transcript}
            ],
        }

        # ------------------------------------------
        # Step 4: Align transcript words with audio
        # ------------------------------------------

        try:
            alignment_result = align_transcript_words(
                filepath,
                transcript,
            )

            # --------------------------------------
            # Step 5: Match words to speaker turns
            # --------------------------------------

            aligned_words = assign_speakers_to_words(
                alignment_result["words"],
                speaker_segments,
            )

            # --------------------------------------
            # Step 6: Group words by speaker turn
            # --------------------------------------

            result["speaker_transcript"] = (
                group_words_by_speaker_turn(
                    aligned_words,
                    speaker_segments,
                )
            )

            # Keep word-level results available for validation.
            result["word_alignment"] = (
                alignment_result["words"]
            )

            if alignment_result["skipped_words"]:
                result["alignment_warning"] = (
                    "Some transcript words could not be normalized: "
                    + ", ".join(
                        alignment_result["skipped_words"]
                    )
                )

        except Exception as error:
            # Alignment failure should not discard the summary.
            app.logger.exception(
                "Word alignment failed"
            )

            result["alignment_error"] = (
                f"{type(error).__name__}: {error}"
            )

            result["speaker_transcript"] = []

        # Preserve the original EAGLE segments and the enrolled names.
        result["speaker_segments"] = speaker_segments
        result["speakers"] = speaker_names

        # Save for the signed-in user; a database error must not discard the analysis.
        # The recording is kept for playback only when the user ticked "Keep recording".
        kept = None
        try:
            if request.form.get("keep_audio") == "1":
                kept = f"{uuid.uuid4().hex}{extension}"
                filepath.replace(accounts.RECORDINGS_DIR / kept)
            result["meeting_id"] = accounts.save_meeting(
                g.user["id"], file.filename, result, kept, attendees, reviewer_id,
            )
        except Exception:
            app.logger.exception("Saving the meeting failed")
            if kept:
                (accounts.RECORDINGS_DIR / kept).unlink(missing_ok=True)
        if "meeting_id" in result:
            try:
                graph.link_meeting(result["meeting_id"], voices)
            except Exception:  # the graph still links speakers by name when it is opened
                app.logger.exception("Linking speakers to people failed")

        result.pop("decisions", None)
        result.pop("action_items", None)
        return jsonify(result)

    except Exception as error:
        # Report other analysis errors to the frontend.
        app.logger.exception(
            "Meeting analysis failed"
        )

        return jsonify({
            "error": f"{type(error).__name__}: {error}"
        }), 500

    finally:
        # Delete the temporary recording and voice samples.
        filepath.unlink(missing_ok=True)

        for sample_path in enrollment_paths.values():
            sample_path.unlink(missing_ok=True)


# --------------------------------------------------
# Run the Flask application
# --------------------------------------------------

if __name__ == "__main__":
    app.run(port=int(os.environ.get("PORT", 5000)))
