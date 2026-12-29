#!/usr/bin/env python3
"""Check repository navigation without dependencies outside this repository."""

import re
import sys
from pathlib import Path
from urllib.parse import unquote, urlsplit


REQUIRED = (
    "README.md", "AGENTS.md", "ARCHITECTURE.md", "docs/README.md",
    "docs/product.md", "docs/development.md", "docs/decisions.md",
    "docs/work/current.md",
)
INLINE = re.compile(r"!?\[[^\]\n]*\]\(\s*(<[^>\n]+>|[^\s)]+)(?:\s+[^)]*)?\)")
REFERENCE = re.compile(r"^\s{0,3}\[[^\]\n]+\]:\s*(<[^>\n]+>|\S+)")


def visible_lines(content):
    fence = None
    for number, line in enumerate(content.splitlines(), 1):
        marker = re.match(r"^\s{0,3}(`{3,}|~{3,})", line)
        if marker:
            token = marker.group(1)
            if fence is None:
                fence = token
            elif token[0] == fence[0] and len(token) >= len(fence):
                fence = None
            continue
        if fence is None:
            yield number, re.sub(r"`[^`\n]*`", "", line)


def within(root, target):
    # The system CPython fallback on Windows may predate Path.is_relative_to.
    try:
        target.relative_to(root)
    except ValueError:
        return False
    return True


def check(root):
    errors = []
    for relative in REQUIRED:
        file = root / relative
        if not file.is_file() or not file.read_text(encoding="utf-8").strip():
            errors.append(f"缺少或为空：{relative}；恢复该文档或同步修改本仓库的检查规则。")
    entry = root / "AGENTS.md"
    if entry.is_file() and len(entry.read_text(encoding="utf-8").splitlines()) > 120:
        errors.append("AGENTS.md 超过 120 行；将专题正文移至文档并保留导航。")
    files = {root / name for name in REQUIRED}
    files.update((root / "docs").rglob("*.md"))
    for file in sorted(files):
        if not file.is_file():
            continue
        if not within(root, file.resolve()):
            errors.append(f"文档链接到仓库外：{file.relative_to(root)}")
            continue
        content = file.read_text(encoding="utf-8")
        if re.search(r"@@[A-Z_]+@@", content):
            errors.append(f"未填充的模板变量：{file.relative_to(root)}")
        for number, line in visible_lines(content):
            destinations = [m.group(1) for m in INLINE.finditer(line)]
            reference = REFERENCE.match(line)
            if reference:
                destinations.append(reference.group(1))
            for raw in destinations:
                destination = raw.strip("<>")
                parsed = urlsplit(destination)
                if parsed.scheme or parsed.netloc or not parsed.path:
                    continue
                target = (file.parent / unquote(parsed.path)).resolve()
                if not within(root, target) or not target.exists():
                    errors.append(
                        f"{file.relative_to(root)}:{number} 链接无有效仓库内目标：{destination}"
                    )
    return errors


def main():
    root = Path(__file__).resolve().parents[1]
    try:
        errors = check(root)
    except (OSError, UnicodeError, ValueError) as exc:
        print(f"仓库检查无法完成：{exc}", file=sys.stderr)
        return 1
    if errors:
        print("\n".join(errors), file=sys.stderr)
        return 1
    print("仓库基础检查通过：文档结构、入口长度与普通相对链接目标。")
    print("范围不含应用行为、外部网址、标题锚点或文档语义新旧。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
