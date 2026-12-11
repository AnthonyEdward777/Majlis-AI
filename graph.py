"""Knowledge graph across meetings: who attended which meeting, what was decided, who owns which task.

Each account keeps its own people. A speaker is linked to a person by saved voice fingerprint first
(the same enrollment the diarization already uses), then by name. Task owners are matched to people
when the graph is read, so edits and regenerated reports never leave stale links behind.
"""

import re

import numpy as np
from flask import Blueprint, g, jsonify, request

from accounts import READABLE_WHERE, _readable_args, member_required
from db import audit, connect

bp = Blueprint("graph", __name__)

# Cosine similarity of two 20 s ReDimNet2 fingerprints: same voice 0.83-0.93, different voices 0.32-0.36
# (measured on a real Arabic recording, 2026-12-10).
# shortcut: one fixed threshold; re-measure on more voices if people get merged or split wrongly.
VOICE_MATCH = 0.6
MAX_NAME = 80

_FOLD = str.maketrans({"أ": "ا", "إ": "ا", "آ": "ا", "ة": "ه", "ى": "ي", "ـ": None})
_DIACRITICS = re.compile(r"[ً-ْٰ]")


def norm(name):
    """Compare names loosely: case, spacing, Arabic diacritics and alef/ta-marbuta/ya variants."""
    return " ".join(_DIACRITICS.sub("", name or "").translate(_FOLD).casefold().split())


def same_name(a, b):
    """'Omar' matches 'Omar Khaled' (all words of the shorter name appear in the longer)."""
    a, b = set(norm(a).split()), set(norm(b).split())
    return bool(a and b) and (a <= b or b <= a)


def find_or_create_person(conn, owner_id, name, voice=None):
    people = conn.execute("SELECT id, name, voice FROM people WHERE user_id = %s ORDER BY id", (owner_id,)).fetchall()
    if voice is not None:
        voice = np.asarray(voice, dtype=np.float32)
        scored = [(float(voice @ np.asarray(p["voice"], dtype=np.float32)), p) for p in people if p["voice"]]
        score, best = max(scored, key=lambda s: s[0], default=(0.0, None))
        if best is not None and score >= VOICE_MATCH:
            return best["id"]
    for p in people:
        # Two saved voices that don't match are two people, even with the same name.
        if norm(p["name"]) == norm(name) and (voice is None or not p["voice"]):
            if voice is not None:
                conn.execute("UPDATE people SET voice = %s WHERE id = %s", (voice.tolist(), p["id"]))
            return p["id"]
    return conn.execute(
        "INSERT INTO people (user_id, name, voice) VALUES (%s, %s, %s) RETURNING id",
        (owner_id, name[:MAX_NAME], None if voice is None else voice.tolist()),
    ).fetchone()["id"]


def link_meeting(meeting_id, voices=None):
    """Link a saved meeting's speakers to people. voices: {speaker name: fingerprint list}."""
    voices = voices or {}
    with connect() as conn:
        _link_speakers(conn, "s.meeting_id = %(id)s", {"id": meeting_id}, voices)


def _link_speakers(conn, where, args, voices):
    rows = conn.execute(
        "SELECT s.id, s.speaker_label, m.user_id FROM speakers s JOIN meetings m ON m.id = s.meeting_id"
        " WHERE s.person_id IS NULL AND s.speaker_label <> 'UNKNOWN' AND " + where + " ORDER BY s.id", args
    ).fetchall()
    for r in rows:
        person = find_or_create_person(conn, r["user_id"], r["speaker_label"], voices.get(r["speaker_label"]))
        conn.execute("UPDATE speakers SET person_id = %s WHERE id = %s", (person, r["id"]))


def _owner_of(task_owner, attendees, everyone):
    """The one person a free-text task owner refers to: an attendee first, else anyone of the account."""
    for group in (attendees, everyone):
        hits = {p["id"] for p in group if same_name(task_owner, p["name"])}
        if len(hits) == 1:
            return hits.pop()
    return None


