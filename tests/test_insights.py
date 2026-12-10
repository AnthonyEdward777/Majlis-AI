import unittest
from unittest import mock

import _testdb  # noqa: F401  (mocks heavy libraries)
import insights
from insights import MAX_CONTEXT, context_size, parse_insights


class ContextSizeTests(unittest.TestCase):
    def test_short_prompt_gets_the_minimum(self):
        self.assertEqual(context_size("كلمة " * 100), 4096)

    def test_hour_long_meeting_fits_whole(self):
        prompt = "كلمة " * 7400  # ~60 min of Arabic speech
        ctx = context_size(prompt)
        self.assertGreaterEqual(ctx, 7400 * 2 + insights.MAX_OUTPUT_TOKENS)
        self.assertLessEqual(ctx, MAX_CONTEXT)
        self.assertEqual(ctx % 1024, 0)

    def test_too_long_is_capped_and_logged(self):
        with self.assertLogs("insights", "WARNING"):
            self.assertEqual(context_size("كلمة " * 50000), MAX_CONTEXT)

    def test_generate_insights_passes_num_ctx(self):
        reply = {"message": {"content": '{"summary":"s","decisions":[],"action_items":[]}'}}
        with mock.patch.object(insights.ollama, "chat", return_value=reply) as chat:
            insights.generate_insights("كلمة " * 7400)
        self.assertGreater(chat.call_args.kwargs["options"]["num_ctx"], 4096)


class ParseInsightsTests(unittest.TestCase):
    def test_valid_json_is_cleaned(self):
        out = parse_insights('{"summary":" s ","decisions":["a","",5],"action_items":[{"description":"do","deadline":"Fri"},{"x":1},"bad"]}')
        self.assertEqual(out["summary"], "s")
        self.assertEqual(out["decisions"], ["a"])
        self.assertEqual(out["action_items"], [{"description": "do", "responsible_person": "", "deadline": "Fri"}])

    def test_broken_json_degrades_to_summary_only(self):
        out = parse_insights("plain text summary")
        self.assertEqual(out, {"summary": "plain text summary", "decisions": [], "action_items": []})

    def test_non_object_json_degrades_too(self):
        self.assertEqual(parse_insights("[1,2]")["decisions"], [])


if __name__ == "__main__":
    unittest.main()
