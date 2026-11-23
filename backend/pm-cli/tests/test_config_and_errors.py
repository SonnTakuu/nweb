import json
import os
import socket
import sys
import threading
import time
import unittest

from helpers import CliTestCase, FAKE_TOKEN, CLI
from fake_backend import FakeBackend

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import nweb_pm  # noqa: E402


class ConfigTests(CliTestCase):
    def test_success_prints_one_json_line_only(self):
        self.srv.route("GET", "/me", (200, {"ok": True, "version": "0.6.28"}))
        r = self.run_cli("me")
        self.assertEqual(r.code, 0)
        self.assertEqual(r.err, "")
        self.assertEqual(r.out.count("\n"), 1)
        self.assertEqual(r.json()["version"], "0.6.28")

    def test_pretty_flag_anywhere(self):
        self.srv.route("GET", "/me", (200, {"ok": True, "a": {"b": 1}}))
        for argv in (("--pretty", "me"), ("me", "--pretty")):
            r = self.run_cli(*argv)
            self.assertEqual(r.code, 0)
            self.assertGreater(r.out.count("\n"), 3)
            self.assertEqual(r.json()["a"]["b"], 1)

    def test_bearer_header_sent(self):
        self.run_cli("me")
        self.assertEqual(self.srv.reqs()[0].headers["authorization"], "Bearer " + FAKE_TOKEN)

    def test_token_file_600_ok_and_400_ok(self):
        self.assertEqual(self.run_cli("me").code, 0)
        os.chmod(self.token_file, 0o400)
        self.assertEqual(self.run_cli("me").code, 0)

    def test_token_file_wider_than_600_refused_exit5(self):
        for mode in (0o644, 0o640, 0o604, 0o666, 0o700 | 0o070):
            os.chmod(self.token_file, mode)
            n = len(self.srv.reqs())
            r = self.run_cli("me")
            self.assertEqual(r.code, 5, oct(mode))
            self.assertEqual(r.err_json()["error"]["code"], "token_file_permissions")
            self.assertEqual(len(self.srv.reqs()), n, "no request may be sent")
            self.assertNoToken(r.out, r.err)

    def test_missing_token_file_exit5(self):
        os.remove(self.token_file)
        r = self.run_cli("me")
        self.assertEqual(r.code, 5)
        self.assertEqual(r.err_json()["error"]["code"], "no_token_file")

    def test_empty_or_multiline_token_file_exit5(self):
        self.write_token("")
        self.assertEqual(self.run_cli("me").code, 5)
        self.write_token("abc def")
        self.assertEqual(self.run_cli("me").code, 5)

    def test_token_env_value_is_ignored(self):
        os.remove(self.token_file)
        r = self.run_cli("me", env={"NWEB_PM_TOKEN": FAKE_TOKEN})
        self.assertEqual(r.code, 5)
        self.assertEqual(len(self.srv.reqs()), 0)

    def test_no_token_command_line_option(self):
        r = self.run_cli("me", "--token", FAKE_TOKEN)
        self.assertEqual(r.code, 1)
        self.assertNoToken(r.err)

    def test_missing_url_exit5(self):
        self.assertEqual(self.run_cli("me", env={"NWEB_PM_URL": None}).code, 5)

    def test_url_scheme_rules(self):
        for bad in ("http://example.com", "ftp://x", "nweb.example.com", "https://u:p@example.com",
                    "http://127.0.0.1.evil.com"):
            r = self.run_cli("me", env={"NWEB_PM_URL": bad})
            self.assertEqual(r.code, 5, bad)
            self.assertEqual(r.err_json()["error"]["code"], "bad_url")
        # https and loopback http parse fine (no connection made here)
        os.environ_backup = dict(os.environ)
        try:
            for good in ("https://nweb.example.com", "http://127.0.0.1:8080", "http://localhost:9"):
                os.environ["NWEB_PM_URL"] = good
                os.environ["NWEB_PM_TOKEN_FILE"] = self.token_file
                os.environ["HOME"] = self.tmp
                ctx = nweb_pm.load_ctx()
                self.assertEqual(ctx.url, good)
        finally:
            os.environ.clear()
            os.environ.update(os.environ_backup)

    def test_config_file_and_env_priority(self):
        cfg = self.tmpfile("config.toml", '# c\nurl = "%s"\ntoken_file = "%s"\nconsumer = "from-file"\ntimeout = 7\n'
                           % (self.srv.url, self.token_file))
        env = {"NWEB_PM_URL": None, "NWEB_PM_TOKEN_FILE": None, "NWEB_PM_CONSUMER": None,
               "NWEB_PM_TIMEOUT": None, "NWEB_PM_CONFIG": cfg}
        self.assertEqual(self.run_cli("inbox", "take", env=env).code, 3)
        self.assertEqual(self.srv.reqs("GET", "/inbox")[-1].query["consumer"], "from-file")
        env["NWEB_PM_CONSUMER"] = "from-env"
        self.run_cli("inbox", "take", env=env)
        self.assertEqual(self.srv.reqs("GET", "/inbox")[-1].query["consumer"], "from-env")

    def test_default_config_location_under_home(self):
        d = os.path.join(self.tmp, ".config", "nweb-pm")
        os.makedirs(d)
        with open(os.path.join(d, "config.toml"), "w") as f:
            f.write('url = "%s"\n' % self.srv.url)
        with open(os.path.join(d, "token"), "w") as f:
            f.write(FAKE_TOKEN)
        os.chmod(os.path.join(d, "token"), 0o600)
        r = self.run_cli("me", env={"NWEB_PM_URL": None, "NWEB_PM_TOKEN_FILE": None})
        self.assertEqual(r.code, 0, r.err)

    def test_bad_config_file_exit5(self):
        cfg = self.tmpfile("config.toml", "this is not toml\n")
        self.assertEqual(self.run_cli("me", env={"NWEB_PM_CONFIG": cfg}).code, 5)

    def test_bad_timeout_and_consumer_exit5(self):
        self.assertEqual(self.run_cli("me", env={"NWEB_PM_TIMEOUT": "abc"}).code, 5)
        self.assertEqual(self.run_cli("me", env={"NWEB_PM_CONSUMER": "bad name!"}).code, 5)
        self.assertEqual(self.run_cli("me", env={"NWEB_PM_CONSUMER": "x" * 33}).code, 5)

    def test_default_consumer_is_hostname_like(self):
        self.run_cli("inbox", "take", env={"NWEB_PM_CONSUMER": None})
        c = self.srv.reqs("GET", "/inbox")[-1].query["consumer"]
        self.assertRegex(c, r"^[A-Za-z0-9-]{1,32}$")

    def test_redirect_is_not_followed_and_token_not_leaked(self):
        other = FakeBackend(self.token).start()
        self.addCleanup(other.stop)
        self.srv.route("GET", "/me", (302, {}, {"Location": other.url + "/api/collab/pm/me"}))
        r = self.run_cli("me")
        self.assertEqual(r.code, 5)
        self.assertEqual(len(other.reqs()), 0)
        self.assertEqual(r.err_json()["error"]["code"], "unexpected_redirect")


