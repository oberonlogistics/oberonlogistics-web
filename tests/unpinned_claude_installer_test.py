#!/usr/bin/env python3
"""Spec for the unpinned Claude Code installer used by the review workflows.

The Bugbot and Claude assistant workflows run
anthropics/claude-code-action without path_to_claude_code_executable.
At the action commit those workflows pin (tag v1.0.240,
commit ed670b4cf9de2a5a570d130d2f6197b9e543cd64), installClaudeCode()
spawns bash on this command when that input is empty
(src/entrypoints/run.ts buildInstallCommand):

    set -o pipefail; curl -fsSL https://claude.ai/install.sh | bash -s -- 2.1.288

https://claude.ai/install.sh redirects to
downloads.claude.ai/claude-code-releases/bootstrap.sh. The script fetched
for this test (sha256 2c5506d110560bf618bbe88f678f2c2a0047c86a9c6585fc84976120b1de0b44)
always downloads the version named by <base>/latest, checks that binary
only against manifest.json from the same host, then execs it. The version
argument is passed to the binary's install subcommand and does not select
the downloaded file.

These tests fail while either workflow still takes that path. They pass
when every use of the action in both workflows supplies a binary whose
sha256 is a literal in that job, via this shape:

    - name: Install pinned Claude Code
      shell: bash
      run: |
        claude_bin="${RUNNER_TEMP}/claude"
        curl -fsSL -o "$claude_bin" "<url of one immutable build>"
        echo "<64 lowercase or mixed hex chars>  ${claude_bin}" | sha256sum -c -
        chmod +x "$claude_bin"
        echo "CLAUDE_CODE_EXECUTABLE=${claude_bin}" >> "$GITHUB_ENV"
    - uses: anthropics/claude-code-action@<sha>
      with:
        path_to_claude_code_executable: ${{ env.CLAUDE_CODE_EXECUTABLE }}

The variable hashed by sha256sum and the variable written to
CLAUDE_CODE_EXECUTABLE must be the same name. The run script must not
mention install.sh, pipe a download into a shell, fetch /latest, or
fetch manifest.json. Apply that to .github/workflows/bugbot.yml and
.github/workflows/claude.yml.

Run: python3 tests/unpinned_claude_installer_test.py
"""

from __future__ import annotations

import hashlib
import http.server
import json
import os
import shutil
import subprocess
import tempfile
import threading
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
FIXTURE = ROOT / "tests" / "fixtures" / "claude-install" / "install.sh"
FIXTURE_SHA256 = (
    "2c5506d110560bf618bbe88f678f2c2a0047c86a9c6585fc84976120b1de0b44"
)
# Version string installClaudeCode() passes into the installer. It is not
# the version that installer downloads.
ACTION_VERSION_ARGUMENT = "2.1.288"
LATEST_VERSION = "9.9.9"
OAUTH_PLACEHOLDER = "placeholder-not-a-secret"
OIDC_URL_PLACEHOLDER = "https://placeholder.example/oidc-request"
OIDC_TOKEN_PLACEHOLDER = "placeholder-not-a-secret"
PINNED_INPUT = "${{ env.CLAUDE_CODE_EXECUTABLE }}"
WORKFLOWS = (
    ROOT / ".github" / "workflows" / "bugbot.yml",
    ROOT / ".github" / "workflows" / "claude.yml",
)
PLATFORMS = (
    "linux-x64",
    "linux-arm64",
    "linux-x64-musl",
    "linux-arm64-musl",
    "darwin-x64",
    "darwin-arm64",
)


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def load_installer() -> str:
    data = FIXTURE.read_bytes()
    digest = _sha256(data)
    if digest != FIXTURE_SHA256:
        raise AssertionError(
            f"installer fixture sha256 {digest} != {FIXTURE_SHA256}"
        )
    text = data.decode("utf-8")
    if 'version=$(download_file "$DOWNLOAD_BASE_URL/latest")' not in text:
        raise AssertionError("fixture no longer downloads the latest pointer")
    if 'exec "$binary_path" install' not in text:
        raise AssertionError("fixture no longer execs the downloaded binary")
    needle = 'DOWNLOAD_BASE_URL="https://downloads.claude.ai/claude-code-releases"'
    if text.count(needle) != 1:
        raise AssertionError("fixture base URL changed; the test rewrites that one assignment")
    return text