@bp.route("/api/graph")
@member_required
def get_graph():
    args = _readable_args()
    with connect() as conn:
        readable = "m.id IN (SELECT m.id FROM meetings m JOIN users u ON u.id = m.user_id" + READABLE_WHERE + ")"
        # Meetings saved before the graph existed get their speakers linked by name.
        _link_speakers(conn, readable, args, {})
        meetings = conn.execute(
            "SELECT m.id, m.title, m.upload_date, m.user_id, m.insights_published_at FROM meetings m JOIN users u ON u.id = m.user_id"
            + READABLE_WHERE + " ORDER BY m.upload_date", args).fetchall()
        ids = [m["id"] for m in meetings]
        published_ids = [m["id"] for m in meetings if m["insights_published_at"] is not None]
        owners = list({m["user_id"] for m in meetings})
        attended = conn.execute(
            "SELECT DISTINCT s.meeting_id, s.person_id FROM speakers s"
            " WHERE s.meeting_id = ANY(%s) AND s.person_id IS NOT NULL", (ids,)).fetchall()
        # Only people of accounts whose meetings this user can read.
        people = conn.execute("SELECT id, user_id, name FROM people WHERE user_id = ANY(%s) ORDER BY id",
                              (owners,)).fetchall()
        decisions = conn.execute("SELECT id, meeting_id, description FROM decisions WHERE meeting_id = ANY(%s)"
                                 " ORDER BY id", (published_ids,)).fetchall()
        tasks = conn.execute("SELECT id, meeting_id, description, responsible_person, deadline FROM action_items"
                             " WHERE meeting_id = ANY(%s) ORDER BY id", (published_ids,)).fetchall()

    owner_of_meeting = {m["id"]: m["user_id"] for m in meetings}
    by_id = {p["id"]: p for p in people}
    attendees = {}
    for a in attended:
        attendees.setdefault(a["meeting_id"], []).append(by_id[a["person_id"]])

    nodes, edges = [], []
    count = {}
    for a in attended:
        count[a["person_id"]] = count.get(a["person_id"], 0) + 1
        edges.append({"source": f"p{a['person_id']}", "target": f"m{a['meeting_id']}", "type": "ATTENDED"})
    for m in meetings:
        nodes.append({"id": f"m{m['id']}", "type": "meeting", "label": m["title"], "meetingId": str(m["id"]),
                      "date": int(m["upload_date"].timestamp() * 1000)})
    for d in decisions:
        nodes.append({"id": f"d{d['id']}", "type": "decision", "label": d["description"]})
        edges.append({"source": f"m{d['meeting_id']}", "target": f"d{d['id']}", "type": "DECIDED"})
    task_count = {}
    for t in tasks:
        nodes.append({"id": f"t{t['id']}", "type": "task", "label": t["description"],
                      "owner": t["responsible_person"], "deadline": t["deadline"]})
        edges.append({"source": f"m{t['meeting_id']}", "target": f"t{t['id']}", "type": "CREATED"})
        account = [p for p in people if p["user_id"] == owner_of_meeting[t["meeting_id"]]]
        person = _owner_of(t["responsible_person"], attendees.get(t["meeting_id"], []), account)
        if person:
            task_count[person] = task_count.get(person, 0) + 1
            edges.append({"source": f"t{t['id']}", "target": f"p{person}", "type": "ASSIGNED_TO"})
    for p in people:
        if p["id"] in count or p["id"] in task_count:
            nodes.append({"id": f"p{p['id']}", "type": "person", "label": p["name"], "personId": str(p["id"]),
                          "meetings": count.get(p["id"], 0), "tasks": task_count.get(p["id"], 0),
                          "mine": p["user_id"] == g.user["id"]})
    return jsonify({"nodes": nodes, "edges": edges})


def _own_person(conn, person_id):
    return conn.execute("SELECT id, name, voice FROM people WHERE id = %s AND user_id = %s",
                        (person_id, g.user["id"])).fetchone()


@bp.route("/api/people/<int:person_id>", methods=["PATCH"])
@member_required
def rename_person(person_id):
    name = " ".join(str((request.get_json(silent=True) or {}).get("name") or "").split())[:MAX_NAME]
    if not name:
        return jsonify({"error": "Enter a name."}), 400
    with connect() as conn:
        if not _own_person(conn, person_id):
            return jsonify({"error": "Person not found."}), 404
        conn.execute("UPDATE people SET name = %s WHERE id = %s", (name, person_id))
    return jsonify({"ok": True})


@bp.route("/api/people/<int:person_id>/merge", methods=["POST"])
@member_required
def merge_person(person_id):
    """Fold this person into another of the same account (two spellings of one name, or one voice twice)."""
    try:
        into = int((request.get_json(silent=True) or {}).get("into"))
    except (TypeError, ValueError):
        return jsonify({"error": "Choose who to merge with."}), 400
    with connect() as conn:
        source, target = _own_person(conn, person_id), _own_person(conn, into)
        if not source or not target or into == person_id:
            return jsonify({"error": "Person not found."}), 404
        conn.execute("UPDATE speakers SET person_id = %s WHERE person_id = %s", (into, person_id))
        if not target["voice"] and source["voice"]:
            conn.execute("UPDATE people SET voice = %s WHERE id = %s", (source["voice"], into))
        conn.execute("DELETE FROM people WHERE id = %s", (person_id,))
        audit(conn, "person_merged", f"{source['name']} -> {target['name']}", g.user)
    return jsonify({"ok": True})
