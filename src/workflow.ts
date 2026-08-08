import { exec } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import {
  AgentRunContext,
  AgentRunResult,
  DeterministicAgent,
  Err,
  WorkflowManifest,
  WorkflowStep,
  fingerprint,
  validateManifest,
} from "@agentos/core";
import { ContextValue, evaluateCondition, interpolate } from "./context.js";

const execAsync = promisify(exec);

export type AgentResolver = (id: string) => Promise<DeterministicAgent | null>;

export interface RunOptions {
  inputs?: Record<string, unknown>;
  env?: Record<string, string>;
  cwd?: string;
  resolveAgent?: AgentResolver;
  logger?: { info: (m: string) => void; warn: (m: string) => void; error: (m: string) => void };
}

export interface StepRecord {
  name: string;
  kind: "agent" | "command" | "module";
  status: "ok" | "skipped" | "error";
  outputs?: Record<string, unknown>;
  error?: string;
  ms: number;
  fingerprint?: string;
}

export interface RunResult {
  ok: boolean;
  workflowId: string;
  version: string;
  records: StepRecord[];
  finalFingerprint: string;
  durationMs: number;
}

interface RunContextValue extends ContextValue {
  steps: Record<string, { status: StepRecord["status"]; outputs: Record<string, unknown> }>;
  inputs: Record<string, unknown>;
}

const quietLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

export function validateWorkflow(wf: WorkflowManifest): void {
  const verdict = validateManifest(wf as unknown as Parameters<typeof validateManifest>[0]);
  if (!verdict.ok) throw Err.invalidManifest(verdict.errors.join("; "));
  if (!Array.isArray(wf.steps) || wf.steps.length === 0) {
    throw Err.invalidManifest("workflow must define at least one step");
  }
  const seen = new Set<string>();
  for (const step of wf.steps) {
    if (!step.name || seen.has(step.name)) throw Err.invalidManifest(`step name must be unique: ${step.name ?? "<empty>"}`);
    seen.add(step.name);
    if (!step.agent && !step.command && !step.module) {
      throw Err.invalidManifest(`step '${step.name}' must define agent, command or module`);
    }
    if (step.cognitive && step.onFailure !== "continue") {
      throw Err.invalidManifest(`cognitive step '${step.name}' must declare onFailure: continue`);
    }
  }
}

async function loadAgentModule(ref: string, cwd: string): Promise<DeterministicAgent | null> {
  try {
    const mod = await import(path.resolve(cwd, ref));
    const fn = (mod as { default?: DeterministicAgent; run?: DeterministicAgent }).default ?? (mod as { run?: DeterministicAgent }).run;
    return typeof fn === "function" ? fn : null;
  } catch {
    return null;
  }
}

export async function runWorkflow(wf: WorkflowManifest, opts: RunOptions = {}): Promise<RunResult> {
  validateWorkflow(wf);
  const cwd = opts.cwd ?? process.cwd();
  const logger = opts.logger ?? quietLogger;
  const resolveAgent = opts.resolveAgent ?? (async () => null);

  const started = Date.now();
  const stepsState: RunContextValue["steps"] = {};
  const ctx: RunContextValue = {
    steps: stepsState,
    inputs: opts.inputs ?? {},
  };

  const records: StepRecord[] = [];

  for (const step of wf.steps) {
    const record = await executeStep(step, ctx, {
      cwd,
      env: opts.env ?? {},
      resolveAgent,
      logger,
    });
    records.push(record);

    if (record.status === "skipped") {
      stepsState[step.name] = { status: "skipped", outputs: {} };
      continue;
    }

    if (record.status === "ok") {
      stepsState[step.name] = { status: "ok", outputs: record.outputs ?? {} };
      continue;
    }

    stepsState[step.name] = { status: "error", outputs: {} };

    if (step.onFailure === "continue") {
      logger.warn(`step '${step.name}' failed but onFailure=continue; continuing`);
      continue;
    }

    return {
      ok: false,
      workflowId: wf.id,
      version: wf.version,
      records,
      finalFingerprint: fingerprint(records.map((r) => ({ name: r.name, status: r.status, outputs: r.outputs }))),
      durationMs: Date.now() - started,
    };
  }

  return {
    ok: true,
    workflowId: wf.id,
    version: wf.version,
    records,
    finalFingerprint: fingerprint(records.map((r) => ({ name: r.name, status: r.status, outputs: r.outputs }))),
    durationMs: Date.now() - started,
  };
}

async function executeStep(
  step: WorkflowStep,
  ctx: RunContextValue,
  opts: {
    cwd: string;
    env: Record<string, string>;
    resolveAgent: AgentResolver;
    logger: NonNullable<RunOptions["logger"]>;
  },
): Promise<StepRecord> {
  const started = Date.now();

  if (!evaluateCondition(step.if ?? "true", ctx)) {
    return { name: step.name, kind: "command", status: "skipped", ms: 0 };
  }

  const input = step.input !== undefined ? (interpolate(step.input, ctx) as Record<string, unknown>) : {};

  try {
    if (step.agent) {
      const agent = await opts.resolveAgent(step.agent);
      if (!agent) {
        const loaded = await loadAgentModule(step.agent, opts.cwd);
        if (!loaded) throw Err.notFound(`agent not found: ${step.agent}`);
        const result = await invokeAgent(loaded, step, input, ctx, opts);
        return toRecord(step, "agent", result, Date.now() - started);
      }
      const result = await invokeAgent(agent, step, input, ctx, opts);
      return toRecord(step, "agent", result, Date.now() - started);
    }

    if (step.module) {
      const loaded = await loadAgentModule(step.module, opts.cwd);
      if (!loaded) throw Err.notFound(`module not found: ${step.module}`);
      const result = await invokeAgent(loaded, step, input, ctx, opts);
      return toRecord(step, "module", result, Date.now() - started);
    }

    if (step.command) {
      const { stdout } = await execAsync(step.command, {
        cwd: opts.cwd,
        env: { ...process.env, ...opts.env, ...step.env },
        timeout: 0,
        maxBuffer: 16 * 1024 * 1024,
      });
      return {
        name: step.name,
        kind: "command",
        status: "ok",
        outputs: { stdout: stdout.trim() },
        ms: Date.now() - started,
        fingerprint: fingerprint(stdout),
      };
    }

    throw Err.invalidManifest(`step '${step.name}' has no executable definition`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { name: step.name, kind: step.agent ? "agent" : step.module ? "module" : "command", status: "error", error: message, ms: Date.now() - started };
  }
}

async function invokeAgent(
  agent: DeterministicAgent,
  step: WorkflowStep,
  input: Record<string, unknown>,
  ctx: RunContextValue,
  opts: { cwd: string; env: Record<string, string>; logger: NonNullable<RunOptions["logger"]> },
): Promise<AgentRunResult> {
  const agentCtx: AgentRunContext = {
    inputs: input,
    workspace: opts.cwd,
    env: { ...process.env, ...opts.env, ...step.env } as Record<string, string>,
    logger: opts.logger,
  };
  const result = await agent(agentCtx);
  return result;
}

function toRecord(step: WorkflowStep, kind: StepRecord["kind"], result: AgentRunResult, ms: number): StepRecord {
  if (result.status === "error") {
    return { name: step.name, kind, status: "error", outputs: result.outputs, error: (result.errors ?? []).join("; "), ms };
  }
  return {
    name: step.name,
    kind,
    status: "ok",
    outputs: result.outputs,
    ms,
    fingerprint: fingerprint(result.outputs),
  };
}
