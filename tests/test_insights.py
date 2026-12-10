import json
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


class ReportLanguageTests(unittest.TestCase):
    def reply(self, decisions, items, summary="ملخص"):
        return {"message": {"content": json.dumps({
            "summary": summary, "decisions": decisions, "action_items": items,
        })}}

    def test_retries_decisions_and_actions_with_invented_chinese(self):
        mixed = self.reply(["وافقوا على 葡萄"], [{"description": "اشتروا 葡萄"}])
        clean = self.reply(["وافقوا على العنب"], [{"description": "اشتروا العنب"}])
        with mock.patch.object(insights.ollama, "chat", side_effect=[mixed, clean]) as chat:
            result = insights.generate_insights("وافقوا على شراء العنب")
        self.assertEqual(chat.call_count, 2)
        self.assertEqual(result["decisions"], ["وافقوا على العنب"])
        self.assertEqual(result["action_items"][0]["description"], "اشتروا العنب")

    def test_fallback_keeps_clean_entries_when_retry_still_invents_chinese(self):
        first = self.reply(["Approved the order", "Pick 葡萄"], [
            {"description": "Order grapes"},
            {"description": "Send the order", "responsible_person": "张伟"},
            {"description": "Pay the invoice", "deadline": "星期五"},
        ])
        retry = self.reply(["Pick 葡萄"], [{"description": "Send 葡萄"}])
        with mock.patch.object(insights.ollama, "chat", side_effect=[first, retry]):
            result = insights.generate_insights("We approved the order. Order grapes.")
        self.assertEqual(result["decisions"], ["Approved the order"])
        self.assertEqual([item["description"] for item in result["action_items"]], ["Order grapes"])

    def test_keeps_chinese_terms_that_appear_verbatim_in_the_transcript(self):
        reply = self.reply(["Keep the name 葡萄"], [{"description": "Send to 张伟"}])
        with mock.patch.object(insights.ollama, "chat", return_value=reply) as chat:
            result = insights.generate_insights("Keep the name 葡萄 and send it to 张伟.")
        chat.assert_called_once()
        self.assertEqual(result["decisions"], ["Keep the name 葡萄"])
        self.assertEqual(result["action_items"][0]["description"], "Send to 张伟")

    def test_retries_a_summary_written_in_chinese_for_an_arabic_transcript(self):
        mixed = self.reply([], [], summary="会议摘要")
        clean = self.reply([], [], summary="ناقشوا الطلب.")
        with mock.patch.object(insights.ollama, "chat", side_effect=[mixed, clean]) as chat:
            result = insights.generate_insights("ناقشوا الطلب واتفقوا على إرساله")
        self.assertEqual(result["summary"], "ناقشوا الطلب.")
        self.assertEqual(chat.call_count, 2)
        self.assertIn("باللغة العربية", chat.call_args.kwargs["messages"][-1]["content"])

    def test_rejects_output_if_both_summaries_contain_invented_chinese(self):
        reply = self.reply([], [], summary="会议摘要")
        with mock.patch.object(insights.ollama, "chat", return_value=reply):
            with self.assertRaisesRegex(RuntimeError, "summary still contains Chinese text"):
                insights.generate_insights("ناقشوا الطلب")


if __name__ == "__main__":
    unittest.main()
