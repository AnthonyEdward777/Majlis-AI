import importlib
import unittest

import _testdb

app = importlib.import_module("app")

from db import connect  # noqa: E402

PASSWORD = "correct-horse-battery"


def post_json(client, method, url, body=None):
    return client.open(url, method=method, json=body)


def setup_admin(name="boss"):
    c = app.app.test_client()
    c.post("/register", data={"username": name, "password": PASSWORD, "confirm": PASSWORD})
    return c


def add_user(admin, name, roleId=3, **extra):
    return post_json(admin, "POST", "/api/admin/users", {"username": name, "password": PASSWORD, "roleId": roleId, **extra})


def user_id(name):
    with connect() as conn:
        return conn.execute("SELECT id FROM users WHERE username = %s", (name,)).fetchone()["id"]


def attendee(name, company_title=""):
    return {"id": user_id(name), "username": name, "company_title": company_title}


LINES = [{"speaker": "SPEAKER_00", "start": 0, "end": 3, "text": "hi"}]


def sign_in(name, password=PASSWORD):
    c = app.app.test_client()
    c.post("/login", data={"username": name, "password": password})
    return c


class AccountTests(unittest.TestCase):
    def setUp(self):
        _testdb.reset()

    def test_everything_requires_login(self):
        setup_admin()
        c = app.app.test_client()
        self.assertEqual(c.get("/").headers["Location"], "/login")
        self.assertEqual(c.get("/api/reports").status_code, 401)
        self.assertEqual(c.post("/analyze").status_code, 401)
        self.assertEqual(c.get("/api/admin/overview").status_code, 401)

    def test_page_loads_only_local_assets(self):
        import re
        html = setup_admin().get("/").get_data(as_text=True)
        self.assertEqual(re.findall(r"(?:src|href)=[\"']https?://", html), [])
        c = app.app.test_client()
        for path in re.findall(r"(?:src|href)=[\"'](/static/vendor/[^\"']+)", html):
            self.assertEqual(c.get(path).status_code, 200, path)

    def test_login_page_script_is_valid_javascript_text(self):
        # Jinja escapes quotes inside <script>; that once broke the sign-in loading state.
        setup_admin()
        html = app.app.test_client().get("/login").get_data(as_text=True)
        script = html.split("<script>")[1].split("</script>")[0]
        self.assertNotIn("&#", script)
        self.assertNotIn("&quot;", script)

    def test_report_list_carries_speaker_names_for_dashboard_and_search(self):
        admin = setup_admin()
        add_user(admin, "dana")
        dana = sign_in("dana")
        import accounts
        accounts.save_meeting(user_id("dana"), "m.wav", {"speaker_transcript": LINES, "summary": "s"})
        listed = dana.get("/api/reports").get_json()
        self.assertEqual(listed[0]["speakerNames"], ["SPEAKER_00"])

    def test_first_run_setup_then_registration_closes(self):
        c = app.app.test_client()
        self.assertEqual(c.get("/login").headers["Location"], "/register")
        c.post("/register", data={"username": "boss", "password": PASSWORD, "confirm": PASSWORD})
        self.assertEqual(c.get("/api/admin/overview").status_code, 200)
        other = app.app.test_client()
        r = other.post("/register", data={"username": "intruder", "password": PASSWORD, "confirm": PASSWORD})
        self.assertEqual(r.headers["Location"], "/login")
        self.assertEqual(sign_in("intruder").get("/api/reports").status_code, 401)

    def test_admin_creates_users_and_reports_stay_private(self):
        admin = setup_admin()
        self.assertEqual(add_user(admin, "worker").status_code, 201)
        self.assertEqual(add_user(admin, "WORKER").status_code, 409)  # usernames are case-insensitive
        worker = sign_in("worker")
        self.assertEqual(worker.get("/api/admin/overview").status_code, 403)
        self.assertEqual(post_json(worker, "POST", "/api/admin/users", {"username": "x" * 5, "password": PASSWORD, "roleId": 3}).status_code, 403)

        import accounts
        with connect() as conn:
            uid = conn.execute("SELECT id FROM users WHERE username = 'worker'").fetchone()["id"]
        mid = accounts.save_meeting(uid, "a.wav", {"summary": "s", "speaker_transcript": [
            {"speaker": "SPEAKER_00", "start": 0, "end": 3, "text": "hi"}]})
        self.assertEqual(len(worker.get("/api/reports").get_json()), 1)
        self.assertEqual(admin.get("/api/reports").status_code, 403)  # admins manage accounts, not meetings
        self.assertEqual(admin.get(f"/api/reports/{mid}").status_code, 403)
        add_user(admin, "peer")
        self.assertEqual(sign_in("peer").get(f"/api/reports/{mid}").status_code, 404)  # another normal user
        self.assertEqual(worker.get(f"/api/reports/{mid}").status_code, 200)

    def test_bad_password_and_lockout(self):
        admin = setup_admin()
        add_user(admin, "bob")
        c = app.app.test_client()
        self.assertIn(b"Wrong username", c.post("/login", data={"username": "bob", "password": "nope"}).data)
        for _ in range(5):
            c.post("/login", data={"username": "bob", "password": "nope"})
        # Locked: even the right password is refused.
        self.assertIn(b"Too many failed", c.post("/login", data={"username": "bob", "password": PASSWORD}).data)
        # An admin can unlock.
        with connect() as conn:
            uid = conn.execute("SELECT id FROM users WHERE username = 'bob'").fetchone()["id"]
        post_json(admin, "PATCH", f"/api/admin/users/{uid}", {"unlock": True})
        self.assertEqual(c.post("/login", data={"username": "bob", "password": PASSWORD}).status_code, 302)

    def test_disabled_user_is_kicked_out_and_cannot_return(self):
        admin = setup_admin()
        add_user(admin, "bob")
        bob = sign_in("bob")
        self.assertEqual(bob.get("/api/reports").status_code, 200)
        with connect() as conn:
            uid = conn.execute("SELECT id FROM users WHERE username = 'bob'").fetchone()["id"]
        post_json(admin, "PATCH", f"/api/admin/users/{uid}", {"isActive": False})
        self.assertEqual(bob.get("/api/reports").status_code, 401)
        self.assertIn(b"Wrong username", app.app.test_client().post("/login", data={"username": "bob", "password": PASSWORD}).data)

    def test_admin_cannot_demote_disable_or_delete_self(self):
        admin = setup_admin()
        me = admin.get("/api/admin/overview").get_json()["me"]
        self.assertEqual(post_json(admin, "PATCH", f"/api/admin/users/{me}", {"roleId": 3}).status_code, 400)
        self.assertEqual(post_json(admin, "PATCH", f"/api/admin/users/{me}", {"isActive": False}).status_code, 400)
        self.assertEqual(post_json(admin, "DELETE", f"/api/admin/users/{me}").status_code, 400)

    def test_password_reset_and_deleting_user_removes_their_meetings(self):
        admin = setup_admin()
        add_user(admin, "bob")
        with connect() as conn:
            uid = conn.execute("SELECT id FROM users WHERE username = 'bob'").fetchone()["id"]
        self.assertEqual(post_json(admin, "PATCH", f"/api/admin/users/{uid}", {"password": "short"}).status_code, 400)
        post_json(admin, "PATCH", f"/api/admin/users/{uid}", {"password": "a-brand-new-password"})
        self.assertEqual(sign_in("bob", "a-brand-new-password").get("/api/reports").status_code, 200)

        import accounts
        accounts.save_meeting(uid, "a.wav", {"speaker_transcript": [{"speaker": "S", "text": "t"}]})
        self.assertEqual(post_json(admin, "DELETE", f"/api/admin/users/{uid}").status_code, 200)
        with connect() as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) AS n FROM transcripts").fetchone()["n"], 0)

    def test_actions_are_audited(self):
        admin = setup_admin()
        add_user(admin, "bob")
        actions = [a["action"] for a in admin.get("/api/admin/overview").get_json()["audit"]]
        self.assertIn("user_created", actions)
        self.assertIn("setup_admin", actions)

    def test_cross_site_post_is_rejected(self):
        r = app.app.test_client().post("/login", data={"username": "x", "password": "y"},
                                       headers={"Origin": "http://evil.example"})
        self.assertEqual(r.status_code, 403)


