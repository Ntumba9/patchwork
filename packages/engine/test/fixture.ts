import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const IDENTITY = { GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid" };

export class FixtureRepo {
  readonly dir = mkdtempSync(join(tmpdir(), "pw-fixture-"));

  constructor() {
    this.git("init", "-q", "-b", "main");
  }

  git(...args: string[]): string {
    return execFileSync("git", ["-C", this.dir, ...args], { env: { ...process.env, ...IDENTITY, GIT_CONFIG_GLOBAL: "/dev/null" }, encoding: "utf8" }).trim();
  }

  write(path: string, content: string | Buffer): void {
    const full = join(this.dir, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }

  remove(path: string): void {
    rmSync(join(this.dir, path), { force: true });
  }

  symlink(target: string, path: string): void {
    symlinkSync(target, join(this.dir, path));
  }

  commit(message: string, files: Record<string, string | Buffer | null> = {}): string {
    for (const [p, c] of Object.entries(files)) {
      if (c === null) this.remove(p);
      else this.write(p, c);
    }
    this.git("add", "-A");
    this.git("commit", "-q", "--allow-empty", "-m", message);
    return this.git("rev-parse", "HEAD");
  }

  cleanup(): void {
    rmSync(this.dir, { recursive: true, force: true });
  }
}
