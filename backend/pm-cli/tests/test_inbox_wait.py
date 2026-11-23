"""Section 4.4: the six behaviours of `inbox wait`, plus take/lease."""
import json
import socket
import threading
import time
import unittest
import urllib.request

from helpers import CliTestCase, FAKE_TOKEN
from fake_backend import FakeBackend


def wait_until(cond, secs=10.0):
    end = time.time() + secs
    while time.time() < end:
        if cond():
            return True
        time.sleep(0.02)
    return False


class WaitTests(CliTestCase):
    POLL = {"NWEB_PM_POLL_SEC": "2"}

    def inbox_reqs(self):
        return self.srv.reqs("GET", "/inbox")

    # 1. asks once first; an existing item returns at once with exit 0
    def test_1_existing_item_returns_immediately(self):
        self.srv.inbox.add(text="hello")
        t0 = time.time()
        r = self.run_cli("inbox", "wait", "--take", env=self.POLL)
        self.assertEqual(r.code, 0, r.err)
        out = r.json()
        self.assertEqual([i["text"] for i in out["items"]], ["hello"])
        self.assertIn("pending", out)
        rs = self.inbox_reqs()
        self.assertEqual(len(rs), 1)
        self.assertEqual(rs[0].query["wait"], "0", "first request only asks, does not hang")
        self.assertEqual(rs[0].query["state"], "new")
        self.assertEqual(rs[0].query["take"], "1")
        self.assertEqual(rs[0].query["consumer"], "test-consumer")
        self.assertLess(time.time() - t0, 5)

    # 2 + 3. long polls in rounds; item arrives while hanging
    def test_2_3_hangs_in_long_poll_rounds_until_item_arrives(self):
        p = self.popen_cli("inbox", "wait", "--take", "--lease", "300", "--limit", "3", env=self.POLL)
        self.assertTrue(wait_until(lambda: len(self.inbox_reqs()) >= 3), "should keep re-polling")
        self.assertIsNone(p.poll(), "must still be waiting")
        waits = [x.query["wait"] for x in self.inbox_reqs()]
        self.assertEqual(waits[0], "0")
        self.assertEqual(set(waits[1:]), {"2"})
        self.srv.inbox.add(text="late arrival")
        out, err = p.communicate(timeout=10)
        self.assertEqual(p.returncode, 0, err)
        self.assertEqual(json.loads(out)["items"][0]["text"], "late arrival")
        last = self.inbox_reqs()[-1].query
        self.assertEqual((last["lease"], last["limit"], last["take"]), ("300", "3", "1"))
        # --take: the item is now taken on the server side
        self.assertEqual(self.srv.inbox.items[0]["state"], "taken")
        self.assertEqual(self.srv.inbox.items[0]["takenBy"], "test-consumer")

    def test_without_take_item_stays_new(self):
        self.srv.inbox.add(text="x")
        r = self.run_cli("inbox", "wait", env=self.POLL)
        self.assertEqual(r.code, 0)
        self.assertEqual(self.inbox_reqs()[0].query["take"], "0")
        self.assertEqual(self.srv.inbox.items[0]["state"], "new")

    # 4. timeout
    def test_4_timeout_exit_3_with_empty_items(self):
        t0 = time.time()
        r = self.run_cli("inbox", "wait", "--timeout", "2", env={"NWEB_PM_POLL_SEC": "50"})
        self.assertEqual(r.code, 3)
        self.assertEqual(r.json(), {"items": [], "pending": 0})
        self.assertEqual(r.err, "")
        self.assertGreaterEqual(time.time() - t0, 1.8)
        self.assertLess(time.time() - t0, 8)
        # the last long poll was shortened to the remaining time
        self.assertLessEqual(int(self.inbox_reqs()[-1].query["wait"]), 2)

    def test_4_default_timeout_zero_means_wait_forever(self):
        p = self.popen_cli("inbox", "wait", env={"NWEB_PM_POLL_SEC": "1"})
        time.sleep(3.5)
        self.assertIsNone(p.poll())
        p.terminate()
        p.communicate(timeout=10)
        self.assertEqual(p.returncode, 130)

    # 2 (reconnect). server drops connections / answers 5xx: keep going, never exit
    def test_reconnects_after_dropped_connections_and_5xx(self):
        self.srv.route("GET", "/inbox", "drop", (503, {"error": {"code": "x", "message": "x"}}), "drop")
        p = self.popen_cli("inbox", "wait", "--take", env=self.POLL)
        self.assertTrue(wait_until(lambda: len(self.inbox_reqs()) >= 3), "retries after drop/5xx")
        self.assertIsNone(p.poll(), "must not exit while the network is flaky")
        # back to normal: remove the canned route and add an item
        del self.srv.routes[("GET", "/inbox")]
        self.srv.inbox.add(text="after outage")
        out, err = p.communicate(timeout=15)
        self.assertEqual(p.returncode, 0, err)
        self.assertEqual(json.loads(out)["items"][0]["text"], "after outage")

    def test_reconnects_when_server_is_down_then_up_again(self):
        port = self.srv.server_address[1]
        self.srv.stop()
        p = self.popen_cli("inbox", "wait", "--take", env=dict(self.POLL, NWEB_PM_URL="http://127.0.0.1:%d" % port))
        time.sleep(1.5)
        self.assertIsNone(p.poll(), "connection refused must not end the wait")
        srv2 = FakeBackend(self.token, port=port).start()
        self.addCleanup(srv2.stop)
        srv2.inbox.add(text="back online")
        out, err = p.communicate(timeout=20)
        self.assertEqual(p.returncode, 0, err)
        self.assertEqual(json.loads(out)["items"][0]["text"], "back online")

    def test_backoff_grows_2_4_8_and_is_capped_at_60(self):
        import argparse
        import os
        import sys
        from unittest import mock
        sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
        import nweb_pm
        ctx = nweb_pm.Ctx("http://127.0.0.1:1", "t", "c", 5)
        ctx.backoff_scale = 1.0
        calls = {"n": 0}

        def fake(ctx_, query, wait):
            calls["n"] += 1
            if calls["n"] <= 8:
                raise nweb_pm.NetError("down")
            return {"items": [{"seq": 1}], "pending": 0}, 200, {}

        sleeps = []
        args = argparse.Namespace(take=True, timeout=0, limit=None, lease=None)
        with mock.patch.object(nweb_pm, "call_once_for_wait", fake), \
                mock.patch.object(nweb_pm.time, "sleep", lambda s: sleeps.append(s)):
            res = nweb_pm.cmd_inbox_wait(ctx, args)
        self.assertEqual(res["items"][0]["seq"], 1)
        self.assertEqual(sleeps, [2, 4, 8, 16, 32, 60, 60, 60])

    # 5. superseded
    def test_5_superseded_by_other_listener_exit_6(self):
        p = self.popen_cli("inbox", "wait", "--take", env={"NWEB_PM_POLL_SEC": "10"})
        self.assertTrue(wait_until(lambda: len(self.inbox_reqs()) >= 2))
        time.sleep(0.2)
        # a second listener (another consumer) starts a long poll
        url = self.srv.url + "/api/collab/pm/inbox?state=new&wait=1&take=1&consumer=hermes-pm"
        rq = urllib.request.Request(url, headers={"Authorization": "Bearer " + FAKE_TOKEN})
        t = threading.Thread(target=lambda: urllib.request.urlopen(rq, timeout=10).read(), daemon=True)
        t.start()
        out, err = p.communicate(timeout=15)
        self.assertEqual(p.returncode, 6, err)
        self.assertEqual(out, "")
        e = json.loads(err)["error"]
        self.assertEqual(e["code"], "superseded")
        self.assertIn("hermes-pm", e["message"])
        self.assertIn("2026-11-18T01:20:15.000Z", e["message"])
        n = len(self.inbox_reqs())
        time.sleep(0.5)
        self.assertEqual(len(self.inbox_reqs()), n, "must not reconnect by itself")
        t.join(timeout=5)

    # 6. interrupt
    def test_6_sigint_exits_130_and_leaves_taken_items_alone(self):
        import signal
        p = self.popen_cli("inbox", "wait", "--take", env={"NWEB_PM_POLL_SEC": "10"})
        self.assertTrue(wait_until(lambda: len(self.inbox_reqs()) >= 2))
        t0 = time.time()
        p.send_signal(signal.SIGINT)
        out, err = p.communicate(timeout=10)
        self.assertEqual(p.returncode, 130)
        self.assertLess(time.time() - t0, 3, "must leave at once, not after the long poll")
        self.assertEqual(out, "")

    def test_4xx_during_wait_exits_2(self):
        self.srv.route("GET", "/inbox", (403, {"error": {"code": "bad_token", "message": "no"}}))
        r = self.run_cli("inbox", "wait")
        self.assertEqual(r.code, 2)

    def test_429_during_wait_backs_off_and_keeps_waiting(self):
        # real backend: 429 with retry-after (own bucket for polling); the listener must not die of it
        self.srv.route("GET", "/inbox", (429, {"error": {"code": "rate_limited", "message": "x"}},
                                         {"retry-after": "1"}),
                       (200, {"items": [{"seq": 1, "kind": "say"}], "pending": 0, "nextDeliverAt": None,
                              "closed": None}))
        env = dict(self.POLL)
        env["NWEB_PM_BACKOFF_SCALE"] = "0.05"
        r = self.run_cli("inbox", "wait", "--take", env=env)
        self.assertEqual(r.code, 0, r.err)
        self.assertEqual(r.json()["items"][0]["seq"], 1)
        self.assertEqual(len(self.inbox_reqs()), 2)

    def test_empty_instant_replies_do_not_hammer_server(self):
        self.srv.route("GET", "/inbox", (200, {"items": [], "pending": 0, "nextDeliverAt": None, "closed": None}))
        env = {"NWEB_PM_BACKOFF_SCALE": "1"}
        p = self.popen_cli("inbox", "wait", "--timeout", "3", env=env)
        out, err = p.communicate(timeout=15)
        self.assertEqual(p.returncode, 3)
        self.assertLessEqual(len(self.inbox_reqs()), 6)

    def test_long_poll_socket_timeout_is_longer_than_wait(self):
        # NWEB_PM_TIMEOUT=1 (per request) must not cut a 2 s long poll short
        p = self.popen_cli("inbox", "wait", "--take", env={"NWEB_PM_TIMEOUT": "1", "NWEB_PM_POLL_SEC": "2"})
        time.sleep(3.5)
        n = len(self.inbox_reqs())
        self.assertLessEqual(n, 4, "connections are not being cut at 1 s: %d requests" % n)
        self.srv.inbox.add(text="ok")
        out, err = p.communicate(timeout=10)
        self.assertEqual(p.returncode, 0, err)


