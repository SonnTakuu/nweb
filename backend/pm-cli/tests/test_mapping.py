import json
import os
import unittest

from helpers import CliTestCase


class MappingTests(CliTestCase):
    """Every subcommand: arguments -> request (method, path, query, body)."""

    def check(self, argv, method, path, body=None, query=None, op="op-test-0001", add_op=True, no_op_key=False):
        self.srv.requests[:] = []
        full = list(argv) + (["--op", op] if add_op else [])
        r = self.run_cli(*full)
        self.assertEqual(r.code, 0, "%s -> %s" % (argv, r.err))
        rs = self.srv.reqs()
        self.assertEqual(len(rs), 1, argv)
        rq = rs[0]
        self.assertEqual((rq.method, rq.path), (method, path), argv)
        if query is not None:
            self.assertEqual(rq.query, query, argv)
        if body is not None or no_op_key:
            got = dict(rq.json or {})
            if add_op and not no_op_key:
                self.assertEqual(got.pop("opId"), op, argv)
            self.assertEqual(got, body, argv)
        return rq

    def test_reads(self):
        self.check(["me"], "GET", "/me", add_op=False)
        self.check(["board"], "GET", "/board", query={}, add_op=False)
        self.check(["board", "--project", "nweb", "--channel", "proto"], "GET", "/board",
                   query={"project": "nweb", "channel": "proto"}, add_op=False)
        self.check(["export"], "GET", "/export", add_op=False)
        self.check(["project", "list"], "GET", "/projects", add_op=False)
        self.check(["ticket", "list", "--project", "nweb", "--state", "run", "--column", "wait", "--step", "plan",
                    "-q", "照片", "--limit", "5"], "GET", "/tickets",
                   query={"project": "nweb", "state": "run", "column": "wait", "step": "plan", "q": "照片",
                          "limit": "5"}, add_op=False)
        self.check(["ticket", "show", "T-014"], "GET", "/tickets/T-014", add_op=False)
        self.check(["card", "list", "--state", "pending", "--ticket", "T-014"], "GET", "/cards",
                   query={"state": "pending", "ticket": "T-014"}, add_op=False)
        self.check(["card", "show", "C-042"], "GET", "/cards/C-042", add_op=False)
        self.check(["idea", "list", "--state", "raw"], "GET", "/ideas", query={"state": "raw"}, add_op=False)
        self.check(["idea", "show", "I-003"], "GET", "/ideas/I-003", add_op=False)
        self.check(["channel", "list"], "GET", "/channels", add_op=False)
        self.check(["inbox", "list", "--state", "all", "--after", "10", "--before", "50", "--limit", "7"], "GET",
                   "/inbox", query={"state": "all", "after": "10", "before": "50", "limit": "7"}, add_op=False)
        self.check(["inbox", "show", "131"], "GET", "/inbox/131", add_op=False)

    def test_import_export(self):
        f = self.tmpfile("seed.json", json.dumps({"projects": [{"id": "nweb"}], "tickets": []}))
        self.check(["import", "--json", f], "POST", "/import", {"projects": [{"id": "nweb"}], "tickets": []})
        self.check(["import", "--json", f, "--dry-run"], "POST", "/import",
                   {"projects": [{"id": "nweb"}], "tickets": [], "dryRun": True})

    def test_import_refused_with_problems_exits_2(self):
        # the real backend answers 200 {ok:false, problems:[...]} when nothing was imported
        f = self.tmpfile("seed2.json", json.dumps({"projects": [{"id": "nweb"}]}))
        self.srv.route("POST", "/import", (200, {"ok": False, "version": 3, "created": {"projects": 0},
                                                 "problems": [{"kind": "projects", "index": 0, "code": "id_taken"}]}))
        r = self.run_cli("import", "--json", f, "--dry-run")
        self.assertEqual(r.code, 2, r.err)
        self.assertEqual(r.out.strip(), "")
        err = json.loads(r.err)["error"]
        self.assertEqual(err["code"], "import_rejected")
        self.assertEqual(err["problems"][0]["code"], "id_taken")

    def test_unknown_field_is_400_bad_field_exit_2(self):
        # real backend (2026-11-18): PM write routes reject unknown fields, field = nested path
        f = self.tmpfile("bad.json", json.dumps({"id": "nweb", "name": "N", "zzz": 1}))
        r = self.run_cli("project", "add", "nweb", "--name", "N", "--json", f)
        self.assertEqual(r.code, 2, r.err)
        err = json.loads(r.err)["error"]
        self.assertEqual((err["code"], err["status"], err["field"]), ("bad_field", 400, "zzz"))

    def test_channel_list_is_wrapped_object(self):
        r = self.run_cli("channel", "list")
        self.assertEqual(r.code, 0, r.err)
        self.assertEqual(r.json(), {"channels": []})

    def test_card_issue_help_explains_silent(self):
        r = self.run_cli("card", "issue", "--help")
        self.assertEqual(r.code, 0, r.err)
        self.assertIn("notify=silent", r.out)
        self.assertIn("push", r.out)

    def test_project(self):
        self.check(["project", "add", "nweb", "--name", "NWEB", "--note", "n", "--sort", "2"], "POST", "/projects",
                   {"id": "nweb", "name": "NWEB", "note": "n", "sort": 2})
        self.check(["project", "set", "nweb", "--name", "N2", "--note", "x", "--sort", "1", "--archive",
                    "--conv", "c_Qx1"], "PATCH", "/projects/nweb",
                   {"name": "N2", "note": "x", "sort": 1, "archived": True, "convUid": "c_Qx1"})
        self.check(["project", "set", "nweb", "--unarchive"], "PATCH", "/projects/nweb", {"archived": False})

    def test_ticket_new(self):
        self.check(["ticket", "new", "--project", "nweb", "--title", "照片编辑", "--type", "feature", "--flow", "full",
                    "--said", "原话一", "--said", "原话二", "--got", "我的理解", "--added", "补一条",
                    "--from-idea", "I-001", "--from-inbox", "131", "--from-inbox", "132"],
                   "POST", "/tickets",
                   {"project": "nweb", "title": "照片编辑", "type": "feature", "flow": "full",
                    "said": ["原话一", "原话二"], "understanding": "我的理解", "added": ["补一条"],
                    "fromIdea": "I-001", "fromInbox": [131, 132]})
        self.check(["ticket", "new", "--project", "nweb", "--title", "x", "--queue"], "POST", "/tickets",
                   {"project": "nweb", "title": "x", "state": "queue"})

    def test_ticket_asks_and_result(self):  # BT1
        f = self.tmpfile("ask.txt", "视频也要能编辑\n")
        self.check(["ticket", "new", "--project", "nweb", "--title", "x", "--ask", "照片能编辑", "--ask-file", f],
                   "POST", "/tickets", {"project": "nweb", "title": "x", "asks": ["照片能编辑", "视频也要能编辑"]})
        n = self.tmpfile("note.txt", "已上 Proto，照片页右上角")
        self.check(["ticket", "set", "T-014", "--ask", "顺便修闪烁", "--ask-done", "1", "--ask-note-file", n,
                    "--result", "照片编辑上线"], "PATCH", "/tickets/T-014",
                   {"askAdd": ["顺便修闪烁"], "askMark": [{"n": 1, "state": "done", "note": "已上 Proto，照片页右上角"}],
                    "result": "照片编辑上线"})
        self.check(["ticket", "set", "T-014", "--ask-drop", "2", "--ask-note", "并入 T-050"], "PATCH", "/tickets/T-014",
                   {"askMark": [{"n": 2, "state": "dropped", "note": "并入 T-050"}]})
        for bad in (["--ask-done", "1"], ["--ask-done", "1", "--ask-drop", "2", "--ask-note", "x"],
                    ["--ask-note", "x"], ["--ask-reopen", "1"], ["--no-result"]):
            r = self.run_cli("ticket", "set", "T-014", *bad)
            self.assertEqual(r.code, 1, bad)

    def test_ticket_set_simple(self):
        self.check(["ticket", "set", "T-014", "--title", "新", "--type", "change", "--project", "p2",
                    "--got", "理解", "--next", "接下来", "--waiting-on", "dev", "--waiting-note", "子 agent",
                    "--depends", "T-010", "--depends", "T-011", "--state", "queue", "--if-rev", "7"],
                   "PATCH", "/tickets/T-014",
                   {"title": "新", "type": "change", "project": "p2", "understanding": "理解", "nextNote": "接下来",
                    "waitingOn": {"who": "dev", "note": "子 agent"}, "dependsOn": ["T-010", "T-011"],
                    "state": "queue", "ifRev": 7})
        self.check(["ticket", "set", "T-014", "--no-next", "--no-depends"], "PATCH", "/tickets/T-014",
                   {"nextNote": None, "dependsOn": []})

    def test_ticket_set_add_said_reads_current_and_appends_with_rev(self):
        self.srv.route("GET", "/tickets/T-014", (200, {"ticket": {"said": ["a"], "added": ["x"], "rev": 7,
                                                                  "waitingOn": {"who": "owner"}}}))
        self.srv.requests[:] = []
        r = self.run_cli("ticket", "set", "T-014", "--add-said", "b", "--add-added", "y", "--waiting-note", "n",
                         "--op", "op-test-0001")
        self.assertEqual(r.code, 0, r.err)
        rs = self.srv.reqs()
        self.assertEqual([x.method for x in rs], ["GET", "PATCH"])
        self.assertEqual(rs[1].json, {"opId": "op-test-0001", "said": ["a", "b"], "added": ["x", "y"], "ifRev": 7,
                                      "waitingOn": {"who": "owner", "note": "n"}})

    def test_ticket_step(self):
        self.check(["ticket", "step", "T-014", "--done", "merge", "--by", "dev", "--summary", "合进 0.6.28"],
                   "POST", "/tickets/T-014/step",
                   {"done": {"key": "merge", "by": "dev", "summary": "合进 0.6.28"}})
        self.check(["ticket", "step", "T-014", "--done"], "POST", "/tickets/T-014/step", {"done": {"by": "pm"}})
        self.check(["ticket", "step", "T-014", "--to", "build"], "POST", "/tickets/T-014/step", {"to": "build"})
        self.check(["ticket", "step", "T-014", "--skip", "proto,trial", "--unskip", "x-a"], "POST",
                   "/tickets/T-014/step", {"skip": ["proto", "trial"], "unskip": ["x-a"]})
        self.check(["ticket", "step", "T-014", "--close"], "POST", "/tickets/T-014/step", {"close": True})

    def test_ticket_steps(self):
        steps = [{"key": "ask"}, {"key": "x-extra", "name": "额外", "owners": ["pm"]}]
        f = self.tmpfile("steps.json", json.dumps(steps))
        self.check(["ticket", "steps", "T-014", "--json", f], "PUT", "/tickets/T-014/steps", {"steps": steps})
        f2 = self.tmpfile("steps2.json", json.dumps({"steps": steps}))
        self.check(["ticket", "steps", "T-014", "--json", f2], "PUT", "/tickets/T-014/steps", {"steps": steps})

    def test_ticket_reach(self):
        self.check(["ticket", "reach", "T-014", "proto", "--state", "on", "--version", "b91",
                    "--look-text", "Proto 上的照片页", "--path", "照片", "--path", "标题菜单",
                    "--link-channel", "proto", "--link-query", "go=photos", "--link-hash", "h", "--label", "去看",
                    "--howto", "点标题菜单::看到年龄", "--howto", "再点::又变化", "--lock", "仅原生"],
                   "PUT", "/tickets/T-014/reach/proto",
                   {"state": "on", "version": "b91", "lock": "仅原生",
                    "look": {"text": "Proto 上的照片页", "path": ["照片", "标题菜单"],
                             "link": {"channel": "proto", "query": "go=photos", "hash": "h"}, "label": "去看"},
                    "howto": [{"do": "点标题菜单", "expect": "看到年龄"}, {"do": "再点", "expect": "又变化"}]})
        self.check(["ticket", "reach", "T-014", "dev", "--state", "partial", "--lock", "先装真机",
                    "--link-url", "https://x.example/a"], "PUT", "/tickets/T-014/reach/dev",
                   {"state": "partial", "lock": "先装真机", "look": {"link": {"url": "https://x.example/a"}}})
        self.check(["ticket", "reach", "T-014", "canary", "--state", "off"], "PUT", "/tickets/T-014/reach/canary",
                   {"state": "off"})

    def test_ticket_lane(self):
        self.check(["ticket", "lane", "T-014", "L2", "--kind", "hermes", "--title", "后端", "--state", "doing",
                    "--ref", "t_7e", "--assignee", "Hermes 开发", "--note", "T1", "--deliverable", "docs/25"],
                   "PUT", "/tickets/T-014/lanes/L2",
                   {"kind": "hermes", "title": "后端", "state": "doing", "ref": "t_7e", "assignee": "Hermes 开发",
                    "note": "T1", "deliverable": "docs/25"})
        rq = self.check(["ticket", "lane-rm", "T-014", "L2"], "DELETE", "/tickets/T-014/lanes/L2",
                        query={"opId": "op-test-0001"}, add_op=True)
        self.assertIsNone(rq.json)

    CARD = ["--ticket", "T-014", "--kind", "plan", "--todo", "定 3 件事", "--if-not", "不开工"]

    def test_card_issue_full(self):
        rf = self.tmpfile("r.md", "**做法**：……\n")
        self.check(["card", "issue", "--ticket", "T-014", "--kind", "plan", "--todo", "定 3 件事", "--if-not", "不开工",
                    "--see-text", "报告在卡里", "--path", "照片", "--path", "菜单", "--label", "去看",
                    "--link-channel", "proto", "--link-query", "go=x", "--report-file", rf,
                    "--image", "f_1::主题 A", "--image", "f_2",
                    "--step", "点一下::看到变化", "--mode", "yesno",
                    "--item", "美颜只做磨皮::yes", "--item", "不含 HDR::no", "--item", "第三条::none", "--item", "第四条",
                    "--more", "对照::内容", "--after-ok", "proto", "--after-fix", "stay", "--silent", "--no-advance"],
                   "POST", "/cards",
                   {"ticket": "T-014", "kind": "plan", "todo": "定 3 件事", "ifNot": "不开工", "notify": "silent",
                    "advance": False,
                    "see": {"text": "报告在卡里", "path": ["照片", "菜单"], "label": "去看",
                            "link": {"channel": "proto", "query": "go=x", "hash": None},
                            "report": "**做法**：……\n",
                            "images": [{"fileId": "f_1", "caption": "主题 A"}, {"fileId": "f_2"}]},
                    "try": {"steps": [{"do": "点一下", "expect": "看到变化"}]},
                    "reply": {"mode": "yesno", "items": [{"q": "美颜只做磨皮", "rec": True},
                                                          {"q": "不含 HDR", "rec": False},
                                                          {"q": "第三条", "rec": None}, {"q": "第四条", "rec": None}]},
                    "more": [["对照", "内容"]], "after": {"ok": {"step": "proto"}, "fix": {"step": None}}})

    def test_card_issue_choice_and_try_none(self):
        self.check(["card", "issue", "--ticket", "T-014", "--kind", "proto", "--todo", "定 3 件事",
                    "--if-not", "不开工",
                    "--try-none", "不用动手", "--option", "A::A 版::补充::rec", "--option", "B::B 版"],
                   "POST", "/cards",
                   {"ticket": "T-014", "kind": "proto", "todo": "定 3 件事", "ifNot": "不开工",
                    "try": {"none": "不用动手"},
                    "reply": {"mode": "choice", "options": [
                        {"key": "A", "title": "A 版", "sub": "补充", "rec": True},
                        {"key": "B", "title": "B 版", "sub": "", "rec": False}]}})
        self.check(["card", "issue"] + self.CARD + ["--try-none", "x", "--mode", "approve"], "POST", "/cards",
                   {"ticket": "T-014", "kind": "plan", "todo": "定 3 件事", "ifNot": "不开工",
                    "try": {"none": "x"}, "reply": {"mode": "approve"}})

    def test_card_issue_text_files(self):
        t = self.tmpfile("todo.txt", "做这个\n多行")
        self.check(["card", "issue", "--ticket", "T-1", "--kind", "plan", "--todo-file", t, "--if-not", "n",
                    "--try-none", "x"], "POST", "/cards",
                   {"ticket": "T-1", "kind": "plan", "todo": "做这个\n多行", "ifNot": "n", "try": {"none": "x"}})
        r = self.run_cli("card", "issue", "--ticket", "T-1", "--kind", "plan", "--todo", "a", "--todo-file", t,
                         "--if-not", "n")
        self.assertEqual(r.code, 1)

    def test_card_revise_withdraw(self):
        self.check(["card", "revise", "C-042", "--todo", "改一下", "--try-none", "n"], "PATCH", "/cards/C-042",
                   {"todo": "改一下", "try": {"none": "n"}})
        self.check(["card", "withdraw", "C-042", "--reason", "不需要了"], "POST", "/cards/C-042/withdraw",
                   {"reason": "不需要了"})

    def test_msg_say(self):
        self.check(["msg", "post", "--kind", "ready", "--ticket", "T-012", "--text", "已更新"], "POST", "/messages",
                   {"kind": "ready", "ticket": "T-012", "text": "已更新"})
        self.check(["msg", "post", "--kind", "info", "--project", "nweb", "--text", "x", "--no-advance"], "POST",
                   "/messages", {"kind": "info", "project": "nweb", "text": "x", "advance": False})
        tf = self.tmpfile("t.txt", "from file")
        self.check(["msg", "post", "--kind", "info", "--text-file", tf], "POST", "/messages",
                   {"kind": "info", "text": "from file"})
        self.check(["msg", "retract", "M-104"], "POST", "/messages/M-104/retract", {})
        self.check(["say", "--text", "记到 T-014 上了", "--reply-to", "131", "--ticket", "T-014"], "POST", "/say",
                   {"text": "记到 T-014 上了", "replyTo": 131, "ctx": {"kind": "ticket", "id": "T-014"}})
        self.check(["say", "--text", "x", "--card", "C-1"], "POST", "/say",
                   {"text": "x", "ctx": {"kind": "card", "id": "C-1"}})
        self.check(["say", "--text", "x", "--idea", "I-1"], "POST", "/say",
                   {"text": "x", "ctx": {"kind": "idea", "id": "I-1"}})
        self.check(["say", "--text", "x", "--project", "nweb"], "POST", "/say",
                   {"text": "x", "ctx": {"kind": "project", "id": "nweb"}})
        self.check(["say", "--text-file", tf], "POST", "/say", {"text": "from file"})

    def test_idea(self):
        self.check(["idea", "add", "--title", "标题", "--text", "正文", "--said", "原话", "--project", "nweb",
                    "--from-inbox", "131"], "POST", "/ideas",
                   {"title": "标题", "text": "正文", "said": ["原话"], "project": "nweb", "fromInbox": 131})
        self.check(["idea", "set", "I-003", "--title", "t", "--text", "x", "--project", "nweb", "--state", "open"],
                   "PATCH", "/ideas/I-003", {"title": "t", "text": "x", "project": "nweb", "state": "open"})
        self.check(["idea", "set", "I-003", "--no-project"], "PATCH", "/ideas/I-003", {"project": None})

    def test_idea_convert(self):
        tk = {"tickets": [{"project": "nweb", "title": "A", "type": "feature", "flow": "full"}]}
        f = self.tmpfile("tk.json", json.dumps(tk))
        self.check(["idea", "convert", "I-003", "--json", f], "POST", "/ideas/I-003/convert", tk)
        self.check(["idea", "convert", "I-003", "--project", "nweb", "--title", "A", "--said", "s"], "POST",
                   "/ideas/I-003/convert",
                   {"tickets": [{"project": "nweb", "title": "A", "said": ["s"]}]})
        r = self.run_cli("idea", "convert", "I-003", "--json", f, "--title", "x")
        self.assertEqual(r.code, 1)

    def test_file_put_sends_raw_bytes_with_type(self):
        png = self.tmpfile("shot.png", b"\x89PNG\r\nDATA", binary=True)
        self.srv.route("POST", "/files", (201, {"fileId": "f_9", "name": "shot.png", "size": 9, "type": "image/png"}))
        rq = self.check(["file", "put", png], "POST", "/files", query={"opId": "op-test-0001", "name": "shot.png"})
        self.assertEqual(rq.raw, b"\x89PNG\r\nDATA")
        self.assertEqual(rq.headers["content-type"], "image/png")
        r = self.run_cli("file", "put", self.tmpfile("a.gif", b"x", binary=True))
        self.assertEqual(r.code, 1)
        r = self.run_cli("file", "put", os.path.join(self.tmp, "nonexistent.png"))
        self.assertEqual(r.code, 1)

    def test_channel_set(self):
        self.check(["channel", "set", "canary", "--note", "新后端", "--empty", "暂无", "--what", "说明",
                    "--base", "https://c.example", "--addr", "a.example", "--addr", "b.example", "--name", "C"],
                   "PUT", "/channels/canary",
                   {"note": "新后端", "empty": "暂无", "what": "说明", "base": "https://c.example",
                    "addr": ["a.example", "b.example"], "name": "C"})
        self.check(["channel", "set", "canary", "--no-note"], "PUT", "/channels/canary", {"note": None})

    def test_inbox_actions(self):
        rq = self.check(["inbox", "ack", "131", "132", "--ticket", "T-024", "--ticket", "T-025", "--idea", "I-1",
                         "--card", "C-1", "--msg", "M-1", "--note", "好了"], "POST", "/inbox/ack",
                        {"seqs": [131, 132], "result": {"tickets": ["T-024", "T-025"], "ideas": ["I-1"],
                                                        "cards": ["C-1"], "messages": ["M-1"], "note": "好了"}},
                        add_op=False, no_op_key=True)
        self.assertNotIn("opId", rq.json)
        self.check(["inbox", "ack", "131"], "POST", "/inbox/ack", {"seqs": [131]}, add_op=False, no_op_key=True)
        self.check(["inbox", "release", "131", "132"], "POST", "/inbox/release", {"seqs": [131, 132]},
                   add_op=False, no_op_key=True)
        self.check(["inbox", "reopen", "131"], "POST", "/inbox/131/reopen", {}, add_op=False, no_op_key=True)

    def test_inbox_file_downloads_to_out(self):
        out = os.path.join(self.tmp, "att.png")
        r = self.run_cli("inbox", "file", "131", "2", "--out", out)
        self.assertEqual(r.code, 0, r.err)
        with open(out, "rb") as fh:
            self.assertEqual(fh.read(), b"\x89PNG-fake-bytes")
        self.assertEqual(r.json()["size"], 15)
        self.assertEqual(self.srv.reqs()[0].path, "/inbox/131/files/2")

    def test_inbox_take_params(self):
        self.srv.inbox.add(text="hi")
        self.check(["inbox", "take", "--limit", "5", "--lease", "120"], "GET", "/inbox",
                   query={"state": "new", "wait": "0", "take": "1", "limit": "5", "lease": "120",
                          "consumer": "test-consumer"}, add_op=False)

    def test_json_from_stdin_and_flags_override(self):
        body = {"project": "nweb", "title": "from-json", "said": ["a"], "type": "bug"}
        self.srv.requests[:] = []
        r = self.run_cli("ticket", "new", "--json", "-", "--title", "from-flag", "--op", "op-test-0001",
                         stdin=json.dumps(body))
        self.assertEqual(r.code, 0, r.err)
        got = self.srv.reqs()[0].json
        self.assertEqual(got, {"opId": "op-test-0001", "project": "nweb", "title": "from-flag", "said": ["a"],
                               "type": "bug"})

    def test_json_dict_fields_merge_one_level(self):
        body = {"ticket": "T-1", "kind": "plan", "todo": "t", "ifNot": "n",
                "see": {"images": [{"fileId": "f1"}], "text": "old"}}
        f = self.tmpfile("c.json", json.dumps(body))
        self.srv.requests[:] = []
        r = self.run_cli("card", "issue", "--json", f, "--see-text", "new", "--try-none", "x", "--op", "op-test-0001")
        self.assertEqual(r.code, 0, r.err)
        got = self.srv.reqs()[0].json
        self.assertEqual(got["see"], {"images": [{"fileId": "f1"}], "text": "new"})
        self.assertEqual(got["try"], {"none": "x"})

    def test_opid_from_json_used_when_no_op_flag_and_flag_wins(self):
        f = self.tmpfile("m.json", json.dumps({"opId": "from-json-op1", "kind": "info", "text": "x"}))
        self.run_cli("msg", "post", "--json", f)
        self.assertEqual(self.srv.reqs()[0].json["opId"], "from-json-op1")
        self.run_cli("msg", "post", "--json", f, "--op", "flag-op-0001")
        self.assertEqual(self.srv.reqs()[1].json["opId"], "flag-op-0001")

    def test_utf8_body_roundtrip(self):
        self.run_cli("say", "--text", "磨皮再自然一点 — “引号”", "--op", "op-test-0001")
        self.assertEqual(self.srv.reqs()[0].json["text"], "磨皮再自然一点 — “引号”")

    def test_ids_are_percent_encoded_in_paths(self):
        self.run_cli("ticket", "show", "T/../x")
        self.assertNotIn("/../", self.srv.reqs()[0].path)


if __name__ == "__main__":
    unittest.main()
