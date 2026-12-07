#!/usr/bin/env python3
"""Invoke the installed read-only asset-flow live check."""

import hashlib
import json
from pathlib import Path
import runpy
import sys

from asset_gate import load_gate
from asset_flow_kit import TENDERLY_MAINNET, kit_dir


if __name__ == "__main__":
    options = iter(sys.argv[1:])
    url = next(options, None) if "--rpc-url" in options else None
    if url is None:
        raise SystemExit(f"usage: asset_live.py <repo-root> --rpc-url {TENDERLY_MAINNET}")
    if url != TENDERLY_MAINNET:
        raise SystemExit(f"use the PERMANENT COLLECTION mainnet RPC {TENDERLY_MAINNET}")
    root = Path(sys.argv[1])
    config_name = sys.argv[sys.argv.index("--config") + 1] if "--config" in sys.argv else "asset-flow.json"
    live_name = sys.argv[sys.argv.index("--live-config") + 1] if "--live-config" in sys.argv else "asset-flow-live.json"
    config = json.loads((root / config_name).read_text())
    live_path = root / live_name
    live = json.loads(live_path.read_text())
    for key, file in (("live_config_sha256", live_path), ("addresses_sha256", root / live["addresses_file"])):
        if hashlib.sha256(file.read_bytes()).hexdigest() != config.get(key):
            print(f"LIVE ASSET FLOW: INCOMPLETE ({key} differs from the gate configuration)")
            raise SystemExit(2)
    sys.modules["asset_gate"] = load_gate()
    path = kit_dir()
    sys.path.insert(0, str(path))
    runpy.run_path(str(path / "asset_live.py"), run_name="__main__")
