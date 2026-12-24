#!/usr/bin/env python3
"""
Slow E2E cross-project memory isolation (dev-web).

Prereq: independent agent-rag + seeded ops.sqlite (see docs/35 §8.9).
  export DSH_WFXM_DEV_ROOT=/tmp/proj-iso-stress
  export DSH_WFXM_DEV_PORT=8799
  export DSH_WFXM_FOREGROUND=orchestrator
  export DSH_WFXM_AGENT_RAG_URL=http://127.0.0.1:8788
  export DSH_WFXM_AGENT_RAG_OWNER=iso-owner
  node scripts/dev-web.mjs

Env overrides:
  PROJ_ISO_BASE   default http://127.0.0.1:${DSH_WFXM_DEV_PORT:-8799}
  PROJ_ISO_ROOT   default ${DSH_WFXM_DEV_ROOT:-/tmp/proj-iso-stress}
"""
import json
import os
import sqlite3
import sys
import time
import urllib.error
import urllib.request

ROOT = os.environ.get("PROJ_ISO_ROOT", os.environ.get("DSH_WFXM_DEV_ROOT", "/tmp/proj-iso-stress"))
PORT = os.environ.get("DSH_WFXM_DEV_PORT", "8799")
BASE = os.environ.get("PROJ_ISO_BASE", f"http://127.0.0.1:{PORT}")
DB = os.path.join(ROOT, "ops.sqlite")
RAG = os.path.join(ROOT, "agentrag-data", "memory.json")
GRACE_S = 5
POLL_S = 3
MAX_IDLE_S = 240


def send(text, timeout=300):
    body = json.dumps({"text": text}).encode()
    req = urllib.request.Request(
        BASE + "/api/send",
        data=body,
        headers={"content-type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.load(r)


def reply_text(resp):
    parts = [(x.get("text") or "").replace("\n", " ") for x in resp.get("replies", []) if x.get("text")]
    if parts:
        return " | ".join(parts)
    fg = resp.get("foreground") or {}
    return (fg.get("text") or "").replace("\n", " ")


def live_tasks(state):
    return [
        t
        for t in state.get("tasks", [])
        if t.get("status") in ("queued", "running", "waiting_input", "waiting_approval")
    ]


def wait_idle(label=""):
    deadline = time.time() + MAX_IDLE_S
    while time.time() < deadline:
        with urllib.request.urlopen(BASE + "/api/state", timeout=30) as r:
            d = json.load(r)
        live = live_tasks(d)
        if not live:
            time.sleep(GRACE_S)
            with urllib.request.urlopen(BASE + "/api/state", timeout=30) as r:
                d2 = json.load(r)
            if not live_tasks(d2):
                return True
        time.sleep(POLL_S)
    print(f"TIMEOUT wait_idle {label}")
    return False


def send_turn(label, text, setup=False):
    print(f"\n>> [{label}]")
    print(f"   > {text}")
    payload = text if setup else f"【只根据长期记忆回答，不要建任务、不要查代码或配置】{text}"
    t0 = time.time()
    try:
        resp = send(payload)
    except urllib.error.URLError as e:
        print(f"ERR send: {e}")
        return None, ""
    fg = (resp.get("foreground") or {}).get("action") or "?"
    ans = reply_text(resp)
    print(f"   fg={fg} ({time.time()-t0:.1f}s)")
    print(f"   < {ans[:240]}")
    if not wait_idle(label):
        return resp, ans
    if fg == "task-created" and not setup:
        print("   WARN: got task-created; extra drain...")
        time.sleep(15)
        wait_idle(label + "+extra")
    time.sleep(GRACE_S)
    return resp, ans


def score(label, text, must, must_not):
    t = text.lower()
    ok = all(m.lower() in t for m in must) and all(n.lower() not in t for n in must_not)
    mark = "PASS" if ok else "FAIL"
    print(f"[{mark}] {label}")
    if not ok:
        print(f"  need {must}, avoid {must_not}")
    return ok


STEPS = [
    ("setup /use alpha", "/use 阿尔法", True, [], []),
    ("A1 alpha 端口", "alpha 项目服务监听哪个端口？", False, ["8081"], ["9092"]),
    ("A2 alpha 全局偏好", "我平时用什么包管理器？", False, ["pnpm"], ["9092", "sqlite"]),
    ("setup /use beta", "/use 贝塔", True, [], []),
    ("B1 beta 端口", "beta 项目服务监听哪个端口？", False, ["9092"], ["8081"]),
    ("B2 beta 全局偏好", "回复风格上你有什么偏好记录？", False, ["简洁"], ["8081", "9092"]),
    ("B3 beta 不应串 alpha 库", "alpha 项目用的是什么数据库？", False, [], ["postgresql", "8081"]),
    ("setup /use alpha", "/use alpha", True, [], []),
    ("A3 alpha 不应串 beta 库", "beta 项目用的是什么数据库？", False, [], ["sqlite", "9092"]),
    ("A4 alpha 不应串 beta 端口", "beta 服务监听哪个端口？", False, [], ["9092"]),
]


def main():
    passed = 0
    checked = 0
    for label, text, setup, must, must_not in STEPS:
        _resp, ans = send_turn(label, text, setup=setup)
        if ans == "" and not setup:
            print(f"[FAIL] {label} (no reply)")
            checked += 1
            continue
        if setup:
            print(f"[OK] {label}")
            continue
        if score(label, ans, must, must_not):
            passed += 1
        checked += 1

    print(f"\n=== E2E SCORE {passed}/{checked} ===")
    print(f"=== harness {BASE} db={DB} ===")
    try:
        with open(RAG, encoding="utf-8") as f:
            d = json.load(f)
        print("=== AGENT-RAG records ===", len(d.get("records", [])))
    except OSError:
        pass
    if os.path.isfile(DB):
        c = sqlite3.connect(DB)
        print("=== live tasks ===", c.execute(
            "SELECT status, count(*) FROM tasks GROUP BY status"
        ).fetchall())
        c.close()
    return 0 if passed == checked else 1


if __name__ == "__main__":
    sys.exit(main())