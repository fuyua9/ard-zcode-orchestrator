#!/usr/bin/env python3
"""Zero-leak pre-push sanitization gate for ard-zcode-orchestrator (no personal literals embedded)."""
import os, re, sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FORBIDDEN = {
    "macos_or_linux_abs_user_path": re.compile(r"/Users/[a-zA-Z0-9._-]+/|/home/[a-zA-Z0-9._-]+/"),
    "ssh_or_private_key": re.compile(r"BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY|ssh-(?:rsa|ed25519) AAAA|IdentityFile\s+~?/"),
    "real_secret_or_jwt": re.compile(r"sk-(?!example-redacted)[a-zA-Z0-9_-]{16,}|gh[opsu]_(?!example-redacted)[a-zA-Z0-9]{20,}|AIza[0-9A-Za-z_-]{35}|eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}|Bearer\s+[A-Za-z0-9._-]{24,}"),
    "personal_email": re.compile(r"[a-zA-Z0-9._%+-]+@(?!example\.com|example\.test|users\.noreply\.github\.com|zcode\.|deveco\.|tencent-ai)[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}"),
    "non_doc_ipv4": re.compile(r"(?<![.\d])(?!127\.0\.0\.1\b|0\.0\.0\.0\b|192\.0\.2\.|198\.51\.100\.|203\.0\.113\.)(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?![.\d])"),
    "real_session_id_in_docs": re.compile(r"\bses_(?!example)[a-zA-Z0-9]{16,}\b"),
}

hits = []
file_count = 0
for dp, dns, fns in os.walk(ROOT):
    dns[:] = [d for d in dns if d not in {".git", "node_modules", "__pycache__"}]
    for fn in fns:
        p = os.path.join(dp, fn)
        rel = os.path.relpath(p, ROOT)
        if rel == "scripts/sanitize_check.py":
            continue
        file_count += 1
        try:
            txt = open(p, "r", encoding="utf-8", errors="ignore").read()
        except Exception:
            continue
        for name, rx in FORBIDDEN.items():
            for m in rx.finditer(txt):
                line = txt.count("\n", 0, m.start()) + 1
                hits.append(f"{rel}:{line} [{name}] -> {m.group(0)[:50]}")

if hits:
    print(f"FAIL: {len(hits)} leak(s) found across {file_count} files:")
    for h in hits[:40]:
        print("  ", h)
    sys.exit(1)
print(f"PASS: 0 leaks across {file_count} files.")
