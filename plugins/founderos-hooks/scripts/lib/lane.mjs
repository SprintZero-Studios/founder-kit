// @ts-check
// Lane resolution (spec §1.4): FOUNDEROS_LANE env → .claude/founderos.json (by_branch, then
// lane) → default_lane userConfig → none.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { LANE_RE } from "./config.mjs";

/** @typedef {{ lane: string, source: "env" | "repo" | "default" }} LaneChoice */

/**
 * Glob on a branch name: `*` matches within one path segment, `**` across segments, `?` one
 * character. Everything else is literal.
 * @param {string} glob
 * @param {string} value
 */
export function globMatch(glob, value) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = /** @type {string} */ (glob[i]);
    if (c === "*" && glob[i + 1] === "*") {
      re += ".*";
      i++;
    } else if (c === "*") {
      re += "[^/]*";
    } else if (c === "?") {
      re += "[^/]";
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${re}$`).test(value);
}

/**
 * Reads `.claude/founderos.json` under `root`. Returns the lane for `branch`, or null.
 * @param {string | null} root
 * @param {string | null} branch
 */
export function laneFromRepo(root, branch) {
  if (!root) return null;
  /** @type {unknown} */
  let file;
  try {
    file = JSON.parse(readFileSync(join(root, ".claude", "founderos.json"), "utf8"));
  } catch {
    return null;
  }
  if (typeof file !== "object" || file === null) return null;
  const { lane, by_branch: byBranch } = /** @type {{ lane?: unknown, by_branch?: unknown }} */ (file);

  if (branch && typeof byBranch === "object" && byBranch !== null) {
    for (const [glob, target] of Object.entries(byBranch)) {
      if (typeof target === "string" && LANE_RE.test(target) && globMatch(glob, branch)) return target;
    }
  }
  return typeof lane === "string" && LANE_RE.test(lane) ? lane : null;
}

/**
 * @param {{ env: Record<string, string | undefined>, root: string | null, branch: string | null, defaultLane: string | null }} input
 * @returns {LaneChoice | null}
 */
export function resolveLane({ env, root, branch, defaultLane }) {
  const fromEnv = (env.FOUNDEROS_LANE ?? "").trim();
  if (LANE_RE.test(fromEnv)) return { lane: fromEnv, source: "env" };
  const fromRepo = laneFromRepo(root, branch);
  if (fromRepo) return { lane: fromRepo, source: "repo" };
  if (defaultLane) return { lane: defaultLane, source: "default" };
  return null;
}
