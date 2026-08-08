import { readFile } from "node:fs/promises";
import { Err, WorkflowManifest } from "@agentos/core";
import { validateWorkflow } from "./workflow.js";

export async function loadWorkflow(file: string): Promise<WorkflowManifest> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch {
    throw Err.notFound(`workflow file not found: ${file}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw Err.invalidManifest(`workflow file is not valid JSON: ${file}`);
  }
  if (parsed === null || typeof parsed !== "object") throw Err.invalidManifest(`workflow file must be an object: ${file}`);
  const wf = parsed as WorkflowManifest;
  if (wf.type !== "workflow") throw Err.invalidManifest(`file is not a workflow (type must be "workflow"): ${file}`);
  validateWorkflow(wf);
  return wf;
}

export function normalizeWorkflow(
  id: string,
  version: string,
  steps: WorkflowManifest["steps"],
  description?: string,
): WorkflowManifest {
  const now = new Date().toISOString();
  const wf: WorkflowManifest = {
    schemaVersion: "1.0",
    id,
    version,
    status: "IDEA",
    type: "workflow",
    name: id.split(".").pop() ?? id,
    description,
    steps,
    createdAt: now,
    updatedAt: now,
    history: [{ from: null, to: "IDEA", at: now, by: "system", reason: "created" }],
  };
  validateWorkflow(wf);
  return wf;
}