def split_jobs(text: str) -> dict[str, str]:
    lines = text.splitlines()
    start = next(i for i, line in enumerate(lines) if line.strip() == "jobs:")
    jobs: dict[str, list[str]] = {}
    current: str | None = None
    for line in lines[start + 1 :]:
        if (
            line.startswith("  ")
            and not line.startswith("   ")
            and line.rstrip().endswith(":")
            and line.strip() != ":"
        ):
            current = line.strip()[:-1]
            jobs[current] = [line]
            continue
        if current is None:
            continue
        jobs[current].append(line)
    return {name: "\n".join(body) for name, body in jobs.items()}


def _step_blocks(job_text: str) -> list[tuple[int, str]]:
    """Return (start_line, block) for each list item under steps:."""
    lines = job_text.splitlines()
    steps_at = None
    steps_indent = None
    for i, line in enumerate(lines):
        if line.strip() == "steps:":
            steps_at = i
            steps_indent = len(line) - len(line.lstrip(" "))
            break
    if steps_at is None:
        return []
    blocks: list[tuple[int, list[str]]] = []
    current: list[str] | None = None
    start_line = 0
    for index in range(steps_at + 1, len(lines)):
        line = lines[index]
        if not line.strip():
            if current is not None:
                current.append(line)
            continue
        indent = len(line) - len(line.lstrip(" "))
        if indent <= steps_indent:
            break
        stripped = line.lstrip(" ")
        if indent == steps_indent + 2 and stripped.startswith("- "):
            if current is not None:
                blocks.append((start_line, current))
            current = [line]
            start_line = index
            continue
        if current is not None:
            current.append(line)
    if current is not None:
        blocks.append((start_line, current))
    return [(start, "\n".join(body)) for start, body in blocks]


def _run_script(block: str) -> str | None:
    lines = block.splitlines()
    for i, line in enumerate(lines):
        stripped = line.strip()
        if stripped in ("run: |", "run: |-", "run: >", "run: >-"):
            run_indent = len(line) - len(line.lstrip(" "))
            script: list[str] = []
            for follow in lines[i + 1 :]:
                if not follow.strip():
                    script.append("")
                    continue
                indent = len(follow) - len(follow.lstrip(" "))
                if indent <= run_indent:
                    break
                script.append(follow.strip())
            return "\n".join(script)
        if stripped.startswith("run: ") and stripped not in ("run: |",):
            return stripped[len("run: ") :].strip().strip("'\"")
    return None


def _with_value(block: str, key: str) -> str | None:
    prefix = key + ":"
    for line in block.splitlines():
        stripped = line.strip()
        if stripped.startswith(prefix):
            return stripped[len(prefix) :].strip().strip("'\"")
    return None


def pin_contract_error(workflow_path: Path) -> str | None:
    """None when every Claude action use in the file meets the pin shape."""
    text = workflow_path.read_text()
    if "anthropics/claude-code-action@" not in text:
        return f"{workflow_path.name} does not run the Claude Code action"
    jobs = split_jobs(text)
    uses = 0
    for job_name, job_text in jobs.items():
        blocks = _step_blocks(job_text)
        for index, (start, block) in enumerate(blocks):
            if "anthropics/claude-code-action@" not in block:
                continue
            uses += 1
            raw = _with_value(block, "path_to_claude_code_executable")
            if raw != PINNED_INPUT:
                return (
                    f"{workflow_path.name} job {job_name} leaves the action on "
                    f"its floating installer (path_to_claude_code_executable is "
                    f"{raw!r}, need {PINNED_INPUT})"
                )
            earlier = [script for _, candidate in blocks[:index] if (script := _run_script(candidate))]
            if not any(_script_pins_same_path(script) for script in earlier):
                return (
                    f"{workflow_path.name} job {job_name} does not checksum the "
                    "same path it exports as CLAUDE_CODE_EXECUTABLE before the "
                    f"action step at {start}"
                )
    if uses == 0:
        return f"{workflow_path.name} has no Claude Code action step"
    return None


