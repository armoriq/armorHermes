import re
from pathlib import Path

PLUGIN = Path(__file__).resolve().parent.parent / "armorhermes"
DOWNLOAD_TO_SHELL = re.compile(r"\b(?:curl|wget)\s[^\n|]*\|\s*(?:sudo\s+)?(?:ba|z|da|k)?sh\b|\b(?:curl|wget)\s[^\n|]*\|\s*python")


def test_plugin_folder_has_no_download_piped_to_a_shell():
    # Hermes' install scan scores this as high in a community plugin, and a high finding blocks the install.
    hits = [
        f"{path.relative_to(PLUGIN)}:{number}"
        for path in PLUGIN.rglob("*")
        if path.is_file() and path.suffix in {".md", ".py", ".js", ".yaml", ".sh", ".json", ".txt"}
        for number, line in enumerate(path.read_text(errors="ignore").splitlines(), start=1)
        if DOWNLOAD_TO_SHELL.search(line)
    ]
    assert hits == []
