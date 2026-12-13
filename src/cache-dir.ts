import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Resolves a writable user-level cache directory shared across OMP and Pi.
 * Prefers an existing `~/.omp/agent` or `~/.pi/agent` directory so Pi-only
 * hosts do not create a stray `~/.omp` folder and read-only plugin installs
 * still persist refreshed catalogs and CLI versions.
 */
export function resolveAgentCacheDir(): string {
  const home = homedir();
  const ompDir = join(home, ".omp", "agent");
  if (existsSync(ompDir)) return ompDir;

  const piDir = join(home, ".pi", "agent");
  if (existsSync(piDir)) return piDir;

  try {
    mkdirSync(ompDir, { recursive: true });
  } catch {
    // Ignore directory creation errors (e.g. read-only home)
  }
  return ompDir;
}