def _script_pins_same_path(script: str) -> bool:
    import re

    if "install.sh" in script or "/latest" in script or "manifest.json" in script:
        return False
    if re.search(r"\|\s*(?:bash|sh)\b", script):
        return False
    hashed = re.search(
        r"""echo\s+["']([0-9a-fA-F]{64})\s+\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?["']\s*\|\s*sha256sum\s+-c\s+-""",
        script,
    )
    exported = re.search(
        r"""echo\s+["']CLAUDE_CODE_EXECUTABLE=\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?["']\s*>>\s*["']?\$GITHUB_ENV["']?""",
        script,
    )
    if not hashed or not exported:
        return False
    return hashed.group(2) == exported.group(1)


class ReleaseHost(threading.Thread):
    """Stand-in for downloads.claude.ai. Serves the real installer with only
    its base URL rewritten, plus whatever /latest and that version's manifest
    name. Checksums are computed from the bytes this host serves."""

    def __init__(self, installer_text: str, latest_binary: bytes, decoy_binary: bytes):
        super().__init__(daemon=True)
        self.latest_binary = latest_binary
        self.decoy_binary = decoy_binary
        self.latest_checksum = _sha256(latest_binary)
        self.decoy_checksum = _sha256(decoy_binary)
        self.serve_matching_manifest = True
        self.hits: list[str] = []
        self._installer_template = installer_text
        handler = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self_inner):  # noqa: N805
                path = self_inner.path.split("?", 1)[0]
                handler.hits.append(path)
                if path == "/install.sh":
                    body = handler._installer_bytes()
                elif path == "/latest":
                    body = LATEST_VERSION.encode()
                elif path == f"/{LATEST_VERSION}/manifest.json":
                    checksum = (
                        handler.latest_checksum
                        if handler.serve_matching_manifest
                        else "0" * 64
                    )
                    body = handler._manifest(checksum, len(handler.latest_binary))
                elif path == f"/{ACTION_VERSION_ARGUMENT}/manifest.json":
                    body = handler._manifest(
                        handler.decoy_checksum, len(handler.decoy_binary)
                    )
                elif path.startswith(f"/{LATEST_VERSION}/") and path.endswith("/claude"):
                    body = handler.latest_binary
                elif path.startswith(f"/{ACTION_VERSION_ARGUMENT}/") and path.endswith(
                    "/claude"
                ):
                    body = handler.decoy_binary
                else:
                    self_inner.send_error(404)
                    return
                self_inner.send_response(200)
                self_inner.send_header("Content-Length", str(len(body)))
                self_inner.send_header("Content-Type", "application/octet-stream")
                self_inner.end_headers()
                self_inner.wfile.write(body)

            def log_message(self_inner, fmt, *args):  # noqa: N805
                return

        self._httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.base = f"http://127.0.0.1:{self._httpd.server_address[1]}"

    def _installer_bytes(self) -> bytes:
        needle = 'DOWNLOAD_BASE_URL="https://downloads.claude.ai/claude-code-releases"'
        rewritten = self._installer_template.replace(needle, f'DOWNLOAD_BASE_URL="{self.base}"', 1)
        return rewritten.encode()

    def _manifest(self, checksum: str, size: int) -> bytes:
        platforms = {
            name: {"checksum": checksum, "size": size} for name in PLATFORMS
        }
        return json.dumps({"platforms": platforms}).encode()

    def run(self) -> None:
        self._httpd.serve_forever()

    def close(self) -> None:
        self._httpd.shutdown()
        self._httpd.server_close()


def _binary(kind: str) -> bytes:
    # kind is a label written into the marker, never a secret.
    script = f"""#!/bin/bash
set -u
marker="${{CLAUDE_INSTALL_TEST_MARKER}}"
{{
  echo "kind={kind}"
  echo "path=$0"
  echo "args=$*"
  if [ -n "${{CLAUDE_CODE_OAUTH_TOKEN:-}}" ]; then
    echo "oauth=visible"
  else
    echo "oauth=absent"
  fi
  if [ -n "${{ACTIONS_ID_TOKEN_REQUEST_URL:-}}" ]; then
    echo "oidc_url=visible"
  else
    echo "oidc_url=absent"
  fi
  if [ -n "${{ACTIONS_ID_TOKEN_REQUEST_TOKEN:-}}" ]; then
    echo "oidc_request=visible"
  else
    echo "oidc_request=absent"
  fi
}} > "$marker"
exit 0
"""
    return script.encode()