class TakeTests(CliTestCase):
    def test_take_exit_3_when_empty_and_0_when_item(self):
        r = self.run_cli("inbox", "take")
        self.assertEqual(r.code, 3)
        self.assertEqual(r.json()["items"], [])
        self.srv.inbox.add(text="a")
        self.srv.inbox.add(text="b")
        r = self.run_cli("inbox", "take", "--limit", "1")
        self.assertEqual(r.code, 0)
        self.assertEqual(len(r.json()["items"]), 1)
        self.assertEqual(r.json()["pending"], 1)

    def test_lease_expiry_redelivers(self):
        self.srv.inbox.add(text="a")
        self.assertEqual(self.run_cli("inbox", "take", "--lease", "60").code, 0)
        self.assertEqual(self.run_cli("inbox", "take").code, 3, "leased item is not delivered again")
        self.srv.inbox.items[0]["leaseUntil"] = time.time() - 1  # lease ran out, no ack
        r = self.run_cli("inbox", "take")
        self.assertEqual(r.code, 0)
        self.assertEqual(r.json()["items"][0]["text"], "a")
        self.assertEqual(self.srv.inbox.items[0]["attempts"], 1)

    def test_take_superseded_exit_6(self):
        self.srv.route("GET", "/inbox", (200, {"items": [], "closed": "superseded",
                                               "supersededBy": {"consumer": "x", "at": "t"}}))
        self.assertEqual(self.run_cli("inbox", "take").code, 6)


if __name__ == "__main__":
    unittest.main()
