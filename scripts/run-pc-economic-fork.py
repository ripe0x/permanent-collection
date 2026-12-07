#!/usr/bin/env python3
"""Run the focused economic tests against a local fork of Ethereum mainnet."""

import argparse
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile

from asset_flow_kit import TENDERLY_MAINNET, gitlinks


RECEIPTS = "asset-flow-receipts"
FORGE_STD = "contracts/lib/forge-std"
ROOT = Path(__file__).resolve().parents[1]


def export_forge_std(target, revision):
    checkout = ROOT / FORGE_STD
    if not (checkout / ".git").exists():
        # A linked worktree can reuse the pinned objects in the primary checkout.
        worktrees = subprocess.check_output(
            ["git", "-C", str(ROOT), "worktree", "list", "--porcelain", "-z"], text=True
        ).split("\0")
        primary = Path(worktrees[0].removeprefix("worktree "))
        checkout = primary / FORGE_STD
    if not (checkout / ".git").exists():
        raise SystemExit(f"initialize the pinned dependency with git submodule update --init -- {FORGE_STD}")
    archive = subprocess.run(
        ["git", "-C", str(checkout), "archive", revision, "src"], capture_output=True, check=True
    )
    with tarfile.open(fileobj=io.BytesIO(archive.stdout)) as contents:
        contents.extractall(target, filter="data")


def prepare(project, contracts):
    shutil.copytree(contracts / "test/economic", project / "test/economic")
    helper_dir = project / "test/utils"
    helper_dir.mkdir()
    shutil.copy2(contracts / "test/utils/FlowBreakdown.sol", helper_dir)
    interfaces = project / "src/interfaces"
    interfaces.mkdir(parents=True)
    # This suite calls deployed runtimes. Its Solidity dependencies are standalone interfaces.
    for source in (contracts / "src/interfaces").glob("*.sol"):
        if not any(line.lstrip().startswith("import ") for line in source.read_text().splitlines()):
            shutil.copy2(source, interfaces)
    export_forge_std(project / "lib/forge-std", gitlinks(ROOT)[FORGE_STD])
    shutil.copy2(contracts / "foundry.toml", project)
    (project / "remappings.txt").write_text("forge-std/=lib/forge-std/src/\n")
    shutil.copy2(contracts / "deployments.mainnet.json", project)


def publish_receipts(project, contracts):
    output = contracts / RECEIPTS
    output.mkdir(exist_ok=True)
    for source in (project / RECEIPTS).glob("*.json"):
        data = json.loads(source.read_text())
        for bucket in data["buckets"]:
            if bucket["need"] is None:
                bucket["above_need"] = bucket["bps"] = None
        if int(data["inflow_base"]) == 0:
            for family in ("destinations", "buckets", "flows"):
                for row in data[family]:
                    row["bps"] = None
        (output / source.name).write_text(json.dumps(data, indent=2) + "\n")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--match-test", help="rerun a specific failing test")
    args = parser.parse_args()
    command = ["forge", "test", "--match-path", "test/economic/PCEconomicGate*.t.sol", "-j", "4", "-vv"]
    if args.match_test:
        command += ["--match-test", args.match_test]
    contracts = ROOT / "contracts"
    with tempfile.TemporaryDirectory(prefix="pc-economic-fork-") as stage:
        project = Path(stage)
        prepare(project, contracts)
        env = {**os.environ, "MAINNET_RPC_URL": TENDERLY_MAINNET, "FOUNDRY_PROFILE": "default"}
        result = subprocess.run(command, cwd=project, env=env)
        publish_receipts(project, contracts)
    return result.returncode


if __name__ == "__main__":
    raise SystemExit(main())
