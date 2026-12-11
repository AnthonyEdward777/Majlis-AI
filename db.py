"""PostgreSQL storage: users, meetings, per-speaker utterances and an audit log.

Connection comes from DATABASE_URL (environment or the gitignored .env file).
"""

import os
from pathlib import Path

import psycopg
from psycopg.rows import dict_row

ENV_FILE = Path(__file__).resolve().parent / ".env"


def _load_env_file():
    if not ENV_FILE.exists():
        return
    for line in ENV_FILE.read_text(encoding="utf-8").splitlines():
        key, sep, value = line.partition("=")
        if sep and not line.lstrip().startswith("#") and value.strip():
            os.environ.setdefault(key.strip(), value.strip())


_load_env_file()

SCHEMA = """
-- Matches the SRS ER diagram: Role, User, Meeting, Speaker, Transcript, Decision, Action_Item.
CREATE TABLE IF NOT EXISTS roles (
    id   SMALLINT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE
);
INSERT INTO roles (id, name) VALUES (1, 'Admin'), (2, 'Executive'), (3, 'Normal User')
ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS users (
    id            BIGSERIAL PRIMARY KEY,
    username      TEXT NOT NULL,
    email         TEXT NOT NULL DEFAULT '',
    password_hash TEXT NOT NULL,
    role_id       SMALLINT NOT NULL REFERENCES roles(id),
    -- A Normal User belongs to the team of one Executive (NULL for everyone else).
    executive_id  BIGINT REFERENCES users(id) ON DELETE SET NULL,
    is_active     BOOLEAN NOT NULL DEFAULT TRUE,
    failed_logins INTEGER NOT NULL DEFAULT 0,
    locked_until  TIMESTAMPTZ,
    last_login_at TIMESTAMPTZ,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS users_username_ci ON users (lower(username));
CREATE INDEX IF NOT EXISTS users_executive ON users (executive_id);

CREATE TABLE IF NOT EXISTS meetings (
    id              BIGSERIAL PRIMARY KEY,
    user_id         BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title           TEXT NOT NULL,
    audio_file      TEXT NOT NULL,  -- original file name; the recording itself is deleted after processing
    summary         TEXT NOT NULL DEFAULT '',
    duration_sec    REAL NOT NULL DEFAULT 0,
    alignment_error TEXT,
    upload_date     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS meetings_user ON meetings (user_id, upload_date DESC);

CREATE TABLE IF NOT EXISTS speakers (
    id            BIGSERIAL PRIMARY KEY,
    meeting_id    BIGINT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
    speaker_label TEXT NOT NULL  -- diarization label (SPEAKER_00) until a user renames it
);
CREATE INDEX IF NOT EXISTS speakers_meeting ON speakers (meeting_id);

-- One row per speaker turn: who said what, and when.
CREATE TABLE IF NOT EXISTS transcripts (
    id         BIGSERIAL PRIMARY KEY,
    meeting_id BIGINT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
    speaker_id BIGINT NOT NULL REFERENCES speakers(id) ON DELETE CASCADE,
    seq        INTEGER NOT NULL,
    text       TEXT NOT NULL,
    start_time REAL,
    end_time   REAL
);
CREATE INDEX IF NOT EXISTS transcripts_meeting ON transcripts (meeting_id, seq);

CREATE TABLE IF NOT EXISTS decisions (
    id          BIGSERIAL PRIMARY KEY,
    meeting_id  BIGINT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
    description TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS decisions_meeting ON decisions (meeting_id);

CREATE TABLE IF NOT EXISTS action_items (
    id                 BIGSERIAL PRIMARY KEY,
    meeting_id         BIGINT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
    description        TEXT NOT NULL,
    responsible_person TEXT NOT NULL DEFAULT '',
    deadline           TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS action_items_meeting ON action_items (meeting_id);

CREATE TABLE IF NOT EXISTS audit_log (
    id         BIGSERIAL PRIMARY KEY,
    at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    actor_id   BIGINT REFERENCES users(id) ON DELETE SET NULL,
    actor_name TEXT,
    action     TEXT NOT NULL,
    detail     TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS audit_at ON audit_log (at DESC);

-- Playback: the kept recording (a file name inside recordings/, NULL when not kept)
-- and each turn's word timings, [[start, end], ...] one pair per word of the aligned text.
ALTER TABLE meetings ADD COLUMN IF NOT EXISTS audio_path TEXT;
ALTER TABLE transcripts ADD COLUMN IF NOT EXISTS word_times JSONB;

-- Meeting chat: embedded pieces of each meeting, rebuilt when the meeting changes.
ALTER TABLE meetings ADD COLUMN IF NOT EXISTS chat_indexed BOOLEAN NOT NULL DEFAULT FALSE;
CREATE TABLE IF NOT EXISTS chat_chunks (
    id            BIGSERIAL PRIMARY KEY,
    meeting_id    BIGINT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
    transcript_id BIGINT REFERENCES transcripts(id) ON DELETE CASCADE,  -- NULL for summary/decision/action pieces
    text          TEXT NOT NULL,
    embedding     REAL[] NOT NULL
);
CREATE INDEX IF NOT EXISTS chat_chunks_meeting ON chat_chunks (meeting_id);

-- Knowledge graph: one person per account across meetings. voice is the person's saved
-- speaker fingerprint (ReDimNet2, L2-normalised), used to recognise them in later meetings.
CREATE TABLE IF NOT EXISTS people (
    id      BIGSERIAL PRIMARY KEY,
    user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name    TEXT NOT NULL,
    voice   REAL[]
);
CREATE INDEX IF NOT EXISTS people_user ON people (user_id);
ALTER TABLE speakers ADD COLUMN IF NOT EXISTS person_id BIGINT REFERENCES people(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS speakers_person ON speakers (person_id);

ALTER TABLE users ADD COLUMN IF NOT EXISTS company_title TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN IF NOT EXISTS voice_embedding REAL[];
ALTER TABLE users ADD COLUMN IF NOT EXISTS voice_model TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS voice_enrolled_at TIMESTAMPTZ;

ALTER TABLE meetings ADD COLUMN IF NOT EXISTS reviewer_id BIGINT REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE meetings ADD COLUMN IF NOT EXISTS insights_draft JSONB;
ALTER TABLE meetings ADD COLUMN IF NOT EXISTS insights_revision INTEGER NOT NULL DEFAULT 0;
ALTER TABLE meetings ADD COLUMN IF NOT EXISTS insights_published_revision INTEGER;
ALTER TABLE meetings ADD COLUMN IF NOT EXISTS insights_published_at TIMESTAMPTZ;
ALTER TABLE meetings ADD COLUMN IF NOT EXISTS insights_published_by TEXT;
ALTER TABLE action_items ADD COLUMN IF NOT EXISTS review_reference JSONB;
CREATE TABLE IF NOT EXISTS meeting_attendees (
    meeting_id BIGINT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
    user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    username TEXT NOT NULL,
    company_title TEXT NOT NULL,
    PRIMARY KEY (meeting_id, user_id)
);
CREATE INDEX IF NOT EXISTS meeting_attendees_user ON meeting_attendees (user_id, meeting_id);
CREATE TABLE IF NOT EXISTS meeting_insight_edits (
    meeting_id BIGINT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL,
    edited_by TEXT NOT NULL,
    edited_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    before_edit JSONB NOT NULL,
    after_edit JSONB NOT NULL,
    PRIMARY KEY (meeting_id, revision)
);

-- Preserve earlier generated lists as drafts and invalidate chat passages that included them.
UPDATE meetings m SET insights_draft = jsonb_build_object(
    'decisions', COALESCE((SELECT jsonb_agg(d.description ORDER BY d.id) FROM decisions d
                          WHERE d.meeting_id = m.id), '[]'::jsonb),
    'actionItems', COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'description', a.description, 'responsiblePerson', a.responsible_person, 'deadline', a.deadline
    ) ORDER BY a.id) FROM action_items a WHERE a.meeting_id = m.id), '[]'::jsonb)
), chat_indexed = FALSE WHERE m.insights_draft IS NULL;

-- Meetings without an executive reviewer need no review: show their AI lists as generated (read-only).
CREATE TEMP TABLE unreviewed ON COMMIT DROP AS
    SELECT id, insights_draft, insights_revision FROM meetings
    WHERE reviewer_id IS NULL AND insights_published_at IS NULL;
DELETE FROM decisions WHERE meeting_id IN (SELECT id FROM unreviewed);
DELETE FROM action_items WHERE meeting_id IN (SELECT id FROM unreviewed);
INSERT INTO decisions (meeting_id, description)
    SELECT u.id, d.value #>> '{}' FROM unreviewed u
    CROSS JOIN LATERAL jsonb_array_elements(COALESCE(u.insights_draft->'decisions', '[]'::jsonb)) WITH ORDINALITY d(value, n)
    ORDER BY u.id, d.n;
INSERT INTO action_items (meeting_id, description, responsible_person, deadline)
    SELECT u.id, a.value->>'description', COALESCE(a.value->>'responsiblePerson', ''), COALESCE(a.value->>'deadline', '')
    FROM unreviewed u
    CROSS JOIN LATERAL jsonb_array_elements(COALESCE(u.insights_draft->'actionItems', '[]'::jsonb)) WITH ORDINALITY a(value, n)
    ORDER BY u.id, a.n;
UPDATE meetings m SET insights_published_at = now(), insights_published_revision = u.insights_revision,
    chat_indexed = FALSE FROM unreviewed u WHERE m.id = u.id;
"""

