"""Run the pinned upstream validator and verify the local role definitions."""
import hashlib
import json
import sys
import tempfile
import tomllib
from pathlib import Path

from click.testing import CliRunner
from skills_ref.cli import main

ROOT = Path(__file__).resolve().parents[1]
CLOUDFLARE_SOURCE = "60147cbb773649eadca89cee92b4e0caf02234b4"
CLOUDFLARE_HASH = "99be50a67ea1dbae086af3f2bac668c38dd57f71b25ed11f754827a7f206a89d"
EXPECTED = ("Unexpected fields in frontmatter: references. Only "
            "['allowed-tools', 'compatibility', 'description', 'license', 'metadata', 'name'] are allowed.")


def pinned_origin(manifest):
    origin = manifest["origins"]["cloudflare"]
    entries = [a for a in manifest["artifacts"] if a["kind"] == "skill" and a["id"] == "cloudflare"]
    return (len(entries) == 1 and entries[0]["origin"] == "cloudflare"
            and entries[0]["sourceRoot"] == "skills/cloudflare" and "SKILL.md" in entries[0]["files"]
            and origin["repository"] == "https://github.com/cloudflare/skills"
            and origin["revision"] == CLOUDFLARE_SOURCE and origin["license"] == "Apache-2.0"
            and origin["notice"] == "licenses/cloudflare-skills.txt")


def validate():
    runner = CliRunner()
    skills = sorted((ROOT / "skills").glob("*/SKILL.md"))
    if len(skills) != 29:
        raise ValueError("29 managed Skills expected")
    normal, exceptions = 0, 0
    for file in skills:
        result = runner.invoke(main, ["validate", str(file.parent)])
        if result.exit_code == 0:
            normal += 1
            continue
        diagnostics = [line.strip()[2:] for line in result.output.splitlines() if line.strip().startswith("- ")]
        normalized = file.read_bytes().replace(b"\r\n", b"\n")
        if (file.parent.name == "cloudflare" and result.exit_code == 1 and diagnostics == [EXPECTED]
                and hashlib.sha256(normalized).hexdigest() == CLOUDFLARE_HASH
                and pinned_origin(json.loads((ROOT / "distribution/manifest.json").read_text(encoding="utf-8-sig")))
                and (ROOT / "licenses/cloudflare-skills.txt").is_file()):
            exceptions += 1
        else:
            raise ValueError(f"{file.parent.name} failed: {result.output}")
    with tempfile.TemporaryDirectory() as tmp:
        bad = Path(tmp, "fixture-name")
        bad.mkdir()
        (bad / "SKILL.md").write_text("---\nname: another-name\ndescription: Fixture\n---\n", encoding="utf-8")
        result = runner.invoke(main, ["validate", str(bad)])
        if result.exit_code != 1 or "match" not in result.output.lower():
            raise ValueError("negative control did not fail as expected")
    roles = ("harness-qa", "harness-reviewer", "harness-worker", "harness-investigator", "harness-design-advisor")
    for role in roles:
        data = tomllib.loads((ROOT / f"agents/{role}.toml").read_text(encoding="utf-8"))
        if (set(data) != {"name", "description", "developer_instructions"} or data["name"] != role
                or not all(isinstance(v, str) and v.strip() for v in data.values())):
            raise ValueError(f"invalid role {role}")
    print(f"Skills {normal} passed, {exceptions} pinned upstream exception; negative control detected; {len(roles)} roles validated")


if __name__ == "__main__":
    if not sys.flags.utf8_mode:
        raise SystemExit("Python -X utf8 is required for Windows and Linux")
    validate()
