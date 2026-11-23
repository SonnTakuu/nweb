import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

from fake_backend import FakeBackend

HERE = os.path.dirname(os.path.abspath(__file__))
CLI = os.path.join(os.path.dirname(HERE), "nweb_pm.py")
FAKE_TOKEN = "nwcp_FAKEtestTOKEN0123456789abcdefXYZ"


class Result(object):
    def __init__(self, code, out, err):
        self.code, self.out, self.err = code, out, err

    def json(self):
        return json.loads(self.out)

    def err_json(self):
        return json.loads(self.err)


class CliTestCase(unittest.TestCase):
    token = FAKE_TOKEN

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="nwebpm-test-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.token_file = os.path.join(self.tmp, "token")
        self.write_token(self.token)
        self.srv = FakeBackend(self.token).start()
        self.addCleanup(self.srv.stop)

    def write_token(self, tok, mode=0o600):
        with open(self.token_file, "w") as f:
            f.write(tok + "\n")
        os.chmod(self.token_file, mode)

    def env(self, **extra):
        env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": self.tmp,
               "NWEB_PM_URL": self.srv.url, "NWEB_PM_TOKEN_FILE": self.token_file,
               "NWEB_PM_BACKOFF_SCALE": "0.02", "NWEB_PM_CONSUMER": "test-consumer",
               "NWEB_PM_TIMEOUT": "5"}
        for k, v in extra.items():
            if v is None:
                env.pop(k, None)
            else:
                env[k] = v
        return env

    def run_cli(self, *args, **kw):
        stdin = kw.pop("stdin", None)
        env = self.env(**kw.pop("env", {}))
        p = subprocess.run([sys.executable, CLI] + list(args), input=stdin, env=env, cwd=self.tmp,
                           stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True, timeout=60)
        return Result(p.returncode, p.stdout, p.stderr)

    def popen_cli(self, *args, **kw):
        env = self.env(**kw.pop("env", {}))
        return subprocess.Popen([sys.executable, CLI] + list(args), env=env, cwd=self.tmp,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True)

    def tmpfile(self, name, content, binary=False):
        p = os.path.join(self.tmp, name)
        with open(p, "wb" if binary else "w") as f:
            f.write(content)
        return p

    def assertNoToken(self, *texts):
        for t in texts:
            self.assertNotIn(self.token, t)
