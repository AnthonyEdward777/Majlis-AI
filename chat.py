"""Ask the local LLM about meetings.

Two scopes, one engine:
- this meeting: the whole transcript goes to the model (no retrieval needed, nothing is lost);
- all my meetings: retrieval over every meeting the user may read, then the model answers from the top pieces.
Every answer cites numbered sources ([3]) that map back to a meeting and, for transcript lines, a line.
"""

import re

import numpy as np
import ollama
from flask import Blueprint, jsonify, request

import accounts
from db import connect
from insights import MODEL, context_size

bp = Blueprint("chat", __name__)

EMBED_MODEL = "bge-m3"  # multilingual (Arabic + English) embeddings, runs in Ollama
TOP_K = 12
MAX_QUESTION = 1000
HISTORY_TURNS = 6
MAX_ANSWER_TOKENS = 700

SYSTEM = """You answer questions about meetings. Use only the numbered sources below.
After every fact, cite the source number(s) in square brackets, like [3] or [2][5].
If the sources don't answer the question, say so plainly; never guess or invent.
Answer in the language of the question. Keep names and quotes in the language they were spoken.

Sources:
{sources}"""

CITATION = re.compile(r"\[(\d+(?:\s*[,،]\s*\d+)*)\]")


def _clock(seconds):
    if seconds is None:
        return ""
    seconds = int(seconds)
    return f"{seconds // 60}:{seconds % 60:02d}"


def _history():
    """Earlier turns of this conversation, as sent by the page (checked: roles, types, length)."""
    turns = (request.get_json(silent=True) or {}).get("history") or []
    clean = [{"role": t["role"], "content": t["content"][:4000]} for t in turns
             if isinstance(t, dict) and t.get("role") in ("user", "assistant") and isinstance(t.get("content"), str)]
    return clean[-HISTORY_TURNS:]


def _question():
    q = (request.get_json(silent=True) or {}).get("question")
    return q.strip()[:MAX_QUESTION] if isinstance(q, str) else ""


def cited_numbers(answer, available):
    """Source numbers the answer cites, in order of first use; numbers that weren't offered are dropped."""
    seen = []
    for group in CITATION.findall(answer):
        for n in re.split(r"\s*[,،]\s*", group):
            n = int(n)
            if n in available and n not in seen:
                seen.append(n)
    return seen


def _answer(question, sources):
    """sources: list of (text_for_model, citation_dict). Returns the JSON response."""
    numbered = "\n".join(f"[{i}] {text}" for i, (text, _) in enumerate(sources, 1))
    messages = [{"role": "system", "content": SYSTEM.format(sources=numbered or "(none)")},
                *_history(), {"role": "user", "content": question}]
    try:
        reply = ollama.chat(
            model=MODEL, messages=messages,
            options={"num_ctx": context_size(" ".join(m["content"] for m in messages)),
                     "num_predict": MAX_ANSWER_TOKENS},
            keep_alive=0,  # free the GPU: an analysis may need it next
        )
    except Exception as error:
        return jsonify({"error": f"The local AI model could not be reached ({type(error).__name__})."}), 502
    answer = reply["message"]["content"].strip()
    by_number = {i: c for i, (_, c) in enumerate(sources, 1)}
    return jsonify({"answer": answer,
                    "citations": [{"n": n, **by_number[n]} for n in cited_numbers(answer, by_number)]})


# ---------- this meeting ----------

@bp.route("/api/reports/<int:meeting_id>/chat", methods=["POST"])
@accounts.member_required
def chat_meeting(meeting_id):
    question = _question()
    if not question:
        return jsonify({"error": "Type a question."}), 400
    with connect() as conn:
        meeting = accounts._full_meeting(conn, meeting_id)  # None unless this user may read it
    if meeting is None:
        return accounts._not_found()
    sources = []
    for line in meeting["lines"]:
        sources.append((f"{_clock(line['start'])} {line['speaker']}: {line['text']}",
                        _line_citation(meeting["id"], meeting["title"], line)))
    extras = [f"Summary: {meeting['summary']}"] if meeting["summary"] else []
    extras += [f"Decision: {d}" for d in meeting["decisions"]]
    extras += [f"Action item: {a['description']} (responsible: {a['responsiblePerson'] or '-'},"
               f" deadline: {a['deadline'] or '-'})" for a in meeting["actionItems"]]
    sources += [(text, {"meetingId": meeting["id"], "title": meeting["title"], "lineId": None, "text": text})
                for text in extras]
    return _answer(question, sources)


def _line_citation(meeting_id, title, line):
    return {"meetingId": str(meeting_id), "title": title, "lineId": line["id"], "speaker": line["speaker"],
            "start": line["start"], "end": line["end"], "text": line["text"]}


# ---------- all my meetings (retrieval) ----------

def embed(texts):
    vectors = ollama.embed(model=EMBED_MODEL, input=texts, keep_alive=0)["embeddings"]
    return [list(map(float, v)) for v in vectors]


