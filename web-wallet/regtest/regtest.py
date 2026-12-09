#!/usr/bin/env python3
"""Regtest kit for the Phoenix Wallet integration tests.

Brings up an isolated Bitcoin-PoCX regtest node plus electrs-btcx on free
ports, in a throwaway data directory, and tears them down again. Standard
library only.

    python regtest.py fetch                  download + verify the pinned binaries
    python regtest.py up [--electrs N] [--peer]
                                             start the stack, print its endpoints
    python regtest.py down                   stop the stack, delete its data
    python regtest.py status                 endpoints of the running stack (JSON)
    python regtest.py mine N                 forge N blocks
    python regtest.py fund ADDRESS AMOUNT    pay ADDRESS from the miner wallet + confirm
    python regtest.py run [--electrs N] [--peer] -- CMD...
                                             up, run CMD with the endpoints in
                                             its environment, down; exits with
                                             CMD's exit code
    python regtest.py rpc-inventory [--write|--check]
                                             RPC methods the app calls (from source);
                                             --write/--check the generated TS list
    python regtest.py rpc-help --check|--update
                                             compare / rewrite the node's `help`
                                             text for every inventoried method

Local binaries can be used instead of the pinned downloads:
    BTCX_BITCOIND=<path to bitcoind>   BTCX_ELECTRS=<path to electrs>

The chain is anchored two weeks in the past (`-mocktime`), so forging never
runs ahead of the wall clock; `-maxtipage` keeps the node out of
initial-block-download state.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import platform
import re
import shutil
import socket
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.error
import urllib.request
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
VERSIONS = json.loads((HERE / "versions.json").read_text(encoding="utf-8"))
CACHE = Path(os.environ.get("BTCX_REGTEST_CACHE", HERE / ".cache"))
RUN = HERE / ".run"
STATE = RUN / "state.json"
HELP_SNAPSHOT = HERE / "rpc-help.snapshot.json"
APP_SRC = HERE.parent / "src" / "app"

MINER_WALLET = "miner"
INITIAL_BLOCKS = 150  # coinbase matures after 100; leaves 500 BTCX spendable
CHAIN_AGE_SECS = 14 * 86400
ELECTRS_REQUIRED_NODE_PORT = 18443
IS_WINDOWS = os.name == "nt"


def log(msg: str) -> None:
    print(f"[regtest] {msg}", file=sys.stderr, flush=True)


def die(msg: str) -> "NoReturn":  # noqa: F821
    log(f"ERROR: {msg}")
    sys.exit(1)


# --------------------------------------------------------------------------
# Binaries
# --------------------------------------------------------------------------


def platform_key() -> str:
    system = {"Windows": "windows", "Linux": "linux"}.get(platform.system())
    machine = {"AMD64": "x86_64", "x86_64": "x86_64"}.get(platform.machine())
    if not system or not machine:
        die(f"unsupported platform {platform.system()}/{platform.machine()}; "
            "set BTCX_BITCOIND and BTCX_ELECTRS to local binaries")
    return f"{system}-{machine}"


def sha256_of(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def fetch_binary(component: str, exe_stem: str) -> Path:
    """Path to the executable, downloading + verifying it when not cached."""
    override = os.environ.get(f"BTCX_{exe_stem.upper()}")
    if override:
        path = Path(override)
        if not path.is_file():
            die(f"BTCX_{exe_stem.upper()} points at a missing file: {path}")
        return path

    spec = VERSIONS[component]
    key = platform_key()
    asset = spec["assets"].get(key)
    if not asset:
        die(f"no pinned {component} asset for {key}")
    exe_name = exe_stem + (".exe" if IS_WINDOWS else "")
    dest = CACHE / component / spec["tag"]
    marker = dest / ".verified"
    if marker.is_file():
        found = sorted(dest.rglob(exe_name))
        if found:
            return found[0]

    dest.mkdir(parents=True, exist_ok=True)
    archive = dest / asset["name"]
    url = f"https://github.com/{spec['repo']}/releases/download/{spec['tag']}/{asset['name']}"
    log(f"downloading {url}")
    request = urllib.request.Request(url, headers={"User-Agent": "regtest-kit"})
    with urllib.request.urlopen(request, timeout=300) as response, archive.open("wb") as out:
        shutil.copyfileobj(response, out)
    actual = sha256_of(archive)
    if actual != asset["sha256"]:
        archive.unlink()
        die(f"checksum mismatch for {asset['name']}: expected {asset['sha256']}, got {actual}")
    if archive.name.endswith(".zip"):
        with zipfile.ZipFile(archive) as zf:
            zf.extractall(dest)
    else:
        with tarfile.open(archive) as tf:
            tf.extractall(dest, filter="data")
    archive.unlink()
    found = sorted(dest.rglob(exe_name))
    if not found:
        die(f"{exe_name} not found in {asset['name']}")
    if not IS_WINDOWS:
        found[0].chmod(0o755)
    marker.write_text(asset["sha256"], encoding="utf-8")
    log(f"{component} {spec['tag']} ready: {found[0]}")
    return found[0]


# --------------------------------------------------------------------------
# RPC helpers
# --------------------------------------------------------------------------


class RpcError(Exception):
    def __init__(self, code: int, message: str):
        super().__init__(f"RPC error {code}: {message}")
        self.code = code
        self.message = message


def rpc_call(state: dict, method: str, params=None, wallet: str | None = None, timeout=120):
    url = state["rpcUrl"] + (f"/wallet/{wallet}" if wallet else "")
    auth = base64.b64encode(f"{state['rpcUser']}:{state['rpcPassword']}".encode()).decode()
    body = json.dumps({"jsonrpc": "1.0", "id": "kit", "method": method, "params": params or []})
    request = urllib.request.Request(
        url, data=body.encode(), headers={"Authorization": f"Basic {auth}", "Content-Type": "application/json"}
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            payload = json.loads(response.read())
    except urllib.error.HTTPError as err:
        payload = json.loads(err.read() or b"{}")
        if not payload.get("error"):
            raise
    if payload.get("error"):
        raise RpcError(payload["error"].get("code", 0), payload["error"].get("message", ""))
    return payload["result"]


def electrum_height(port: int) -> int | None:
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=2) as sock:
            sock.sendall(b'{"jsonrpc":"2.0","id":1,"method":"blockchain.headers.subscribe","params":[]}\n')
            sock.settimeout(5)
            data = b""
            while not data.endswith(b"\n"):
                chunk = sock.recv(65536)
                if not chunk:
                    break
                data += chunk
        return json.loads(data.splitlines()[0])["result"]["height"]
    except (OSError, ValueError, KeyError, IndexError):
        return None


def wait_electrs_synced(state: dict, timeout=90) -> None:
    height = rpc_call(state, "getblockcount")
    deadline = time.time() + timeout
    for port in state["electrumPorts"]:
        while electrum_height(port) != height:
            if time.time() > deadline:
                die(f"electrs on port {port} did not reach height {height} "
                    f"(at {electrum_height(port)}); see {state['runDir']}")
            time.sleep(0.2)


def mine(state: dict, blocks: int) -> None:
    address = state["minerAddress"]
    rpc_call(state, "generatetoaddress", [blocks, address], timeout=300)
    wait_electrs_synced(state)


# --------------------------------------------------------------------------
# Stack lifecycle
# --------------------------------------------------------------------------


def free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def port_is_free(port: int) -> bool:
    with socket.socket() as sock:
        try:
            sock.bind(("127.0.0.1", port))
            return True
        except OSError:
            return False


def spawn(args: list[str], logfile: Path) -> int:
    handle = logfile.open("ab")
    flags = 0
    if IS_WINDOWS:
        flags = subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.CREATE_NO_WINDOW
    proc = subprocess.Popen(
        args, stdout=handle, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
        creationflags=flags, start_new_session=not IS_WINDOWS,
    )
    return proc.pid


def kill(pid: int) -> None:
    try:
        if IS_WINDOWS:
            subprocess.run(["taskkill", "/PID", str(pid), "/F", "/T"],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
        else:
            os.kill(pid, 9)
    except OSError:
        pass


def load_state() -> dict | None:
    if not STATE.is_file():
        return None
    return json.loads(STATE.read_text(encoding="utf-8"))


def require_state() -> dict:
    state = load_state()
    if not state:
        die("no stack is running (run `regtest.py up` first)")
    return state


def up(electrs_count: int, peer: bool = False) -> dict:
    """Start the stack; one retry, on a fresh data directory.

    A brand-new LevelDB directory can lose a race with a virus scanner on
    Windows ("Error opening block database"), which is over a moment later.
    """
    if load_state():
        die("a stack is already running (run `regtest.py down` first)")
    try:
        return _up(electrs_count, peer)
    except SystemExit:
        log("start failed; retrying once on a fresh data directory")
        time.sleep(2)
        return _up(electrs_count, peer)


def _up(electrs_count: int, peer: bool) -> dict:
    bitcoind = fetch_binary("bitcoind", "bitcoind")
    electrs = fetch_binary("electrs", "electrs") if electrs_count else None

    RUN.mkdir(exist_ok=True)
    run_dir = Path(tempfile.mkdtemp(prefix="stack-", dir=RUN))
    datadir = run_dir / "node"
    datadir.mkdir()
    # electrs-btcx v0.11.1-btcx.1 reads blocks over REST from the network's
    # DEFAULT port (regtest: localhost:18443) and ignores --daemon-rpc-addr for
    # that, so the node must sit on 18443 whenever electrs is part of the stack.
    rpc_port = ELECTRS_REQUIRED_NODE_PORT if electrs_count else free_port()
    if electrs_count and not port_is_free(rpc_port):
        die(f"port {rpc_port} is in use (another regtest node?); electrs needs the node there")
    p2p_port = free_port() if peer else None
    state: dict = {
        "runDir": str(run_dir),
        "dataDir": str(datadir),
        "rpcPort": rpc_port,
        "rpcUrl": f"http://127.0.0.1:{rpc_port}",
        "cookieFile": str(datadir / "regtest" / ".cookie"),
        "minerWallet": MINER_WALLET,
        "electrumPorts": [],
        "electrumUrls": [],
        "pids": {},
    }

    state["pids"]["bitcoind"] = spawn(
        [
            str(bitcoind), "-regtest", f"-datadir={datadir}", "-server", "-rest", "-txindex",
            "-fallbackfee=0.0001",
            # Both loopbacks: electrs reaches the node as `localhost`, which
            # Windows resolves to ::1 first — without the IPv6 bind every
            # request pays a ~300 ms fallback to 127.0.0.1.
            "-rpcbind=127.0.0.1", "-rpcbind=::1", "-rpcallowip=127.0.0.1", "-rpcallowip=::1",
            f"-rpcport={rpc_port}", "-printtoconsole=0",
            *([f"-port={p2p_port}", "-bind=127.0.0.1", "-listen=1"] if peer else ["-listen=0"]),
            f"-mocktime={int(time.time()) - CHAIN_AGE_SECS}", "-maxtipage=31536000",
        ],
        run_dir / "bitcoind.out.log",
    )
    STATE.write_text(json.dumps(state, indent=2), encoding="utf-8")

    try:
        cookie = Path(state["cookieFile"])
        deadline = time.time() + 60
        while True:
            if cookie.is_file():
                user, _, password = cookie.read_text(encoding="utf-8").strip().partition(":")
                state["rpcUser"], state["rpcPassword"] = user, password
                try:
                    rpc_call(state, "getblockchaininfo", timeout=5)
                    break
                except (RpcError, OSError):
                    pass
            if time.time() > deadline:
                die(f"bitcoind did not come up; see {run_dir}")
            time.sleep(0.2)

        rpc_call(state, "createwallet", [MINER_WALLET])
        state["minerAddress"] = rpc_call(state, "getnewaddress", [], wallet=MINER_WALLET)
        # One block now so electrs has a tip to index; the bulk of the chain is
        # forged after electrs is up (indexing a long chain from scratch is
        # ~300 ms/block, following along is ~1 ms/block).
        rpc_call(state, "generatetoaddress", [1, state["minerAddress"]])

        for index in range(electrs_count):
            port = free_port()
            db_dir = run_dir / f"electrs-db-{index}"
            state["pids"][f"electrs{index}"] = spawn(
                [
                    str(electrs), "--skip-default-conf-files", "--network", "regtest",
                    "--daemon-dir", str(datadir), "--db-dir", str(db_dir),
                    "--daemon-rpc-addr", f"127.0.0.1:{rpc_port}",
                    "--electrum-rpc-addr", f"127.0.0.1:{port}",
                    "--monitoring-addr", f"127.0.0.1:{free_port()}",
                    "--wait-duration-secs", "1", "--log-filters", "INFO",
                ],
                run_dir / f"electrs{index}.log",
            )
            state["electrumPorts"].append(port)
            state["electrumUrls"].append(f"tcp://127.0.0.1:{port}")
            STATE.write_text(json.dumps(state, indent=2), encoding="utf-8")
        # electrs-btcx panics (`headers_subscribe` unwraps an empty tip) when a
        # client asks for the tip before the first index pass finished, so wait
        # for the indexer's own log line before the first Electrum request.
        deadline = time.time() + 300
        for index in range(electrs_count):
            logfile = run_dir / f"electrs{index}.log"
            while "indexed" not in logfile.read_text(encoding="utf-8", errors="replace"):
                if time.time() > deadline:
                    die(f"electrs did not finish its first index pass; see {logfile}")
                time.sleep(0.25)
        rpc_call(state, "generatetoaddress", [INITIAL_BLOCKS - 1, state["minerAddress"]], timeout=300)
        wait_electrs_synced(state)
        if peer:
            start_peer(state, bitcoind, run_dir, p2p_port)
    except BaseException:
        STATE.write_text(json.dumps(state, indent=2), encoding="utf-8")
        down(keep_logs=True)
        raise

    STATE.write_text(json.dumps(state, indent=2), encoding="utf-8")
    log(f"stack up: node {state['rpcUrl']}, electrum {state['electrumUrls'] or 'none'}, "
        f"height {INITIAL_BLOCKS}")
    return state


def start_peer(state: dict, bitcoind: Path, run_dir: Path, main_p2p_port: int) -> None:
    """A second node that follows the first one, on the REAL clock.

    The chain is two weeks old, so this node stays in initial-block-download
    state for good (default -maxtipage): it is the fixture for everything the
    app does while a node is still syncing, and it gives each node a peer.
    """
    datadir = run_dir / "peer"
    datadir.mkdir()
    rpc_port = free_port()
    state["pids"]["peer"] = spawn(
        [
            str(bitcoind), "-regtest", f"-datadir={datadir}", "-server", "-fallbackfee=0.0001",
            "-rpcbind=127.0.0.1", "-rpcallowip=127.0.0.1", f"-rpcport={rpc_port}",
            "-listen=0", f"-connect=127.0.0.1:{main_p2p_port}", "-printtoconsole=0",
        ],
        run_dir / "peer.out.log",
    )
    peer = {"rpcUrl": f"http://127.0.0.1:{rpc_port}", "rpcPort": rpc_port,
            "cookieFile": str(datadir / "regtest" / ".cookie")}
    state["peer"] = peer
    STATE.write_text(json.dumps(state, indent=2), encoding="utf-8")
    cookie = Path(peer["cookieFile"])
    deadline = time.time() + 90
    while True:
        try:
            user, _, password = cookie.read_text(encoding="utf-8").strip().partition(":")
            peer["rpcUser"], peer["rpcPassword"] = user, password
            if rpc_call(peer, "getblockcount", timeout=5) >= INITIAL_BLOCKS:
                break
        except (RpcError, OSError):
            pass
        if time.time() > deadline:
            die(f"peer node did not sync; see {run_dir}")
        time.sleep(0.25)


def down(keep_logs: bool = False) -> None:
    state = load_state()
    if not state:
        return
    for node in (state.get("peer"), state):
        if node and node.get("rpcUser"):
            try:
                rpc_call(node, "stop", timeout=10)
            except Exception:  # noqa: BLE001 - best effort, the kill below is the guarantee
                pass
    time.sleep(1.5)
    for pid in state.get("pids", {}).values():
        kill(pid)
    STATE.unlink(missing_ok=True)
    run_dir = Path(state["runDir"])
    if keep_logs:
        log(f"logs kept in {run_dir}")
        return
    for _ in range(20):
        shutil.rmtree(run_dir, ignore_errors=True)
        if not run_dir.exists():
            break
        time.sleep(0.25)


def stack_env(state: dict) -> dict:
    env = {
        "BTCX_REGTEST_RPC_URL": state["rpcUrl"],
        "BTCX_REGTEST_RPC_PORT": str(state["rpcPort"]),
        "BTCX_REGTEST_RPC_USER": state["rpcUser"],
        "BTCX_REGTEST_RPC_PASSWORD": state["rpcPassword"],
        "BTCX_REGTEST_COOKIE": state["cookieFile"],
        "BTCX_REGTEST_MINER_WALLET": state["minerWallet"],
        "BTCX_REGTEST_MINER_ADDRESS": state["minerAddress"],
    }
    env["BTCX_REGTEST_DATADIR"] = state["dataDir"]
    if state.get("peer"):
        env["BTCX_REGTEST_PEER_RPC_URL"] = state["peer"]["rpcUrl"]
        env["BTCX_REGTEST_PEER_RPC_USER"] = state["peer"]["rpcUser"]
        env["BTCX_REGTEST_PEER_RPC_PASSWORD"] = state["peer"]["rpcPassword"]
    for index, url in enumerate(state["electrumUrls"]):
        env["BTCX_REGTEST_ELECTRUM_URL" + ("" if index == 0 else f"_{index + 1}")] = url
    return env


# --------------------------------------------------------------------------
# RPC inventory + help snapshot
# --------------------------------------------------------------------------

CALL_RE = re.compile(r"\.call(?:<[^()]*?>)?\(\s*'([a-z_0-9]+)'", re.S)


def rpc_inventory() -> dict[str, list[str]]:
    """Every RPC method literal passed to RpcClientService.call, by source file."""
    methods: dict[str, list[str]] = {}
    for path in sorted(APP_SRC.rglob("*.ts")):
        if path.name.endswith(".spec.ts"):
            continue
        text = path.read_text(encoding="utf-8")
        for match in CALL_RE.finditer(text):
            rel = path.relative_to(APP_SRC).as_posix()
            methods.setdefault(match.group(1), [])
            if rel not in methods[match.group(1)]:
                methods[match.group(1)].append(rel)
    return dict(sorted(methods.items()))


INVENTORY_TS = HERE.parent / "src" / "testing" / "regtest" / "rpc-inventory.generated.ts"


def inventory_ts() -> str:
    lines = [
        "// GENERATED by `python regtest/regtest.py rpc-inventory --write` — do not edit.",
        "// Every RPC method the app sends to the node, extracted from the sources.",
        "// The integration suite fails when one of them was never exercised.",
        "export const RPC_INVENTORY: readonly string[] = [",
    ]
    lines += [f"  '{method}'," for method in rpc_inventory()]
    lines += ["];", ""]
    return "\n".join(lines)


def rpc_help(check: bool) -> int:
    state = require_state()
    version = rpc_call(state, "getnetworkinfo")["subversion"]
    current = {"node": version, "methods": {}}
    for method in rpc_inventory():
        try:
            current["methods"][method] = rpc_call(state, "help", [method])
        except RpcError as err:
            current["methods"][method] = f"<<ERROR {err.code}: {err.message}>>"
    if not check:
        HELP_SNAPSHOT.write_text(json.dumps(current, indent=2) + "\n", encoding="utf-8")
        log(f"wrote {HELP_SNAPSHOT.name} for {version} ({len(current['methods'])} methods)")
        return 0
    if not HELP_SNAPSHOT.is_file():
        die(f"{HELP_SNAPSHOT.name} missing; run `rpc-help --update`")
    saved = json.loads(HELP_SNAPSHOT.read_text(encoding="utf-8"))
    import difflib

    changed = 0
    for method in sorted(set(saved["methods"]) | set(current["methods"])):
        before, after = saved["methods"].get(method), current["methods"].get(method)
        if before == after:
            continue
        changed += 1
        print(f"\n=== RPC `{method}` changed ({saved['node']} -> {version}) ===")
        for line in difflib.unified_diff(
            (before or "<<not in snapshot>>").splitlines(), (after or "<<no longer called>>").splitlines(),
            "snapshot", "node", lineterm="", n=2,
        ):
            print(line)
    if changed:
        print(f"\n{changed} RPC interface(s) differ from the snapshot. Review each diff against the "
              "code that calls it, then run `python regtest.py rpc-help --update`.")
        return 1
    log(f"RPC help matches the snapshot ({len(current['methods'])} methods, {version})")
    return 0


# --------------------------------------------------------------------------
# CLI
# --------------------------------------------------------------------------


def main() -> int:
    parser = argparse.ArgumentParser(description="Phoenix Wallet regtest kit")
    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser("fetch")
    p_up = sub.add_parser("up")
    p_up.add_argument("--electrs", type=int, default=1)
    p_up.add_argument("--peer", action="store_true", help="add a second, still-syncing node")
    sub.add_parser("down").add_argument("--keep-logs", action="store_true")
    sub.add_parser("status")
    sub.add_parser("mine").add_argument("blocks", type=int)
    p_fund = sub.add_parser("fund")
    p_fund.add_argument("address")
    p_fund.add_argument("amount", type=float)
    p_run = sub.add_parser("run")
    p_run.add_argument("--electrs", type=int, default=1)
    p_run.add_argument("--peer", action="store_true", help="add a second, still-syncing node")
    p_run.add_argument("command", nargs=argparse.REMAINDER)
    p_inv = sub.add_parser("rpc-inventory")
    p_inv.add_argument("--write", action="store_true", help="rewrite the generated TS inventory")
    p_inv.add_argument("--check", action="store_true", help="fail if the generated TS inventory is stale")
    p_help = sub.add_parser("rpc-help")
    group = p_help.add_mutually_exclusive_group(required=True)
    group.add_argument("--check", action="store_true")
    group.add_argument("--update", action="store_true")
    args = parser.parse_args()

    if args.cmd == "fetch":
        print(fetch_binary("bitcoind", "bitcoind"))
        print(fetch_binary("electrs", "electrs"))
    elif args.cmd == "up":
        print(json.dumps(up(args.electrs, args.peer), indent=2))
    elif args.cmd == "down":
        down(args.keep_logs)
    elif args.cmd == "status":
        print(json.dumps(require_state(), indent=2))
    elif args.cmd == "mine":
        mine(require_state(), args.blocks)
    elif args.cmd == "fund":
        state = require_state()
        txid = rpc_call(state, "sendtoaddress", [args.address, args.amount], wallet=MINER_WALLET)
        mine(state, 1)
        print(txid)
    elif args.cmd == "run":
        command = args.command[1:] if args.command[:1] == ["--"] else args.command
        if not command:
            die("run: no command given")
        state = up(args.electrs, args.peer)
        code = 1
        try:
            # shell=True on Windows so .cmd shims (npm, npx) resolve.
            code = subprocess.run(subprocess.list2cmdline(command) if IS_WINDOWS else command,
                                  env={**os.environ, **stack_env(state)}, shell=IS_WINDOWS).returncode
        finally:
            down(keep_logs=code != 0)
        return code
    elif args.cmd == "rpc-inventory":
        if args.write:
            INVENTORY_TS.write_text(inventory_ts(), encoding="utf-8", newline="\n")
            log(f"wrote {INVENTORY_TS.name} ({len(rpc_inventory())} methods)")
        elif args.check:
            current = INVENTORY_TS.read_text(encoding="utf-8") if INVENTORY_TS.is_file() else ""
            if current != inventory_ts():
                die(f"{INVENTORY_TS.name} is stale: an RPC call was added or removed. "
                    "Run `python regtest/regtest.py rpc-inventory --write` and cover the new call.")
            log(f"{INVENTORY_TS.name} is up to date ({len(rpc_inventory())} methods)")
        else:
            print(json.dumps(rpc_inventory(), indent=2))
    elif args.cmd == "rpc-help":
        return rpc_help(check=args.check)
    return 0


if __name__ == "__main__":
    sys.exit(main())
