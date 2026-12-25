#!/usr/bin/env python3
"""Build docs/diagrams/topology.html from its source.

Usage, from the repository's root:

  python3 docs/diagrams/build.py

It reads topology.src.html, replaces each %%ICON_<name>%% with the file
icons/<name>.svg as a data URI, and writes topology.html, which then needs
nothing else to open. It fails when a token has no icon. The PNGs are
screenshots of the `.canvas` element of topology.html at twice its size, in
headless Chromium, once as written and once with data-theme="dark" on <html>.
"""
import base64
import pathlib
import re
import sys

HERE = pathlib.Path(__file__).resolve().parent
SOURCE = HERE / "topology.src.html"
ICONS = HERE / "icons"
OUT = HERE / "topology.html"


def data_uri(path: pathlib.Path) -> str:
    return "data:image/svg+xml;base64," + base64.b64encode(path.read_bytes()).decode()


def main() -> None:
    html = SOURCE.read_text(encoding="utf-8")
    for name in sorted(set(re.findall(r"%%ICON_([A-Za-z0-9_-]+)%%", html))):
        icon = ICONS / f"{name}.svg"
        if not icon.is_file():
            sys.exit(f"no icon for %%ICON_{name}%%: {icon} is missing")
        html = html.replace(f"%%ICON_{name}%%", data_uri(icon))
    left = sorted(set(re.findall(r"%%[A-Za-z0-9_-]+%%", html)))
    if left:
        sys.exit(f"tokens left: {', '.join(left)}")
    OUT.write_text(html, encoding="utf-8")
    print(f"wrote {OUT.relative_to(HERE.parent.parent)} ({len(html) // 1024} KiB)")


if __name__ == "__main__":
    main()