class ExitCodeTests(CliTestCase):
    def test_exit_0_ok(self):
        self.assertEqual(self.run_cli("me").code, 0)

    def test_exit_1_usage_errors(self):
        cases = [(), ("nosuchcommand",), ("ticket",), ("ticket", "new", "--project", "nweb"),
                 ("ticket", "new", "--project", "p", "--title", "t", "--op", "short"),
                 ("ticket", "new", "--json", "/nonexistent/file.json"),
                 ("card", "issue", "--ticket", "T-1"), ("ticket", "set", "T-1"),
                 ("ticket", "step", "T-1"), ("ticket", "step", "T-1", "--by", "pm"),
                 ("ticket", "lane", "T-1", "L1", "--kind", "bogus"),
                 ("inbox", "ack"), ("inbox", "show", "abc"),
                 ("say", "--text", "x", "--ticket", "T-1", "--card", "C-1"),
                 ("card", "issue", "--ticket", "T-1", "--kind", "plan", "--todo", "a", "--if-not", "b",
                  "--step", "nocolons", "--op", "op-usage-1")]
        for argv in cases:
            r = self.run_cli(*argv)
            self.assertEqual(r.code, 1, argv)
            self.assertEqual(r.out, "")
            self.assertEqual(r.err_json()["error"]["code"], "usage")
        self.assertEqual(len(self.srv.reqs()), 0, "usage errors must not reach the backend")

    def test_exit_1_bad_json_inputs(self):
        bad = self.tmpfile("bad.json", "{not json")
        arr = self.tmpfile("arr.json", "[1,2]")
        self.assertEqual(self.run_cli("ticket", "new", "--json", bad).code, 1)
        self.assertEqual(self.run_cli("ticket", "new", "--json", arr).code, 1)

    def test_exit_2_rejections(self):
        cases = [(404, "not_found", None), (400, "bad_field", "reply.items[2].q"),
                 (409, "op_id_reused", None), (422, "looks_like_secret", "todo"), (401, "bad_token", None),
                 (403, "token_not_allowed", None), (409, "rev_conflict", None)]
        for status, code, field in cases:
            err = {"code": code, "message": "m-" + code}
            if field:
                err["field"] = field
            if code == "rev_conflict":
                err["current"] = {"id": "T-1", "rev": 9}
            self.srv.route("GET", "/me", (status, {"error": err}))
            r = self.run_cli("me")
            self.assertEqual(r.code, 2, code)
            self.assertEqual(r.out, "")
            e = r.err_json()["error"]
            self.assertEqual((e["code"], e["status"]), (code, status))
            if field:
                self.assertEqual(e["field"], field)
            if code == "rev_conflict":
                self.assertEqual(e["current"]["rev"], 9)
        self.assertEqual(len(self.srv.reqs("GET", "/me")), len(cases), "4xx must not be retried")

    def test_ack_refusals_are_one_plain_sentence(self):  # BT1
        note = "secret-ish working note " * 3
        for field, want in (("result", "add where it went"), ("result.note", "shorten it"), ("result.tickets[0]", "--ticket number does not exist")):
            self.srv.route("POST", "/inbox/ack", (400, {"error": {"code": "bad_field", "message": "x", "field": field, "reason": "r"}}))
            r = self.run_cli("inbox", "ack", "7", "--note", note)
            self.assertEqual(r.code, 2, field)
            e = r.err_json()["error"]
            self.assertIn(want, e["message"])
            self.assertNotIn("reason", e)
            self.assertNotIn("secret-ish", r.err)
            self.assertEqual(len(r.err.strip().splitlines()), 1)
        r = self.run_cli("inbox", "ack", "7", "--note", "x" * 201)
        self.assertEqual(r.code, 1)
        self.assertIn("shorten it", r.err_json()["error"]["message"])
        self.assertNotIn("xxxx", r.err)

    def test_exit_2_rate_limited_keeps_retry_after(self):
        self.srv.route("GET", "/me", (429, {"error": {"code": "rate_limited", "message": "slow"}},
                                      {"Retry-After": "7"}))
        r = self.run_cli("me")
        self.assertEqual(r.code, 2)
        self.assertEqual(r.err_json()["error"]["retryAfter"], "7")

    def test_exit_2_non_json_error_body(self):
        self.srv.routes[("GET", "/me")] = [(404, None)]
        r = self.run_cli("me")
        self.assertEqual(r.code, 2)
        self.assertEqual(r.err_json()["error"]["code"], "http_404")

    def test_exit_3_wait_timeout(self):
        r = self.run_cli("inbox", "wait", "--timeout", "1", env={"NWEB_PM_POLL_SEC": "1"})
        self.assertEqual(r.code, 3)
        self.assertEqual(r.json(), {"items": [], "pending": 0})

    def test_exit_4_server_error_after_three_retries(self):
        self.srv.route("GET", "/me", (503, {"error": {"code": "unavailable", "message": "x"}}))
        r = self.run_cli("me")
        self.assertEqual(r.code, 4)
        self.assertEqual(r.err_json()["error"]["status"], 503)
        self.assertEqual(len(self.srv.reqs("GET", "/me")), 4, "1 try + 3 retries")

    def test_exit_4_connection_refused(self):
        s = socket.socket()
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
        s.close()
        r = self.run_cli("me", env={"NWEB_PM_URL": "http://127.0.0.1:%d" % port})
        self.assertEqual(r.code, 4)
        self.assertEqual(r.err_json()["error"]["code"], "network_error")
        self.assertEqual(r.out, "")

    def test_empty_200_body_is_accepted(self):
        self.srv.routes[("GET", "/me")] = [(200, None)]
        self.assertEqual(self.run_cli("me").code, 0)

    def test_exit_5_config(self):
        os.remove(self.token_file)
        self.assertEqual(self.run_cli("me").code, 5)

    def test_exit_6_superseded(self):
        self.srv.route("GET", "/inbox", (200, {"items": [], "closed": "superseded",
                                               "supersededBy": {"consumer": "hermes-pm", "at": "2026-11-18T01:00:00.000Z"}}))
        r = self.run_cli("inbox", "wait", "--take")
        self.assertEqual(r.code, 6)
        self.assertEqual(r.out, "")
        e = r.err_json()["error"]
        self.assertEqual(e["code"], "superseded")
        self.assertIn("hermes-pm", e["message"])
        self.assertIn("2026-11-18T01:00:00.000Z", e["message"])
        self.assertEqual(len(self.srv.reqs("GET", "/inbox")), 1, "no automatic reconnect")

    def test_exit_130_interrupt_signal(self):
        import signal
        p = self.popen_cli("inbox", "wait", env={"NWEB_PM_POLL_SEC": "5"})
        deadline = time.time() + 10
        while len(self.srv.reqs("GET", "/inbox")) < 2 and time.time() < deadline:
            time.sleep(0.05)
        p.send_signal(signal.SIGINT)
        out, err = p.communicate(timeout=10)
        self.assertEqual(p.returncode, 130)
        self.assertEqual(out, "")

    def test_exit_130_sigterm(self):
        import signal
        p = self.popen_cli("inbox", "wait", env={"NWEB_PM_POLL_SEC": "5"})
        deadline = time.time() + 10
        while len(self.srv.reqs("GET", "/inbox")) < 2 and time.time() < deadline:
            time.sleep(0.05)
        p.send_signal(signal.SIGTERM)
        p.communicate(timeout=10)
        self.assertEqual(p.returncode, 130)


