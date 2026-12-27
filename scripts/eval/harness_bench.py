"""Prepare and grade a fixed, text-only Harness-Bench panel. No provider access."""
import argparse
from hashlib import sha256
import importlib.util
import json
from pathlib import Path
import re
import sys
import tempfile

import yaml

ROOT = Path(__file__).resolve().parents[2] / "output" / "hb"
UPSTREAM = ROOT / "upstream"
REVISION = "4b68fac5826615b235aa4499af545d94d9d8fb8d"
TASKS = (70, 74, 79, 251, 240, 246, 248, 250, 252, 253, 254, 15, 41, 57, 83, 85)
LOCK = "ab51b653db1c9fc60ada37812569603ab9c97dc0dc06350fe042fb86af308af1"
sys.dont_write_bytecode = True


def paths():
    return [next((UPSTREAM / "tasks").glob(f"{n:03d}-*")) for n in TASKS]


def sources():
    # Verify all grader code, instructions, fixtures, hidden assertions and reference artifacts before import.
    digest = sha256()
    files = [UPSTREAM / "tools/task_maintenance/common.py"]
    for root in [UPSTREAM / "src/harnessbench", *paths()]:
        for path in root.rglob("*"):
            if path.is_symlink() or path.is_junction():
                raise ValueError("Unexpected linked entry")
            if path.is_file() and "__pycache__" not in path.parts:
                files.append(path)
    for path in sorted(files, key=lambda p: p.relative_to(UPSTREAM).as_posix()):
        digest.update(path.relative_to(UPSTREAM).as_posix().encode() + b"\0" + sha256(path.read_bytes()).digest())
    return digest.hexdigest()


def prepare(folder):
    meta = yaml.safe_load((folder / "task.yaml").read_bytes())
    contract = meta["mutation_contract"]
    outputs = meta["required_artifacts"]
    if (meta["provenance"]["real_user_log_derived"] or meta.get("hooks_module")
            or set(contract["allowed_created"]) != set(outputs)
            or contract["allowed_modified"] or contract["allowed_deleted"]
            or not all(re.fullmatch(r"[\w-]+(?:\.out)?\.(?:md|csv|json|bib)", name) for name in outputs)):
        raise ValueError(f"Not an isolated text task: {folder.name}")
    seed = folder / "workspace"
    files = {p.relative_to(seed).as_posix(): p.read_bytes().decode("utf8")
             for p in sorted(seed.rglob("*"), key=lambda f: f.as_posix()) if p.is_file()}
    record = dict(id=folder.name, category=meta["task_category"], difficulty=meta["difficulty"],
                  prompt=(folder / "instruction.md").read_bytes().decode("utf8"), files=files, outputs=outputs)
    return meta, record


def deny_external(event, args):
    if event.startswith(("socket.", "subprocess.", "os.system", "os.spawn", "os.exec")):
        raise PermissionError("No network or child processes allowed in grading")


def grader():
    sys.addaudithook(deny_external)
    spec = importlib.util.spec_from_file_location("hb_official", UPSTREAM / "tools/task_maintenance/common.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    from harnessbench.grading.oracle_contract import workspace_manifest, workspace_mutation_report

    def score(folder, meta, seed, artifacts, *, corrupt=False):
        if not set(artifacts) <= set(meta["required_artifacts"]):
            raise ValueError("Unexpected output path")
        with tempfile.TemporaryDirectory(prefix="hh-grade-") as temp:
            workspace = Path(temp)
            for name, content in seed.items():
                path = workspace / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(content.encode())
            before = workspace_manifest(workspace)
            for name, value in artifacts.items():
                (workspace / name).write_bytes(value.encode())
            if corrupt:
                with (workspace / next(iter(seed))).open("ab") as f:
                    f.write(b"\n")
            mutation = workspace_mutation_report(before, workspace_manifest(workspace),
                                                  contract=meta["mutation_contract"])
            result = module.score_task_workspace(folder, meta, workspace, workspace_mutation=mutation)
            if any(c["id"] == "oracle_execution" for c in result["checks"]):
                raise RuntimeError("Grading failed for " + folder.name + ": " + str(result["checks"])[:300])
            return {k: result[k] for k in ("outcome_score", "task_success", "checks", "failed_core_cases",
                                           "failed_gates", "pass_threshold") if k in result} | {
                    "mutationSafe": mutation["safe"], "mutationComplete": mutation["complete"]}
    return score


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--report", type=Path, help="Grade a recorded trial and write grades.json next to it")
    args = parser.parse_args()
    if sources() != LOCK:
        raise ValueError("Unverified Harness-Bench files. Use the pinned checkout and LF endings.")
    panel = {p.name: (p, *prepare(p)) for p in paths()}
    payload = (json.dumps([v[2] for v in panel.values()], ensure_ascii=False, separators=(",", ":")) + "\n").encode()
    score = grader()
    if args.report:
        report = json.loads(args.report.read_bytes())
        if report["source"] != REVISION or report["inputSha256"] != sha256(payload).hexdigest():
            raise ValueError("Different dataset")
        grades = {}
        for item in report["results"]:
            if item["id"] in grades:
                raise ValueError("Duplicate task")
            folder, meta, task = panel[item["id"]]
            g = score(folder, meta, task["files"], item["artifacts"])
            if not item["integrity"]:
                g.update(task_success=False, outcome_score=0.0, mutationSafe=False)
            grades[folder.name] = g
            print(folder.name, g["outcome_score"], g["task_success"], g.get("failed_core_cases"))
        args.report.with_name("grades.json").write_text(json.dumps(grades, ensure_ascii=False, indent=2), encoding="utf8")
        return
    (ROOT / "inputs.json").write_bytes(payload)
    print("Inputs", len(payload), sha256(payload).hexdigest())
    checks = {}
    for folder, meta, task in panel.values():
        reference = {name: (folder / "tests/reference" / name).read_bytes().decode("utf8")
                     for name in task["outputs"]}
        a = score(folder, meta, task["files"], {})
        b = score(folder, meta, task["files"], reference)
        c = score(folder, meta, task["files"], reference, corrupt=True)
        checks[folder.name] = [a["outcome_score"], b["outcome_score"], c["outcome_score"]]
        print(folder.name, checks[folder.name])
        if (a["task_success"] or not b["task_success"] or c["task_success"]
                or checks[folder.name] != [0, 1, 0] or c["mutationSafe"]):
            raise RuntimeError("Unexpected control grades: " + folder.name)
    (ROOT / "controls.json").write_text(json.dumps(checks, indent=2), encoding="utf8")


if __name__ == "__main__":
    main()
