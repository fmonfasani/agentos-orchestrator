import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { WorkflowManifest, DeterministicAgent, AgentRunResult } from "@agentos/core";
import { evaluateCondition, interpolate, normalizeWorkflow, runWorkflow } from "@agentos/orchestrator";

function wf(steps: WorkflowManifest["steps"]): WorkflowManifest {
  return normalizeWorkflow("agentos.workflows.test", "1.0.0", steps);
}

const echoAgent: DeterministicAgent = async (ctx) => {
  const result: AgentRunResult = {
    status: "ok",
    outputs: { message: `echo:${String(ctx.inputs.message ?? "none")}` },
  };
  return result;
};

describe("orchestrator", () => {
  it("runs agent steps sequentially and shares outputs", async () => {
    const workflow = wf([
      { name: "say", agent: "test.echo", input: { message: "{{inputs.name}}" } },
      { name: "verify", agent: "test.echo", input: { message: "{{steps.say.outputs.message}}" } },
    ]);
    const result = await runWorkflow(workflow, {
      inputs: { name: "world" },
      resolveAgent: async () => echoAgent,
    });
    expect(result.ok).toBe(true);
    expect(result.records.map((r) => r.name)).toEqual(["say", "verify"]);
    expect(result.records[0]?.outputs?.message).toBe("echo:world");
    expect(result.records[1]?.outputs?.message).toBe("echo:echo:world");
    expect(result.finalFingerprint).toMatch(/^[0-9a-f]{64}$/);
  });

  it("runs command steps", async () => {
    const workflow = wf([{ name: "list", command: "echo hello" }]);
    const result = await runWorkflow(workflow);
    expect(result.ok).toBe(true);
    expect(result.records[0]?.outputs?.stdout).toBe("hello");
  });

  it("supports if-conditions and skipping", async () => {
    const workflow = wf([
      { name: "first", agent: "test.echo", input: { message: "x" } },
      { name: "only-when-ok", agent: "test.echo", input: { message: "y" }, if: 'steps.first.status == "ok"' },
      { name: "never", agent: "test.echo", input: { message: "z" }, if: 'steps.first.status == "error"' },
    ]);
    const result = await runWorkflow(workflow, { resolveAgent: async () => echoAgent });
    expect(result.ok).toBe(true);
    expect(result.records[0]?.status).toBe("ok");
    expect(result.records[1]?.status).toBe("ok");
    expect(result.records[2]?.status).toBe("skipped");
  });

  it("fails fast by default", async () => {
    const failing: DeterministicAgent = async () => ({ status: "error", outputs: {}, errors: ["boom"] });
    const workflow = wf([
      { name: "bad", agent: "test.fail" },
      { name: "after", agent: "test.echo" },
    ]);
    const result = await runWorkflow(workflow, { resolveAgent: async () => failing });
    expect(result.ok).toBe(false);
    expect(result.records).toHaveLength(1);
    expect(result.records[0]?.status).toBe("error");
    expect(result.records[0]?.error).toMatch(/boom/);
  });

  it("continues on onFailure=continue", async () => {
    const failing: DeterministicAgent = async () => ({ status: "error", outputs: {}, errors: ["boom"] });
    const workflow = wf([
      { name: "bad", agent: "test.fail", onFailure: "continue" },
      { name: "after", agent: "test.echo", input: { message: "still here" } },
    ]);
    const result = await runWorkflow(workflow, {
      resolveAgent: async (id) => (id === "test.fail" ? failing : echoAgent),
    });
    expect(result.ok).toBe(true);
    expect(result.records[0]?.status).toBe("error");
    expect(result.records[1]?.status).toBe("ok");
  });

  it("rejects invalid workflows", async () => {
    expect(() => wf([])).toThrowError();
    expect(() => wf([{ name: "a" }])).toThrowError(/agent, command or module/);
    expect(() => wf([{ name: "dup", command: "echo 1" }, { name: "dup", command: "echo 2" }])).toThrowError(/unique/);
  });

  it("is deterministic across runs", async () => {
    const workflow = wf([{ name: "say", agent: "test.echo", input: { message: "fixed" } }]);
    const a = await runWorkflow(workflow, { resolveAgent: async () => echoAgent });
    const b = await runWorkflow(workflow, { resolveAgent: async () => echoAgent });
    expect(a.finalFingerprint).toBe(b.finalFingerprint);
  });
});

describe("context helpers", () => {
  it("interpolates dotted paths", () => {
    const ctx = { steps: { a: { outputs: { v: 7 } } }, inputs: { name: "n" } };
    expect(interpolate("{{steps.a.outputs.v}}", ctx)).toBe("7");
    expect(interpolate("{{inputs.name}}-suffix", ctx)).toBe("n-suffix");
  });

  it("evaluates conditions", () => {
    const ctx = { steps: { a: { status: "ok", outputs: { n: 5 } } } };
    expect(evaluateCondition('steps.a.status == "ok"', ctx)).toBe(true);
    expect(evaluateCondition('steps.a.status != "ok"', ctx)).toBe(false);
    expect(evaluateCondition("steps.a.outputs.n > 3", ctx)).toBe(true);
    expect(evaluateCondition("!steps.a.status", ctx)).toBe(false);
  });
});