def index_meeting(conn, meeting_id):
    """(Re)build one meeting's search pieces unless they are current. Runs inside the caller's transaction."""
    meeting = conn.execute("SELECT title, summary, chat_indexed, insights_published_at FROM meetings WHERE id = %s FOR UPDATE",
                           (meeting_id,)).fetchone()  # the row lock stops two requests indexing it twice
    if meeting is None or meeting["chat_indexed"]:
        return
    lines = conn.execute(
        "SELECT t.id, s.speaker_label AS speaker, t.text FROM transcripts t JOIN speakers s ON s.id = t.speaker_id"
        " WHERE t.meeting_id = %s ORDER BY t.seq", (meeting_id,)).fetchall()
    pieces = []
    for i, line in enumerate(lines):
        # Embed each line with its neighbours: short turns ("yes, agreed") mean little alone.
        around = [f"{l['speaker']}: {l['text']}" for l in lines[max(0, i - 1):i + 2]]
        pieces.append((line["id"], f"{meeting['title']}\n" + "\n".join(around)))
    if meeting["summary"]:
        pieces.append((None, f"{meeting['title']}\nSummary: {meeting['summary']}"))
    if meeting["insights_published_at"]:
        for d in conn.execute("SELECT description FROM decisions WHERE meeting_id = %s", (meeting_id,)):
            pieces.append((None, f"{meeting['title']}\nDecision: {d['description']}"))
        for a in conn.execute("SELECT description, responsible_person, deadline FROM action_items WHERE meeting_id = %s",
                              (meeting_id,)):
            pieces.append((None, f"{meeting['title']}\nAction item: {a['description']}"
                                 f" (responsible: {a['responsible_person'] or '-'}, deadline: {a['deadline'] or '-'})"))
    conn.execute("DELETE FROM chat_chunks WHERE meeting_id = %s", (meeting_id,))
    if pieces:
        vectors = embed([text for _, text in pieces])
        with conn.cursor() as cur:
            cur.executemany(
                "INSERT INTO chat_chunks (meeting_id, transcript_id, text, embedding) VALUES (%s, %s, %s, %s)",
                [(meeting_id, tid, text, vec) for (tid, text), vec in zip(pieces, vectors)])
    conn.execute("UPDATE meetings SET chat_indexed = TRUE WHERE id = %s", (meeting_id,))


def rank(question_vector, chunks, question, k=TOP_K):
    """Cosine similarity, nudged up for chunks that contain a word of the question (names, numbers)."""
    if not chunks:
        return []
    matrix = np.array([c["embedding"] for c in chunks], dtype=np.float32)
    q = np.array(question_vector, dtype=np.float32)
    scores = matrix @ q / (np.linalg.norm(matrix, axis=1) * np.linalg.norm(q) + 1e-9)
    words = {w for w in re.findall(r"\w+", question.casefold()) if len(w) >= 3}
    for i, c in enumerate(chunks):
        text = c["text"].casefold()
        scores[i] += 0.05 * min(3, sum(w in text for w in words))
    return [chunks[i] for i in np.argsort(-scores)[:k]]


# Same permission clause as the reports API, applied inside the query: unreadable meetings never leave the database.
READABLE_CHUNKS = (
    "SELECT c.meeting_id, c.transcript_id, c.text, c.embedding, m.title, m.upload_date,"
    " t.start_time, t.end_time, t.text AS line_text, s.speaker_label"
    " FROM chat_chunks c JOIN meetings m ON m.id = c.meeting_id JOIN users u ON u.id = m.user_id"
    " LEFT JOIN transcripts t ON t.id = c.transcript_id LEFT JOIN speakers s ON s.id = t.speaker_id"
    + accounts.READABLE_WHERE
)


@bp.route("/api/chat", methods=["POST"])
@accounts.member_required
def chat_all():
    question = _question()
    if not question:
        return jsonify({"error": "Type a question."}), 400
    args = accounts._readable_args()
    try:
        with connect() as conn:
            # shortcut: indexes stale meetings on the first question after a change; move to a background job
            # if users have hundreds of unindexed meetings at once.
            stale = conn.execute("SELECT m.id FROM meetings m JOIN users u ON u.id = m.user_id"
                                 + accounts.READABLE_WHERE + " AND NOT m.chat_indexed", args).fetchall()
            for row in stale:
                index_meeting(conn, row["id"])
        with connect() as conn:
            # shortcut: scores every readable chunk in Python; switch to pgvector when this gets slow.
            chunks = conn.execute(READABLE_CHUNKS, args).fetchall()
        top = rank(embed([question])[0], chunks, question)
    except Exception as error:
        return jsonify({"error": f"The local AI model could not be reached ({type(error).__name__})."}), 502

    sources = []
    for c in top:
        when = c["upload_date"].strftime("%Y-%m-%d")
        if c["transcript_id"]:
            text = f"Meeting \"{c['title']}\" ({when}) {_clock(c['start_time'])} {c['speaker_label']}: {c['line_text']}"
            cite = {"meetingId": str(c["meeting_id"]), "title": c["title"], "lineId": c["transcript_id"],
                    "speaker": c["speaker_label"], "start": c["start_time"], "end": c["end_time"],
                    "text": c["line_text"]}
        else:
            body = c["text"].split("\n", 1)[-1]
            text = f"Meeting \"{c['title']}\" ({when}) {body}"
            cite = {"meetingId": str(c["meeting_id"]), "title": c["title"], "lineId": None, "text": body}
        sources.append((text, cite))
    return _answer(question, sources)
