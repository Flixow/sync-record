import type { ProjectFile } from "../../shared/project.js";

/**
 * The picture is still on its way: the video proxies are not made yet (their own stage, or the conform's on a project prepared before the
 * stages were split). A stage that failed or was removed is not "on its way": a tile without a picture then says so.
 */
export const proxiesPending = (project: Pick<ProjectFile, "conform" | "proxies">): boolean => {
  const status = (project.proxies ?? project.conform).status;
  return status === "none" || status === "running";
};
