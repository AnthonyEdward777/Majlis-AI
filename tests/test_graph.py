"""Knowledge graph: people across meetings, voice/name matching, task owners, permissions, merge."""

import unittest

import _testdb
from test_accounts import add_user, attendee, setup_admin, sign_in, user_id

import accounts
import graph
from db import connect


def meeting(owner, speakers, tasks=(), decisions=(), *, executive=None):
    return accounts.save_meeting(user_id(owner), f"{owner}.wav", {
        "summary": "", "decisions": list(decisions),
        "action_items": [{"description": d, "responsible_person": who, "deadline": ""} for d, who in tasks],
        "speaker_transcript": [{"speaker": s, "text": "hello", "start": i, "end": i + 1} for i, s in enumerate(speakers)],
    }, attendees=[attendee(owner), attendee(executive)] if executive else None,
        reviewer_id=user_id(executive) if executive else None)


def people_of(username):
    with connect() as conn:
        return conn.execute("SELECT id, name FROM people WHERE user_id = %s ORDER BY id", (user_id(username),)).fetchall()


class NameTests(unittest.TestCase):
    def test_arabic_variants_and_partial_names(self):
        self.assertEqual(graph.norm("  أَحمد  "), graph.norm("احمد"))
        self.assertTrue(graph.same_name("Omar", "omar khaled"))
        self.assertTrue(graph.same_name("فاطمة", "فاطمه"))
        self.assertFalse(graph.same_name("Omar", "Karim"))
        self.assertFalse(graph.same_name("", "Omar"))


class GraphTests(unittest.TestCase):
    """exec leads ann; bob is outside the team."""

    def setUp(self):
        _testdb.reset()
        self.admin = setup_admin()
        add_user(self.admin, "exec", roleId=2)
        add_user(self.admin, "ann", roleId=3, executiveId=user_id("exec"))
        add_user(self.admin, "bob", roleId=3)

    def graph_of(self, username):
        r = sign_in(username).get("/api/graph")
        self.assertEqual(r.status_code, 200)
        return r.get_json()

    def test_same_voice_is_one_person_across_meetings_even_renamed(self):
        a = meeting("ann", ["Omar", "Sara"])
        graph.link_meeting(a, {"Omar": [1.0, 0.0], "Sara": [0.0, 1.0]})
        b = meeting("ann", ["Omar K."])  # typed differently, same voice
        graph.link_meeting(b, {"Omar K.": [0.96, 0.28]})
        self.assertEqual([p["name"] for p in people_of("ann")], ["Omar", "Sara"])

    def test_same_name_different_voice_is_two_people(self):
        graph.link_meeting(meeting("ann", ["Ahmed"]), {"Ahmed": [1.0, 0.0]})
        graph.link_meeting(meeting("ann", ["Ahmed"]), {"Ahmed": [0.0, 1.0]})
        self.assertEqual(len(people_of("ann")), 2)

    def test_name_match_without_voice_and_tasks_link_to_owner(self):
        m = meeting("ann", ["Omar Khaled", "Sara"], tasks=[("Send the plan", "Omar"), ("Book a room", "Karim")],
                    decisions=["Raise the budget"], executive="exec")
        self.assertFalse(any(n["type"] in {"task", "decision"} for n in self.graph_of("ann")["nodes"]))
        self.assertEqual(sign_in("exec").post(f"/api/reports/{m}/insights", json={"revision": 0}).status_code, 200)
        data = self.graph_of("ann")  # links by name on first read
        nodes = {n["id"]: n for n in data["nodes"]}
        omar = next(n for n in data["nodes"] if n["type"] == "person" and n["label"] == "Omar Khaled")
        self.assertEqual(omar["meetings"], 1)
        self.assertEqual(omar["tasks"], 1)
        assigned = [e for e in data["edges"] if e["type"] == "ASSIGNED_TO"]
        self.assertEqual(len(assigned), 1)  # Karim is not a known person: the task keeps its free-text owner
        self.assertEqual(nodes[assigned[0]["source"]]["label"], "Send the plan")
        self.assertIn({"source": f"m{m}", "target": next(i for i, n in nodes.items() if n["type"] == "decision"),
                       "type": "DECIDED"}, data["edges"])

    def test_graph_follows_meeting_permissions(self):
        meeting("ann", ["Omar"], executive="exec")
        meeting("ann", ["Private Teammate"])
        meeting("bob", ["Secret Person"])
        labels = lambda u: {n["label"] for n in self.graph_of(u)["nodes"] if n["type"] == "person"}
        self.assertEqual(labels("ann"), {"Omar", "Private Teammate"})
        self.assertEqual(labels("exec"), {"Omar"})
        self.assertEqual(labels("bob"), {"Secret Person"})
        self.assertEqual(self.admin.get("/api/graph").status_code, 403)
        # The executive can see people in an attended meeting but cannot edit them.
        omar = next(n for n in self.graph_of("exec")["nodes"] if n["type"] == "person")
        self.assertFalse(omar["mine"])
        r = sign_in("exec").patch(f"/api/people/{omar['personId']}", json={"name": "X"})
        self.assertEqual(r.status_code, 404)

    def test_rename_and_merge(self):
        m = meeting("ann", ["Mohamed"], tasks=[("Call the bank", "Mohamed")], executive="exec")
        self.assertEqual(sign_in("exec").post(f"/api/reports/{m}/insights", json={"revision": 0}).status_code, 200)
        meeting("ann", ["محمد"])
        self.graph_of("ann")
        first, second = people_of("ann")
        ann = sign_in("ann")
        self.assertEqual(ann.patch(f"/api/people/{first['id']}", json={"name": "  "}).status_code, 400)
        self.assertEqual(ann.patch(f"/api/people/{first['id']}", json={"name": "Mohamed Ali"}).status_code, 200)
        self.assertEqual(ann.post(f"/api/people/{second['id']}/merge", json={"into": first["id"]}).status_code, 200)
        self.assertEqual(ann.post(f"/api/people/{first['id']}/merge", json={"into": first["id"]}).status_code, 404)
        person = next(n for n in self.graph_of("ann")["nodes"] if n["type"] == "person")
        self.assertEqual((person["label"], person["meetings"]), ("Mohamed Ali", 2))
        self.assertEqual(person["tasks"], 1)  # "Mohamed" still matches "Mohamed Ali"
        # bob cannot merge ann's people
        self.assertEqual(sign_in("bob").post(f"/api/people/{first['id']}/merge", json={"into": first["id"]}).status_code, 404)


if __name__ == "__main__":
    unittest.main()