class SecretLeakTests(CliTestCase):
    def test_token_never_in_output_even_when_server_echoes_it(self):
        # the fake answers 401 with "bad token (got Bearer <token>)" when the token is wrong;
        # make the server expect a different token so it echoes ours back.
        self.srv.token = "something-else"
        r = self.run_cli("me")
        self.assertEqual(r.code, 2)
        self.assertNoToken(r.out, r.err)
        self.assertIn("***", r.err)

    def test_token_not_in_output_on_5xx_network_config_usage(self):
        self.srv.route("GET", "/me", (500, {"error": {"code": "x", "message": "boom " + FAKE_TOKEN}}))
        r = self.run_cli("me")
        self.assertNoToken(r.out, r.err)
        r = self.run_cli("me", "--bogus")
        self.assertNoToken(r.out, r.err)
        os.chmod(self.token_file, 0o644)
        r = self.run_cli("me")
        self.assertNoToken(r.out, r.err)
        r = self.run_cli("--help")
        self.assertNoToken(r.out, r.err)

    def test_token_not_in_request_url_or_body(self):
        self.run_cli("say", "--text", "hi", "--op", "say-op-12345")
        for rq in self.srv.reqs():
            self.assertNotIn(self.token, rq.raw.decode("utf-8"))
            self.assertNotIn(self.token, rq.path + json.dumps(rq.query))


