// @ts-check
// Git lookups. Each call has a 500 ms timeout; any failure means the field is omitted (spec §3.1).
import { execFile } from "node:child_process";

/**
 * @param {string} cwd
 * @param {string[]} args
 * @returns {Promise<string | null>}
 */
function git(cwd, args) {
  return new Promise((resolve) => {
    try {
      execFile("git", args, { cwd, timeout: 500, windowsHide: true, maxBuffer: 1024 * 1024 }, (err, stdout) => {
        resolve(err ? null : String(stdout).trim() || null);
      });
    } catch {
      resolve(null);
    }
  });
}

/**
 * `owner/name` from a GitHub-style remote URL (https, ssh or scp form), else null. Local
 * paths and file:// remotes are not repos.
 * @param {string | null} url
 */
export function parseRepo(url) {
  if (!url) return null;
  const remote = url.trim();
  const isUrl = /^[a-z][a-z0-9+.-]*:\/\/[^/\s]+\//i.test(remote) && !/^file:/i.test(remote);
  // scp form: [user@]host:owner/name, including ~/.ssh/config aliases ("github-work:o/r").
  // A Windows drive ("C:\\x", "C:/x") is a path, not a one-letter host.
  const isScp = /^(?:[^/\s:@]+@)?[^/\s:@\\]+:[^/\\]/.test(remote) && !/^[A-Za-z]:[\\/]/.test(remote);
  if (!isUrl && !isScp) return null;
  const m = /[/:]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(remote);
  if (!m) return null;
  const repo = `${m[1]}/${m[2]}`;
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) ? repo : null;
}

/** @param {string} cwd */
export async function gitInfo(cwd) {
  const [root, branch, remote] = await Promise.all([
    git(cwd, ["rev-parse", "--show-toplevel"]),
    git(cwd, ["branch", "--show-current"]),
    git(cwd, ["remote", "get-url", "origin"]),
  ]);
  return { root, branch: branch && branch.length <= 200 ? branch : null, repo: parseRepo(remote) };
}

/**
 * Up to `max` changed paths relative to HEAD.
 * @param {string} cwd
 * @param {number} max
 */
export async function changedFiles(cwd, max) {
  const out = await git(cwd, ["diff", "--name-only", "HEAD"]);
  return out ? out.split("\n").filter(Boolean).slice(0, max) : [];
}
