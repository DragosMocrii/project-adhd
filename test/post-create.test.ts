import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, copyFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type CommandResult,
  makeHome,
  postCreatePath,
  repoRoot,
  run,
  withTemporaryParent,
  writeStubs,
} from "./helpers";

async function holdLock(lockFile: string, seconds: number): Promise<ReturnType<typeof Bun.spawn>> {
  const holder = Bun.spawn(["flock", lockFile, "sleep", String(seconds)]);
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const probe = Bun.spawn(["flock", "-n", lockFile, "true"]);
    if ((await probe.exited) !== 0) return holder;
    await Bun.sleep(40);
  }
  holder.kill();
  throw new Error("lock holder never acquired the lock");
}

async function parseCodexMarketplace(document: unknown): Promise<CommandResult> {
  return run(
    [
      "bash",
      "-c",
      'source "$1"; parse_codex_marketplace_name "$2"',
      "scaffold-parser",
      postCreatePath,
      JSON.stringify(document),
    ],
    repoRoot,
  );
}

test("selects Codex default and API-key catalogs, preferring active/default, and rejects absence", async () => {
  const defaultCatalog = await parseCodexMarketplace({
    marketplaces: [{ name: "openai-curated", root: "/home/vscode/.codex/.tmp/plugins" }],
  });
  expect(defaultCatalog.stdout.trim()).toBe("openai-curated");

  const apiCatalog = await parseCodexMarketplace({
    marketplaces: [{ name: "openai-api-curated", root: "/home/vscode/.codex/.tmp/plugins" }],
  });
  expect(apiCatalog.exitCode).toBe(0);
  expect(apiCatalog.stdout.trim()).toBe("openai-api-curated");

  const bothCatalogs = await parseCodexMarketplace({
    marketplaces: [
      { name: "openai-api-curated", default: false, active: false },
      { name: "openai-curated", default: true, active: true },
    ],
  });
  expect(bothCatalogs.exitCode).toBe(0);
  expect(bothCatalogs.stdout.trim()).toBe("openai-curated");

  const absentCatalog = await parseCodexMarketplace({
    marketplaces: [{ name: "third-party" }],
  });
  expect(absentCatalog.exitCode).not.toBe(0);
  expect(absentCatalog.stderr).toContain("official Codex marketplace");
});

