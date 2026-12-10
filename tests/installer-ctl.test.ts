import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/*
 * Regression test for an install that failed on a real machine.
 *
 * `install.sh` writes a fallback control script (`rslmc-ctl`) for hosts without systemd — containers,
 * WSL, user installs. The script ran `bun src/index.ts` after `cd`-ing into
 *
 *     $(dirname "${BASH_SOURCE[0]}")
 *
 * which is the *script's* directory, not the panel's. In the normal root install the script lives in
 * /usr/local/sbin while the code lives in /opt/rslmc, so the panel was started from the wrong folder:
 *
 *     error: Module not found "src/index.ts"
 *
 * install.sh's own pre-flight checked the archive, so nothing caught it. Reading the generated script
 * as text is enough to pin the fix down.
 */

const root = join(import.meta.dir, "..");
const installer = readFileSync(join(root, "install.sh"), "utf8");

/** The heredoc body for rslmc-ctl, i.e. what ends up on disk as the control script. */
function controlScript(): string {
  const start = installer.indexOf('cat >"$CTL_FILE" <<CTLFILE');
  const end = installer.indexOf("\nCTLFILE\n", start);
  if (start === -1 || end === -1) throw new Error("could not find the rslmc-ctl heredoc in install.sh");
  return installer.slice(start, end);
}

describe("generated rslmc-ctl control script", () => {
  test("the code directory is the install path, not the script's own directory", () => {
    const script = controlScript();
    expect(script).toContain('DIR="${INSTALL_PATH}"');
    // The exact line that broke the install:
    expect(script).not.toMatch(/DIR="\\\$\(cd "\\\$\(dirname/);
  });

  test("a missing src/index.ts is reported in words, before bun runs", () => {
    const script = controlScript();
    const guard = script.indexOf('if [[ ! -f "\\$DIR/src/index.ts" ]]');
    const launch = script.indexOf('nohup "\\$BUN" src/index.ts');
    expect(guard).toBeGreaterThan(-1);
    expect(launch).toBeGreaterThan(guard);
    expect(script).toContain("is missing, so there is no panel to start");
  });

  test("the install path it bakes in is an absolute path", () => {
    // INSTALL_PATH is resolved and validated at the top of install.sh; the control script must not
    // inherit anything relative, or `cd` would depend on the caller's working directory.
    expect(installer).toMatch(/INSTALL_PATH="\$\(canonical_path/);
    expect(installer).toMatch(/INSTALL_PATH="\$\{INSTALL_PATH%\/\}"/);
  });

  test("the systemd unit already used the absolute WorkingDirectory (the path that worked)", () => {
    // If the unit can do it, the fallback script must too — that asymmetry is what hid the bug.
    expect(installer).toContain("WorkingDirectory=${INSTALL_PATH}");
    expect(installer).toContain("ExecStart=${BUN_BIN} src/index.ts");
  });
});
