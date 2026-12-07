"""Locate the installed asset-flow kit and identify the repository gitlinks."""

import os
from pathlib import Path
import subprocess


GITLINKS = ("contracts/lib/artcoins", "contracts/lib/forge-std")
TENDERLY_MAINNET = "https://mainnet.gateway.tenderly.co"


def kit_dir():
    default = Path.home() / ".agents/guidance/asset-flow-kit"
    path = Path(os.environ.get("PC_ASSET_FLOW_KIT_DIR", default)).expanduser().resolve()
    for name in ("FlowBreakdown.sol", "asset_gate.py", "asset_live.py"):
        if not (path / name).is_file():
            raise SystemExit(f"asset-flow kit missing {name} in {path}; set PC_ASSET_FLOW_KIT_DIR")
    return path


def gitlinks(root):
    lines = subprocess.check_output(
        ["git", "-C", str(root), "ls-files", "-s", "-z", "--", *GITLINKS], text=True
    )
    result = {}
    for line in lines.split("\0"):
        if line:
            entry, path = line.split("\t", 1)
            mode, revision, stage = entry.split()
            if mode == "160000" and stage == "0":
                result[path] = revision
    if set(result) != set(GITLINKS):
        raise SystemExit("expected staged artcoins and forge-std gitlinks")
    return result
