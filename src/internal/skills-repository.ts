import { Option } from "effect";
import type { Config } from "./config";
import { fetchServer, refused } from "./server";
import type { HeadReport, HeadReported, SkillsRepositoryState } from "./wire";

/**
 * The service's side of syncing through a skills repository: which repository it names, and the latest commit it tracks
 * there (`GET /skills-repository`, `PUT /skills-repository/head` in jive-sh/skill-sync-service).
 */

/** The repository the service names, with its latest commit; none while it names none (404), and files sync through it. */
export async function readSkillsRepository(config: Config): Promise<Option.Option<SkillsRepositoryState>> {
  const response = await fetchServer(config, "/skills-repository");
  if (response.status === 404) return Option.none();
  if (!response.ok) throw await refused({ route: "GET /skills-repository", response });
  return Option.some(await response.json() as SkillsRepositoryState);
}

/** Tells the service this daemon saw `to`, having read `from` there; answers the head as the service holds it after. */
export async function reportSkillsRepositoryHead(config: Config, report: HeadReport): Promise<HeadReported> {
  const response = await fetchServer(config, "/skills-repository/head", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(report),
  });
  if (!response.ok) throw await refused({ route: "PUT /skills-repository/head", response });
  return await response.json() as HeadReported;
}