test("runs pre-login post-create successfully while still installing auth-free Archify", async () => {
  await withTemporaryParent(async (parent) => {
    const { home, stubBin } = await makeHome(parent);

    const stubs: Record<string, string> = {
      curl: "#!/bin/sh\ncase \"$*\" in\n  *claude.ai/install.sh*|*rtk-ai/rtk/*|*chatgpt.com/codex/install.sh*) echo 'preinstalled tools must skip their installers' >&2; exit 42;;\n  *) printf ':';;\nesac\n",
      bun: "#!/bin/sh\nif [ \"$1\" = install ]; then echo 'preinstalled OMP must skip its installer' >&2; exit 42; fi\nexit 0\n",
      bunx: "#!/bin/sh\nmkdir -p \"$HOME/.agents/skills/archify\"\nprintf 'archify\\n' > \"$HOME/.agents/skills/archify/SKILL.md\"\n",
      gh: "#!/bin/sh\nif [ \"$1\" = auth ] && [ \"$2\" = status ]; then exit 1; fi\nexit 0\n",
      claude: "#!/bin/sh\nif [ \"$1\" = auth ] && [ \"$2\" = status ]; then exit 1; fi\nexit 0\n",
      codex: "#!/bin/sh\nif [ \"$1\" = login ] && [ \"$2\" = status ]; then exit 1; fi\nexit 0\n",
      rtk: "#!/bin/sh\nexit 0\n",
      omp: "#!/bin/sh\nexit 0\n",
      agy: "#!/bin/sh\nexit 0\n",
      herdr: "#!/bin/sh\nexit 0\n",
    };
    await writeStubs(stubBin, stubs);

    const result = await run(["bash", postCreatePath], home, {
      HOME: home,
      HERDR_SSHD: "/bin/sh",
      CLAUDE_CONFIG_DIR: join(home, ".claude"),
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Superpowers setup deferred");
    expect(result.stdout).toContain("deferred for claude");
    expect(result.stdout).toContain("deferred for codex");
    expect(result.stdout).toContain("bash .devcontainer/project-adhd/post-create.sh");
    for (const destination of [
      join(home, ".claude/skills/archify/SKILL.md"),
      join(home, ".codex/skills/archify/SKILL.md"),
      join(home, ".omp/agent/skills/archify/SKILL.md"),
    ]) {
      expect(await readFile(destination, "utf8")).toBe("archify\n");
    }
  });
});


async function runInstallTools(
  home: string,
  stubBin: string,
  sshd = "/bin/sh",
): Promise<CommandResult> {
  return run(
    ["/bin/bash", "-c", 'source "$1"; agent_tools_init; install_tools', "scaffold-installer", postCreatePath],
    home,
    { HOME: home, PATH: stubBin, HERDR_SSHD: sshd },
  );
}

// Every agent tool preinstalled, so only the Herdr steps can install anything.
const preinstalledAgents: Record<string, string> = {
  claude: "#!/bin/sh\nexit 0\n",
  codex: "#!/bin/sh\nexit 0\n",
  omp: "#!/bin/sh\nexit 0\n",
  agy: "#!/bin/sh\nexit 0\n",
  rtk: "#!/bin/sh\nexit 0\n",
  bun: "#!/bin/sh\nexit 0\n",
};

test("installs selected Antigravity CLI once and verifies the installed executable", async () => {
  await withTemporaryParent(async (parent) => {
    const { home, stubBin } = await makeHome(parent);
    await writeStubs(stubBin, {
      rtk: "#!/bin/sh\nexit 0\n",
      herdr: "#!/bin/sh\nexit 0\n",
      curl: "#!/bin/sh\nprintf 'mkdir -p \"$HOME/.local/bin\"\\nprintf \"#!/bin/sh\\\\necho agy-test\\\\n\" > \"$HOME/.local/bin/agy\"\\nchmod +x \"$HOME/.local/bin/agy\"\\n'\n",
    });
    const command = [
      "/bin/bash",
      "-c",
      'source "$1"; agent_tools_init; install_tools; command -v agy; agy; install_tools',
      "antigravity-installer-test",
      postCreatePath,
    ];
    const result = await run(command, home, {
      HOME: home,
      PATH: `${stubBin}:/usr/bin:/bin`,
      HERDR_SSHD: "/bin/sh",
      AGENT_TOOLS: "antigravity",
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("==> Installing Antigravity CLI");
    expect(result.stdout).toContain("agy-test");
    expect(result.stdout).toContain("==> Antigravity CLI is already installed; skipping Antigravity installer");
  });
});

test("propagates Antigravity installer failures", async () => {
  await withTemporaryParent(async (parent) => {
    const { home, stubBin } = await makeHome(parent);
    await writeStubs(stubBin, {
      rtk: "#!/bin/sh\nexit 0\n",
      herdr: "#!/bin/sh\nexit 0\n",
      curl: "#!/bin/sh\necho 'installer unavailable' >&2\nexit 23\n",
      bash: "#!/bin/sh\nexit 24\n",
    });

    const result = await run(
      ["/bin/bash", "-c", 'source "$1"; agent_tools_init; install_tools', "antigravity-failure-test", postCreatePath],
      home,
      {
        HOME: home,
        PATH: `${stubBin}:/usr/bin:/bin`,
        HERDR_SSHD: "/bin/sh",
        AGENT_TOOLS: "antigravity",
      },
    );

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("installer unavailable");
  });
});
test("installs Herdr and its remote SSH server without installing an audio player", async () => {
  await withTemporaryParent(async (parent) => {
    const { home, stubBin } = await makeHome(parent);
    const log = join(parent, "installer-log");
    await writeStubs(stubBin, {
      ...preinstalledAgents,
      curl: `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(log)}\nprintf 'printf "#!/bin/sh\\\\n" > "$HOME/.local/bin/herdr"; chmod +x "$HOME/.local/bin/herdr"\\n'`,
      sh: "#!/bin/bash\nexec /bin/bash \"$@\"\n",
      chmod: "#!/bin/bash\nexec /bin/chmod \"$@\"\n",
      sudo: `#!/bin/sh\nprintf 'sudo %s\\n' "$*" >> ${JSON.stringify(log)}\nprintf '#!/bin/sh\\n' > "$HOME/sshd"; /bin/chmod +x "$HOME/sshd"\n`,
    });

    const result = await runInstallTools(home, stubBin, join(home, "sshd"));
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("==> Installing Herdr");
    expect(result.stdout).toContain("==> Installing sshd for adhd herdr");
    expect(result.stdout).not.toContain("mpv");
    expect(await readFile(log, "utf8")).not.toContain("mpv");
  });
});

test("reports Bun trust query failures", async () => {
  await withTemporaryParent(async (parent) => {
    const { home, stubBin } = await makeHome(parent);

    const bunPath = join(stubBin, "bun");
    await writeFile(
      bunPath,
      "#!/bin/sh\nif [ \"$*\" = 'pm -g untrusted' ]; then printf 'global store unavailable\\n' >&2; exit 17; fi\nexit 0\n",
    );
    await chmod(bunPath, 0o755);

    const result = await run(
      ["/bin/bash", "-c", 'source "$1"; trust_omp_dependencies', "scaffold-installer", postCreatePath],
      home,
      { HOME: home, PATH: stubBin },
    );
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("unable to query untrusted Bun dependencies");
    expect(result.stderr).toContain("global store unavailable");
  });
});

test("reinstalls RTK when the existing binary fails the RTK identity check", async () => {
  await withTemporaryParent(async (parent) => {
    const { home, stubBin } = await makeHome(parent);
    const marker = join(parent, "rtk-installer-ran");

    const stubs: Record<string, string> = {
      claude: "#!/bin/sh\nexit 0\n",
      codex: "#!/bin/sh\nexit 0\n",
      omp: "#!/bin/sh\nexit 0\n",
      agy: "#!/bin/sh\nexit 0\n",
      herdr: "#!/bin/sh\nexit 0\n",
      rtk: "#!/bin/sh\nif [ \"$1\" = gain ]; then exit 1; fi\nexit 0\n",
      curl: "#!/bin/sh\ncase \"$*\" in\n  *rtk-ai/rtk/*) printf 'printf installed > \"$RTK_INSTALL_MARKER\"\\n';;\n  *) echo 'unexpected installer invoked' >&2; exit 42;;\nesac\n",
      bun: "#!/bin/sh\nif [ \"$1\" = pm ]; then exit 0; fi\necho 'unexpected OMP installer invoked' >&2\nexit 42\n",
    };
    await writeStubs(stubBin, stubs);

    const result = await run(
      ["bash", "-c", 'source "$1"; install_tools', "scaffold-installer", postCreatePath],
      home,
      {
        HOME: home,
        HERDR_SSHD: "/bin/sh",
        PATH: `${stubBin}:${process.env.PATH ?? ""}`,
        RTK_INSTALL_MARKER: marker,
      },
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("==> Installing rtk");
    expect(await readFile(marker, "utf8")).toBe("installed");
  });
});

test("installs and configures only the selected agent tool", async () => {
  await withTemporaryParent(async (parent) => {
    const { home, stubBin } = await makeHome(parent);
    const npmMarker = join(parent, "npm-invoked");

    // No codex, omp, or Antigravity stubs: if gating leaks, their installers
    // run and the curl/npm stubs below fail the run.
    const stubs: Record<string, string> = {
      curl: "#!/bin/sh\necho 'no installer may run for an unselected tool' >&2\nexit 42\n",
      npm: `#!/bin/sh\nprintf '%s\\n' "$*" > ${JSON.stringify(npmMarker)}\nexit 42\n`,
      bun: "#!/bin/sh\nif [ \"$1\" = install ]; then echo 'omp installer must not run' >&2; exit 42; fi\nexit 0\n",
      bunx: "#!/bin/sh\nmkdir -p \"$HOME/.agents/skills/archify\"\nprintf 'archify\\n' > \"$HOME/.agents/skills/archify/SKILL.md\"\n",
      gh: "#!/bin/sh\nif [ \"$1\" = auth ] && [ \"$2\" = status ]; then exit 1; fi\nexit 0\n",
      claude: "#!/bin/sh\nif [ \"$1\" = auth ] && [ \"$2\" = status ]; then exit 1; fi\nexit 0\n",
      rtk: "#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"$HOME/rtk-args\"\nexit 0\n",
      herdr: "#!/bin/sh\nexit 0\n",
    };
    await writeStubs(stubBin, stubs);

    const result = await run(["bash", postCreatePath], home, {
      HOME: home,
      HERDR_SSHD: "/bin/sh",
      CLAUDE_CONFIG_DIR: join(home, ".claude"),
      AGENT_TOOLS: "claude",
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Superpowers setup deferred");
    expect(result.stdout).toContain("deferred for claude");
    expect(result.stdout).not.toContain("deferred for codex");
    expect(result.stdout).toContain("bash .devcontainer/project-adhd/post-create.sh");
    expect(existsSync(npmMarker)).toBe(false);
    expect(await readFile(join(home, ".claude/skills/archify/SKILL.md"), "utf8")).toBe("archify\n");
    expect(existsSync(join(home, ".codex/skills/archify"))).toBe(false);
    expect(existsSync(join(home, ".omp/agent/skills/archify"))).toBe(false);

    const rtkArguments = await readFile(join(home, "rtk-args"), "utf8");
    expect(rtkArguments).toContain("--auto-patch");
    expect(rtkArguments).not.toContain("--codex");
    expect(rtkArguments).not.toContain("--agent pi");
  });
});

test("skips OMP Superpowers when omp is selected without claude", async () => {
  await withTemporaryParent(async (parent) => {
    const { home, stubBin } = await makeHome(parent);

    const stubs: Record<string, string> = {
      curl: "#!/bin/sh\necho 'no installer may run for an unselected tool' >&2\nexit 42\n",
      bun: "#!/bin/sh\nexit 0\n",
      bunx: "#!/bin/sh\nmkdir -p \"$HOME/.agents/skills/archify\"\nprintf 'archify\\n' > \"$HOME/.agents/skills/archify/SKILL.md\"\n",
      gh: "#!/bin/sh\nif [ \"$1\" = auth ] && [ \"$2\" = status ]; then exit 1; fi\nexit 0\n",
      omp: "#!/bin/sh\nexit 0\n",
      rtk: "#!/bin/sh\nexit 0\n",
      herdr: "#!/bin/sh\nexit 0\n",
    };
    await writeStubs(stubBin, stubs);

    const result = await run(["bash", postCreatePath], home, {
      HOME: home,
      HERDR_SSHD: "/bin/sh",
      CLAUDE_CONFIG_DIR: join(home, ".claude"),
      AGENT_TOOLS: "omp",
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(
      "Skipping OMP Superpowers: requires claude in AGENT_TOOLS and an authenticated Claude",
    );
    expect(await readFile(join(home, ".omp/agent/skills/archify/SKILL.md"), "utf8")).toBe("archify\n");
    expect(existsSync(join(home, ".claude/skills/archify"))).toBe(false);
  });
});

test("waits for another setup's shared-state lock, then runs the step", async () => {
  await withTemporaryParent(async (parent) => {
    const { home } = await makeHome(parent);
    const lockFile = join(home, ".local/state/project-adhd/post-create.lock");
    const holder = await holdLock(lockFile, 1);

    const result = await run(
      ["bash", "-c", 'source "$1"; with_shared_state_lock echo locked-step', "lock-test", postCreatePath],
      home,
      { HOME: home, POST_CREATE_LOCK_TIMEOUT: "20" },
    );
    await holder.exited;

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("==> Waiting for another project-adhd setup to finish");
    expect(result.stdout).toContain("locked-step");
  });
});

test("fails with the lock path when the shared-state lock is not released in time", async () => {
  await withTemporaryParent(async (parent) => {
    const { home } = await makeHome(parent);
    const lockFile = join(home, ".local/state/project-adhd/post-create.lock");
    const holder = await holdLock(lockFile, 10);
    try {
      const result = await run(
        ["bash", "-c", 'source "$1"; with_shared_state_lock echo never', "lock-test", postCreatePath],
        home,
        { HOME: home, POST_CREATE_LOCK_TIMEOUT: "1" },
      );
      expect(result.exitCode).not.toBe(0);
      expect(result.stdout).not.toContain("never");
      expect(result.stderr).toContain(`timed out after 1s waiting for ${lockFile}`);
    } finally {
      holder.kill();
    }
  });
});

// post-create.local.sh: a user-owned hook next to post-create.sh.

const hookStubs: Record<string, string> = {
  curl: "#!/bin/sh\nprintf ':'\n",
  bun: "#!/bin/sh\nexit 0\n",
  bunx: "#!/bin/sh\nmkdir -p \"$HOME/.agents/skills/archify\"\nprintf 'archify\\n' > \"$HOME/.agents/skills/archify/SKILL.md\"\n",
  gh: "#!/bin/sh\nif [ \"$1\" = auth ] && [ \"$2\" = status ]; then exit 1; fi\nexit 0\n",
  claude: "#!/bin/sh\nif [ \"$1\" = auth ] && [ \"$2\" = status ]; then exit 1; fi\nexit 0\n",
  codex: "#!/bin/sh\nif [ \"$1\" = login ] && [ \"$2\" = status ]; then exit 1; fi\nexit 0\n",
  rtk: "#!/bin/sh\nexit 0\n",
  omp: "#!/bin/sh\nexit 0\n",
  agy: "#!/bin/sh\nexit 0\n",
  herdr: "#!/bin/sh\nexit 0\n",
};

// Copies post-create.sh and its lib/ into <parent>/ws/.devcontainer/project-adhd,
// writes <hook> as post-create.local.sh when given, and runs post-create from $HOME.
async function runWithHook(parent: string, hook?: string, fromRuntime = false): Promise<{ result: CommandResult; home: string; workspace: string }> {
  const { home, stubBin } = await makeHome(parent);
  await writeStubs(stubBin, hookStubs);
  const workspace = join(parent, "ws");
  const runtime = join(workspace, ".devcontainer", "project-adhd");
  await mkdir(join(runtime, "lib"), { recursive: true });
  await copyFile(postCreatePath, join(runtime, "post-create.sh"));
  for (const file of await readdir(join(repoRoot, ".devcontainer", "project-adhd", "lib"))) {
    await copyFile(join(repoRoot, ".devcontainer", "project-adhd", "lib", file), join(runtime, "lib", file));
  }
  if (hook !== undefined) await writeFile(join(runtime, "post-create.local.sh"), hook);
  const result = await run(["bash", fromRuntime ? "post-create.sh" : join(runtime, "post-create.sh")], fromRuntime ? runtime : home, {
    HOME: home,
    HERDR_SSHD: "/bin/sh",
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
  });
  return { result, home, workspace };
}

test("runs post-create.local.sh from the workspace folder when present", async () => {
  await withTemporaryParent(async (parent) => {
    const { result, home, workspace } = await runWithHook(parent, 'pwd > "$HOME/hook-ran"\n');

    expect(result.exitCode, result.stderr).toBe(0);
    expect(await readFile(join(home, "hook-ran"), "utf8")).toBe(`${workspace}\n`);
    const hookAt = result.stdout.indexOf("==> Running post-create.local.sh");
    expect(hookAt).toBeGreaterThan(-1);
    expect(hookAt).toBeLessThan(result.stdout.indexOf("==> Post-create complete"));
  });
});

test("fails post-create when post-create.local.sh fails", async () => {
  await withTemporaryParent(async (parent) => {
    const { result } = await runWithHook(parent, "exit 7\n");

    expect(result.exitCode).not.toBe(0);
    expect(result.stdout).not.toContain("==> Post-create complete");
  });
});

test("skips the local hook when post-create.local.sh is absent", async () => {
  await withTemporaryParent(async (parent) => {
    const { result } = await runWithHook(parent);

    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).not.toContain("post-create.local.sh");
  });
});

test("finds post-create.local.sh when post-create.sh is run from its own folder", async () => {
  await withTemporaryParent(async (parent) => {
    const { result, home, workspace } = await runWithHook(parent, 'pwd > "$HOME/hook-ran"\n', true);

    expect(result.exitCode, result.stderr).toBe(0);
    expect(await readFile(join(home, "hook-ran"), "utf8")).toBe(`${workspace}\n`);
  });
});
