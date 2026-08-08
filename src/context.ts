import { Err } from "@agentos/core";

export type ContextValue = Record<string, unknown>;

function resolvePath(ctx: ContextValue, path: string): unknown {
  const parts = path.split(".");
  let cur: unknown = ctx;
  for (const part of parts) {
    if (cur === null || cur === undefined) return undefined;
    if (typeof cur === "object" && part in (cur as Record<string, unknown>)) {
      cur = (cur as Record<string, unknown>)[part];
    } else {
      return undefined;
    }
  }
  return cur;
}

export function interpolate(value: unknown, ctx: ContextValue): unknown {
  if (typeof value === "string") {
    return value.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_m, path: string) => {
      const resolved = resolvePath(ctx, path.trim());
      if (resolved === undefined) throw Err.invalidManifest(`interpolation path not found: ${path.trim()}`);
      return typeof resolved === "object" ? JSON.stringify(resolved) : String(resolved);
    });
  }
  if (Array.isArray(value)) return value.map((v) => interpolate(v, ctx));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = interpolate(v, ctx);
    return out;
  }
  return value;
}

function resolveOperand(ctx: ContextValue, raw: string): { value: unknown; isQuoted: boolean } {
  const trimmed = raw.trim();
  if (trimmed === "true") return { value: true, isQuoted: false };
  if (trimmed === "false") return { value: false, isQuoted: false };
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return { value: trimmed.slice(1, -1), isQuoted: true };
  }
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
    return { value: Number(trimmed), isQuoted: false };
  }
  return { value: resolvePath(ctx, trimmed), isQuoted: false };
}

const COMPARATORS = ["==", "!=", ">=", "<=", ">", "<"] as const;

export function evaluateCondition(expr: string, ctx: ContextValue): boolean {
  const trimmed = expr.trim();
  if (trimmed.length === 0) return true;

  let negate = false;
  let body = trimmed;
  if (body.startsWith("!")) {
    negate = true;
    body = body.slice(1).trim();
  }

  let result: boolean;
  if (body.startsWith('"') || body.startsWith("'") || !body.includes(" ")) {
    const op = resolveOperand(ctx, body);
    if (op.isQuoted) {
      const actual = resolvePath(ctx, body.replace(/^["']|["']$/g, ""));
      result = actual !== undefined && actual !== null && actual !== false;
    } else {
      result = Boolean(op.value);
    }
  } else {
    const opFound = COMPARATORS.find((c) => body.includes(c));
    if (!opFound) throw Err.invalidManifest(`unsupported condition: ${expr}`);
    const [lhsRaw, rhsRaw] = body.split(opFound, 2);
    if (lhsRaw === undefined || rhsRaw === undefined) throw Err.invalidManifest(`malformed condition: ${expr}`);
    const lhs = resolveOperand(ctx, lhsRaw);
    const rhs = resolveOperand(ctx, rhsRaw);

    if (lhs.value === undefined) result = false;
    else if (opFound === "==") result = lhs.value == rhs.value; // eslint-disable-line eqeqeq
    else if (opFound === "!=") result = lhs.value != rhs.value; // eslint-disable-line eqeqeq
    else {
      const l = Number(lhs.value);
      const r = Number(rhs.value);
      if (Number.isNaN(l) || Number.isNaN(r)) result = false;
      else if (opFound === ">") result = l > r;
      else if (opFound === "<") result = l < r;
      else if (opFound === ">=") result = l >= r;
      else result = l <= r; // <=
    }
  }

  return negate ? !result : result;
}