class TeamAndRoleTests(unittest.TestCase):
    def setUp(self):
        _testdb.reset()
        self.admin = setup_admin()
        add_user(self.admin, "boss1", roleId=2)
        add_user(self.admin, "boss2", roleId=2)
        add_user(self.admin, "ann", executiveId=user_id("boss1"))
        add_user(self.admin, "ben", executiveId=user_id("boss2"))
        import accounts
        self.mid = accounts.save_meeting(user_id("ann"), "ann.wav", {
            "speaker_transcript": LINES, "decisions": ["Draft decision"],
        }, attendees=[attendee("ann"), attendee("boss1", "CMO")], reviewer_id=user_id("boss1"))
        self.private = accounts.save_meeting(user_id("ann"), "private.wav", {"speaker_transcript": LINES})

    def test_only_valid_teams_are_accepted(self):
        self.assertEqual(add_user(self.admin, "x1", roleId=3, executiveId=user_id("ann")).status_code, 400)  # leader not an executive
        self.assertEqual(add_user(self.admin, "x2", roleId=2, executiveId=user_id("boss1")).status_code, 400)  # executives have no leader
        self.assertEqual(add_user(self.admin, "x3", roleId=1).status_code, 400)  # no new admins via the API

    def test_executive_reads_attended_meetings_only(self):
        boss1, boss2 = sign_in("boss1"), sign_in("boss2")
        self.assertEqual([m["owner"] for m in boss1.get("/api/reports").get_json()], ["ann"])
        self.assertEqual(boss2.get("/api/reports").get_json(), [])
        self.assertEqual(boss1.get(f"/api/reports/{self.mid}").status_code, 200)
        self.assertEqual(boss1.get(f"/api/reports/{self.private}").status_code, 404)
        self.assertEqual(boss2.get(f"/api/reports/{self.mid}").status_code, 404)
        self.assertEqual(post_json(boss1, "PATCH", f"/api/reports/{self.mid}", {"title": "x"}).status_code, 404)
        self.assertEqual(post_json(boss1, "DELETE", f"/api/reports/{self.mid}").status_code, 404)
        self.assertEqual(sign_in("ben").get(f"/api/reports/{self.mid}").status_code, 404)

    def test_owner_can_correct_rename_export_and_delete(self):
        ann = sign_in("ann")
        full = ann.get(f"/api/reports/{self.mid}").get_json()
        seg, spk = full["lines"][0]["id"], full["lines"][0]["speakerId"]
        self.assertEqual(post_json(ann, "PATCH", f"/api/reports/{self.mid}/segments/{seg}", {"text": "fixed"}).status_code, 200)
        self.assertEqual(post_json(ann, "PATCH", f"/api/reports/{self.mid}/speakers/{spk}", {"label": "Ann"}).status_code, 200)
        self.assertEqual(post_json(ann, "PATCH", f"/api/reports/{self.mid}", {"title": "Kickoff"}).status_code, 200)
        full = ann.get(f"/api/reports/{self.mid}").get_json()
        self.assertEqual((full["title"], full["lines"][0]["text"], full["lines"][0]["speaker"]), ("Kickoff", "fixed", "Ann"))
        self.assertEqual((full["decisions"], full["actionItems"]), ([], []))
        self.assertEqual(ann.get(f"/api/reports/{self.mid}/export?format=json").status_code, 200)
        self.assertEqual(ann.get(f"/api/reports/{self.mid}/export?format=docx").data[:2], b"PK")
        self.assertEqual(post_json(ann, "DELETE", f"/api/reports/{self.mid}").status_code, 200)
        self.assertEqual(ann.get(f"/api/reports/{self.mid}").status_code, 404)

    def test_admin_cannot_upload_and_role_change_releases_team(self):
        self.assertEqual(self.admin.post("/analyze", data={}).status_code, 403)
        post_json(self.admin, "PATCH", f"/api/admin/users/{user_id('boss1')}", {"roleId": 3})
        with connect() as conn:
            self.assertIsNone(conn.execute("SELECT executive_id FROM users WHERE username = 'ann'").fetchone()["executive_id"])

    def test_regenerate_uses_saved_transcript(self):
        from unittest.mock import patch
        boss = sign_in("boss1")
        fake = {"summary": "new", "decisions": ["d"], "action_items": [{"description": "a", "responsible_person": "", "deadline": ""}]}
        with patch("accounts.generate_insights", return_value=fake) as gen:
            full = post_json(boss, "POST", f"/api/reports/{self.mid}/regenerate").get_json()
        self.assertIn("SPEAKER_00: hi", gen.call_args.args[0])
        self.assertEqual((full["summary"], full["decisions"]), ("new", ["d"]))

    def test_executive_edits_and_publishes_without_exposing_later_drafts(self):
        normal, executive, outsider = sign_in("ann"), sign_in("boss1"), sign_in("boss2")
        url = f"/api/reports/{self.mid}"
        self.assertEqual(executive.get(url).get_json()["decisions"], ["Draft decision"])
        self.assertEqual(normal.get(url).get_json()["decisions"], [])
        body = {"revision": 0, "decisions": ["Ship it"], "actionItems": [
            {"description": "Write docs", "responsiblePerson": "Ann", "deadline": "Saturday"},
        ]}
        self.assertEqual(normal.patch(url, json=body).status_code, 403)
        self.assertEqual(normal.patch(url + "/insights", json=body).status_code, 403)
        self.assertEqual(normal.post(url + "/regenerate").status_code, 403)
        self.assertEqual(outsider.post(url + "/insights", json={"revision": 0}).status_code, 404)
        draft = executive.patch(url + "/insights", json=body).get_json()
        self.assertEqual(draft["insightEdits"][0]["by"], "boss1")
        self.assertTrue(draft["insightEdits"][0]["at"])
        self.assertEqual(draft["insightEdits"][0]["before"]["decisions"], ["Draft decision"])
        self.assertEqual(draft["insightEdits"][0]["after"]["decisions"], ["Ship it"])
        self.assertEqual(normal.get(url).get_json()["insightEdits"], [])
        self.assertEqual(executive.post(url + "/insights", json={"revision": 0}).status_code, 409)
        self.assertEqual(executive.post(url + "/insights", json={"revision": 1}).status_code, 200)
        published = normal.get(url).get_json()
        self.assertEqual(published["decisions"], ["Ship it"])
        self.assertEqual(published["actionItems"][0]["deadline"], "Saturday")
        self.assertEqual(published["insightsPublishedBy"], "boss1")
        self.assertEqual(published["attendees"][1]["companyTitle"], "CMO")
        body["revision"] = 1
        body["decisions"] = ["Keep as draft"]
        self.assertEqual(executive.patch(url + "/insights", json=body).status_code, 200)
        export = normal.get(url + "/export").get_json()
        self.assertEqual(export["decisions"], ["Ship it"])
        self.assertEqual(len(export["insightEdits"]), 1)

    def test_without_an_executive_insights_show_at_once_and_stay_read_only(self):
        import accounts
        add_user(self.admin, "cara", executiveId=user_id("boss1"))
        mid = accounts.save_meeting(user_id("ann"), "team.wav", {
            "speaker_transcript": LINES, "decisions": ["Use the new template"],
            "action_items": [{"description": "Share the notes", "responsible_person": "Cara", "deadline": "Monday"}],
        }, attendees=[attendee("ann"), attendee("cara")])
        url = f"/api/reports/{mid}"
        for name in ("ann", "cara"):
            report = sign_in(name).get(url).get_json()
            self.assertEqual(report["decisions"], ["Use the new template"])
            self.assertEqual((report["actionItems"][0]["responsiblePerson"], report["actionItems"][0]["deadline"]),
                             ("Cara", "Monday"))
            self.assertFalse(report["reviewRequired"])
            self.assertFalse(report["canReview"])
        ann, cara = sign_in("ann"), sign_in("cara")
        body = {"revision": 0, "decisions": ["Changed"], "actionItems": []}
        self.assertEqual(ann.patch(url, json=body).status_code, 403)
        self.assertEqual(ann.patch(url + "/insights", json=body).status_code, 403)
        self.assertEqual(cara.patch(url + "/insights", json=body).status_code, 403)
        self.assertEqual(ann.post(url + "/insights", json={"revision": 0}).status_code, 403)
        self.assertEqual(ann.post(url + "/regenerate").status_code, 403)
        self.assertEqual(ann.get(url).get_json()["decisions"], ["Use the new template"])
        self.assertEqual(ann.get(url + "/export").get_json()["decisions"], ["Use the new template"])
        # A meeting with an executive still waits for the reviewer.
        reviewed = ann.get(f"/api/reports/{self.mid}").get_json()
        self.assertTrue(reviewed["reviewRequired"])
        self.assertEqual(reviewed["decisions"], [])

    def test_existing_unreviewed_meetings_are_shown_after_upgrade(self):
        import accounts
        from db import init_db
        mid = accounts.save_meeting(user_id("ann"), "old.wav", {"speaker_transcript": LINES})
        with connect() as conn:  # as stored before this change: a draft nobody could publish
            conn.execute("DELETE FROM decisions WHERE meeting_id = %s", (mid,))
            conn.execute("UPDATE meetings SET insights_published_at = NULL, insights_published_revision = NULL,"
                         " insights_draft = %s WHERE id = %s",
                         ('{"decisions": ["Old decision"], "actionItems": [{"description": "Old task"}]}', mid))
        self.assertEqual(sign_in("ann").get(f"/api/reports/{mid}").get_json()["decisions"], [])
        init_db()
        init_db()  # running twice must not duplicate anything
        report = sign_in("ann").get(f"/api/reports/{mid}").get_json()
        self.assertEqual(report["decisions"], ["Old decision"])
        self.assertEqual([a["description"] for a in report["actionItems"]], ["Old task"])
        self.assertFalse(report["reviewRequired"])
        self.assertEqual(sign_in("ann").get(f"/api/reports/{self.mid}").get_json()["decisions"], [])

    def test_review_links_exact_original_deadline_after_publication(self):
        import accounts
        normal, executive = sign_in("ann"), sign_in("boss1")
        lines = [{"speaker": "boss1", "text": "Plan 📅: Send the draft on Friday.", "start": 0, "end": 3}]
        mid = accounts.save_meeting(user_id("ann"), "deadline.wav", {
            "speaker_transcript": lines, "action_items": [{"description": "Send the draft", "deadline": "Friday"}],
        }, attendees=[attendee("ann"), attendee("boss1")], reviewer_id=user_id("boss1"))
        url = f"/api/reports/{mid}"
        draft = executive.patch(url + "/insights", json={"revision": 0, "decisions": [], "actionItems": [
            {"draftIndex": 0, "description": "Send the draft", "deadline": "Saturday"},
        ]}).get_json()
        line = draft["lines"][0]
        reference = draft["actionItems"][0]["reviewReference"]
        self.assertEqual(reference["by"], "boss1")
        self.assertEqual(reference["source"], {
            "lineId": line["id"], "quote": "Friday", "start": len("Plan 📅: Send the draft on ".encode("utf-16-le")) // 2,
        })
        self.assertEqual(normal.get(url).get_json()["actionItems"], [])
        self.assertEqual(executive.post(url + "/insights", json={"revision": 1}).status_code, 200)
        published = normal.get(url).get_json()
        self.assertEqual(published["actionItems"][0]["deadline"], "Saturday")
        self.assertEqual(published["actionItems"][0]["reviewReference"], reference)
        self.assertEqual(published["lines"][0]["text"], lines[0]["text"])
        normal.patch(f"{url}/segments/{line['id']}", json={"text": "Send the draft as discussed."})
        self.assertIsNone(normal.get(url).get_json()["actionItems"][0]["reviewReference"]["source"])

    def test_reviewer_can_choose_an_exact_excerpt_when_deadline_is_ambiguous(self):
        import accounts
        executive = sign_in("boss1")
        mid = accounts.save_meeting(user_id("ann"), "two-fridays.wav", {
            "speaker_transcript": [
                {"speaker": "boss1", "text": "Send the draft on Friday."},
                {"speaker": "ann", "text": "Friday also works for the call."},
            ],
            "action_items": [{"description": "Send the draft", "deadline": "Friday"}],
        }, attendees=[attendee("boss1")], reviewer_id=user_id("boss1"))
        url = f"/api/reports/{mid}"
        item = {"draftIndex": 0, "description": "Send the draft", "deadline": "Saturday"}
        draft = executive.patch(url + "/insights", json={"revision": 0, "decisions": [], "actionItems": [item]}).get_json()
        self.assertIsNone(draft["actionItems"][0]["reviewReference"]["source"])
        first_line = draft["lines"][0]["id"]
        item["source"] = {"lineId": first_line, "quote": "Sunday"}
        body = {"revision": 1, "decisions": [], "actionItems": [item]}
        self.assertEqual(executive.patch(url + "/insights", json=body).status_code, 400)
        item["source"]["quote"] = "on Friday"
        updated = executive.patch(url + "/insights", json=body).get_json()
        self.assertEqual(updated["actionItems"][0]["reviewReference"]["source"]["quote"], "on Friday")


if __name__ == "__main__":
    unittest.main()