# Databases created by the earlier prototype (users.is_admin, utterances) are rebuilt once.
# Only the prototype's tables are touched, and only when nothing real was stored in them.
LEGACY_CHECK = "SELECT to_regclass('utterances') IS NOT NULL AS legacy"

# Prototype users had users.is_admin; keep the accounts and give them a role.
USERS_UPGRADE = """
CREATE TABLE IF NOT EXISTS roles (id SMALLINT PRIMARY KEY, name TEXT NOT NULL UNIQUE);
INSERT INTO roles (id, name) VALUES (1, 'Admin'), (2, 'Executive'), (3, 'Normal User') ON CONFLICT DO NOTHING;
ALTER TABLE users ADD COLUMN IF NOT EXISTS email TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN IF NOT EXISTS role_id SMALLINT REFERENCES roles(id);
ALTER TABLE users ADD COLUMN IF NOT EXISTS executive_id BIGINT REFERENCES users(id) ON DELETE SET NULL;
UPDATE users SET role_id = CASE WHEN is_admin THEN 1 ELSE 3 END;
ALTER TABLE users ALTER COLUMN role_id SET NOT NULL;
ALTER TABLE users DROP COLUMN is_admin;
"""


def database_url():
    url = os.environ.get("DATABASE_URL")
    if not url:
        raise RuntimeError("DATABASE_URL is not set. Copy .env.example to .env and fill it in.")
    return url


def connect():
    # shortcut: one connection per call; add psycopg_pool when concurrency grows.
    # `with connect() as conn:` commits on success and rolls back on error.
    return psycopg.connect(database_url(), row_factory=dict_row)


def init_db():
    with connect() as conn:
        if conn.execute(LEGACY_CHECK).fetchone()["legacy"]:
            if conn.execute("SELECT count(*) AS n FROM meetings").fetchone()["n"]:
                raise RuntimeError("Old-format meetings found; export them before upgrading the schema.")
            conn.execute("DROP TABLE utterances, meetings CASCADE")
        has_is_admin = conn.execute(
            "SELECT EXISTS (SELECT 1 FROM information_schema.columns"
            " WHERE table_name = 'users' AND column_name = 'is_admin') AS x"
        ).fetchone()["x"]
        if has_is_admin:
            conn.execute(USERS_UPGRADE)
        conn.execute(SCHEMA)


def audit(conn, action, detail="", actor=None):
    """Record a security-relevant event. `actor` is a user row or None."""
    conn.execute(
        "INSERT INTO audit_log (actor_id, actor_name, action, detail) VALUES (%s, %s, %s, %s)",
        (actor["id"] if actor else None, actor["username"] if actor else None, action, detail),
    )
