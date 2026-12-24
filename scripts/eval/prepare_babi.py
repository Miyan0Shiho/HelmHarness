"""Prepare paired bAbI QA v1.2 fixtures. No download unless explicitly requested."""
import argparse
from hashlib import sha256
import json
from pathlib import Path
import re
import tarfile
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parents[2] / "output" / "benchmark"
ARCHIVE = ROOT / "babi.tar.gz"
URL = "https://dl.fbaipublicfiles.com/parlai/babi/babi.tar.gz"
# https://github.com/facebookresearch/ParlAI/blob/main/parlai/tasks/babi/build.py
DIGEST = "f7f0bee187efca0d81c3daac1b162cda4eb7f9505dee5ad6846eabbed3dbf92e"


def sample(task, text):
    questions = []
    facts = {}
    for line_no, line in enumerate(text.splitlines(), 1):
        number, rest = line.split(" ", 1)
        if number == "1":
            facts = {}
        if "\t" not in rest:
            facts[int(number)] = rest.strip()
            continue
        question, answer, ids = rest.split("\t")
        support = sorted(map(int, ids.split()))
        if not support or len(set(support)) != len(support) or not set(support) <= facts.keys():
            raise ValueError(f"Invalid support for qa{task} at line {line_no}")
        # Keep the original fact IDs, omit previous QA lines and never include future facts.
        questions.append(dict(task=task, index=len(questions) + 1, line=line_no,
                              question=question.strip(), answer=answer, support=support,
                              facts=list(facts.items())))
    if len(questions) != 1000:
        raise ValueError(f"Unexpected test split size for qa{task}")
    # Use only category and question ordinal. Independent of facts, labels and model outputs.
    return sorted(questions, key=lambda q: sha256(f"HH-babi-v1/{task}/{q['index']}".encode()).digest())[:5]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--download", action="store_true", help="Fetch the public archive if missing")
    args = parser.parse_args()
    ROOT.mkdir(parents=True, exist_ok=True)
    if not ARCHIVE.exists() and args.download:
        with urlopen(URL, timeout=90) as response:
            data = response.read(25_000_000)
        if sha256(data).hexdigest() != DIGEST:
            raise ValueError("Refusing unexpected bAbI download")
        with ARCHIVE.open("xb") as out:
            out.write(data)
    if not ARCHIVE.exists() or sha256(ARCHIVE.read_bytes()).hexdigest() != DIGEST:
        raise ValueError("Missing or invalid babi.tar.gz. Supply the official archive or use --download")
    tasks = {}
    with tarfile.open(ARCHIVE, "r:gz") as archive:
        for member in archive:
            match = re.fullmatch(r"tasks_1-20_v1-2/en/qa([0-9]+)_[a-z0-9-]+_test\.txt", member.name)
            if match and member.isfile():
                task = int(match[1])
                if task in tasks:
                    raise ValueError("Duplicate test file")
                with archive.extractfile(member) as data:
                    tasks[task] = sample(task, data.read().decode("utf8"))
    if set(tasks) != set(range(1, 21)):
        raise ValueError("Incomplete bAbI test archive")
    rows = [tasks[k][i] for i in range(5) for k in range(1, 21)]
    payload = (json.dumps(rows, separators=(",", ":"), ensure_ascii=False) + "\n").encode()
    (ROOT / "babi-v1.json").write_bytes(payload)
    print(f"bAbI 1.2 en/test, {len(rows)} questions, SHA256 {sha256(payload).hexdigest()}")


if __name__ == "__main__":
    main()