class RetryTests(CliTestCase):
    def test_retry_reuses_same_opid_and_body_even_when_generated(self):
        self.srv.route("POST", "/messages", (503, {"error": {"code": "u", "message": "u"}}),
                       (503, {"error": {"code": "u", "message": "u"}}),
                       (201, {"message": {"id": "M-1"}}))
        r = self.run_cli("msg", "post", "--kind", "info", "--text", "hi")  # no --op: generated
        self.assertEqual(r.code, 0)
        rs = self.srv.reqs("POST", "/messages")
        self.assertEqual(len(rs), 3)
        ops = set(x.json["opId"] for x in rs)
        self.assertEqual(len(ops), 1)
        self.assertRegex(ops.pop(), r"^[A-Za-z0-9_-]{8,64}$")
        self.assertEqual(rs[0].raw, rs[2].raw)

    def test_fixed_op_survives_dropped_connection(self):
        self.srv.route("POST", "/messages", "drop", (201, {"message": {"id": "M-1"}}))
        r = self.run_cli("msg", "post", "--kind", "info", "--text", "hi", "--op", "inbox-131-info")
        self.assertEqual(r.code, 0, r.err)
        rs = self.srv.reqs("POST", "/messages")
        self.assertEqual([x.json["opId"] for x in rs], ["inbox-131-info", "inbox-131-info"])

    def test_two_separate_calls_without_op_get_different_ops(self):
        self.run_cli("msg", "post", "--kind", "info", "--text", "hi")
        self.run_cli("msg", "post", "--kind", "info", "--text", "hi")
        a, b = [x.json["opId"] for x in self.srv.reqs("POST", "/messages")]
        self.assertNotEqual(a, b)

    def test_delete_lane_retry_keeps_op_in_query(self):
        self.srv.route("DELETE", "/tickets/T-1/lanes/L1", (502, {"error": {"code": "x", "message": "x"}}),
                       (200, {"ticket": {}}))
        r = self.run_cli("ticket", "lane-rm", "T-1", "L1", "--op", "lane-rm-0001")
        self.assertEqual(r.code, 0)
        self.assertEqual([x.query["opId"] for x in self.srv.reqs("DELETE")], ["lane-rm-0001"] * 2)

    def test_4xx_not_retried_for_writes(self):
        self.srv.route("POST", "/messages", (409, {"error": {"code": "op_id_reused", "message": "m"}}))
        r = self.run_cli("msg", "post", "--kind", "info", "--text", "hi", "--op", "same-op-0001")
        self.assertEqual(r.code, 2)
        self.assertEqual(len(self.srv.reqs("POST", "/messages")), 1)


if __name__ == "__main__":
    unittest.main()