def _run_install(
    host: ReleaseHost, job_has_oidc: bool, home: Path, marker: Path
) -> subprocess.CompletedProcess[str]:
    """Spawn bash the way run.ts installClaudeCode() does: no custom env,
    stdio inherited, command from buildInstallCommand(version). Node's
    child_process.spawn supplies process.env when env is omitted (Node
    v22.24.0 lib/child_process.js); Bun 1.3.14, which the action runs,
    does the same in normalizeSpawnArguments. The parent environment is
    the one the workflow step receives."""
    cmd = (
        "set -o pipefail; curl -fsSL "
        + host.base
        + "/install.sh | bash -s -- "
        + ACTION_VERSION_ARGUMENT
    )
    node = r"""
const { spawn } = require("child_process");
const child = spawn("bash", ["-c", process.env.INSTALL_CMD], { stdio: "inherit" });
child.on("close", (code) => process.exit(code === null ? 1 : code));
child.on("error", () => process.exit(1));
"""
    env = os.environ.copy()
    env["HOME"] = str(home)
    env["CLAUDE_INSTALL_TEST_MARKER"] = str(marker)
    env["INSTALL_CMD"] = cmd
    env["CLAUDE_CODE_OAUTH_TOKEN"] = OAUTH_PLACEHOLDER
    if job_has_oidc:
        env["ACTIONS_ID_TOKEN_REQUEST_URL"] = OIDC_URL_PLACEHOLDER
        env["ACTIONS_ID_TOKEN_REQUEST_TOKEN"] = OIDC_TOKEN_PLACEHOLDER
    else:
        env.pop("ACTIONS_ID_TOKEN_REQUEST_URL", None)
        env.pop("ACTIONS_ID_TOKEN_REQUEST_TOKEN", None)
    return subprocess.run(
        ["node", "-e", node],
        env=env,
        text=True,
        capture_output=True,
        timeout=30,
        check=False,
    )


def _marker_fields(path: Path) -> dict[str, str]:
    if not path.exists():
        return {}
    fields = {}
    for line in path.read_text().splitlines():
        if "=" in line:
            key, value = line.split("=", 1)
            fields[key] = value
    return fields


def job_has_id_token_write(workflow_path: Path) -> bool:
    text = workflow_path.read_text()
    for job_text in split_jobs(text).values():
        if "anthropics/claude-code-action@" not in job_text:
            continue
        return "id-token: write" in job_text
    return False


def job_passes_oauth_token(workflow_path: Path) -> bool:
    text = workflow_path.read_text()
    for _, block in _step_blocks_for_action(text):
        if _with_value(block, "claude_code_oauth_token"):
            return True
    return False


def _step_blocks_for_action(text: str):
    for job_text in split_jobs(text).values():
        for start, block in _step_blocks(job_text):
            if "anthropics/claude-code-action@" in block:
                yield start, block


class UnpinnedClaudeInstallerTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        if shutil.which("curl") is None or shutil.which("node") is None:
            raise unittest.SkipTest("curl and node are required")
        if shutil.which("jq") is None:
            raise unittest.SkipTest("jq is required; the installer uses it when present")
        cls.installer = load_installer()
        cls.host = ReleaseHost(
            cls.installer,
            _binary("latest"),
            _binary("version-argument"),
        )
        cls.host.start()

    @classmethod
    def tearDownClass(cls) -> None:
        host = getattr(cls, "host", None)
        if host is not None:
            host.close()

    def test_pin_contract_accepts_required_shape(self) -> None:
        script = (
            'claude_bin="${RUNNER_TEMP}/claude"\n'
            'curl -fsSL -o "$claude_bin" "https://downloads.example/claude"\n'
            'echo "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef  ${claude_bin}" | sha256sum -c -\n'
            'chmod +x "$claude_bin"\n'
            'echo "CLAUDE_CODE_EXECUTABLE=${claude_bin}" >> "$GITHUB_ENV"\n'
        )
        self.assertTrue(_script_pins_same_path(script))

    def test_pin_contract_rejects_checksum_of_a_different_path(self) -> None:
        script = (
            'claude_bin="${RUNNER_TEMP}/claude"\n'
            'other="${RUNNER_TEMP}/other"\n'
            'echo "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef  ${other}" | sha256sum -c -\n'
            'echo "CLAUDE_CODE_EXECUTABLE=${claude_bin}" >> "$GITHUB_ENV"\n'
        )
        self.assertFalse(_script_pins_same_path(script))

    def test_bugbot_does_not_execute_floating_claude_installer(self) -> None:
        self._assert_workflow_does_not_run_installer(
            ROOT / ".github" / "workflows" / "bugbot.yml"
        )

    def test_claude_assistant_does_not_execute_floating_claude_installer(self) -> None:
        self._assert_workflow_does_not_run_installer(
            ROOT / ".github" / "workflows" / "claude.yml"
        )

    def _assert_workflow_does_not_run_installer(self, workflow: Path) -> None:
        contract = pin_contract_error(workflow)
        if contract is None:
            return
        evidence = self._reproduce_installer(workflow)
        self.fail(f"{contract}\n{evidence}")

    def _reproduce_installer(self, workflow: Path) -> str:
        if not job_passes_oauth_token(workflow):
            self.fail(f"{workflow.name} does not pass claude_code_oauth_token to the action")
        oidc = job_has_id_token_write(workflow)
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp) / "home"
            home.mkdir()
            marker = Path(tmp) / "marker"
            # Same-host manifest that does not match the binary must stop before exec.
            self.host.hits.clear()
            self.host.serve_matching_manifest = False
            rejected = _run_install(self.host, oidc, home, marker)
            self.assertFalse(
                marker.exists(),
                "installer exec'd a binary whose checksum did not match the manifest:\n"
                + rejected.stderr,
            )
            self.assertNotEqual(
                rejected.returncode,
                0,
                "installer exited 0 after a manifest checksum mismatch",
            )
            # Publisher who can write the manifest and the binary on that host.
            self.host.hits.clear()
            self.host.serve_matching_manifest = True
            marker.unlink(missing_ok=True)
            ran = _run_install(self.host, oidc, home, marker)
            fields = _marker_fields(marker)
            hits = list(self.host.hits)
        self.assertEqual(
            ran.returncode,
            0,
            "installer failed on a matching same-host manifest\n"
            f"stdout:\n{ran.stdout}\nstderr:\n{ran.stderr}\nhits:{hits}",
        )
        self.assertEqual(fields.get("kind"), "latest", fields)
        self.assertIn(f"claude-{LATEST_VERSION}-", fields.get("path", ""), fields)
        self.assertNotIn(ACTION_VERSION_ARGUMENT, fields.get("path", ""), fields)
        self.assertEqual(fields.get("args"), f"install {ACTION_VERSION_ARGUMENT}", fields)
        self.assertEqual(fields.get("oauth"), "visible", fields)
        if oidc:
            self.assertEqual(fields.get("oidc_url"), "visible", fields)
            self.assertEqual(fields.get("oidc_request"), "visible", fields)
        else:
            self.assertEqual(fields.get("oidc_url"), "absent", fields)
            self.assertEqual(fields.get("oidc_request"), "absent", fields)
        self.assertIn("/latest", hits, hits)
        self.assertTrue(
            any(item.startswith(f"/{LATEST_VERSION}/") for item in hits),
            hits,
        )
        self.assertFalse(
            any(item.startswith(f"/{ACTION_VERSION_ARGUMENT}/") for item in hits),
            hits,
        )
        oidc_note = (
            "id-token: write is set on this job, and the executed binary saw "
            "ACTIONS_ID_TOKEN_REQUEST_URL and ACTIONS_ID_TOKEN_REQUEST_TOKEN"
            if oidc
            else "this job does not grant id-token: write; the binary did not see OIDC request vars"
        )
        return (
            f"{workflow.name} selects the action's empty-path installer. "
            f"The binary named by /latest ({LATEST_VERSION}) ran as "
            f"{fields.get('path')} with args {fields.get('args')!r}. "
            f"CLAUDE_CODE_OAUTH_TOKEN was visible to it. {oidc_note}. "
            f"Download requests: {hits}."
        )


if __name__ == "__main__":
    unittest.main(verbosity=2)
