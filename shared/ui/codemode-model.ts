import { detachPrefix } from "./text-prefix.js";
import { clean, inline, record, resultText, snapshot, ResultCache } from "./codemode-data.js";

export type CallStatus = "running" | "ok" | "error" | "cancelled" | "unknown";
export type ScriptStatus = "pending" | "running" | "completed" | "failed" | "interrupted" | "timed_out" | "unknown";
export interface CodemodeCall {
  id: string; name: string; parentId: string; depth: number; args: Record<string, unknown>; argsComplete: boolean;
  status: CallStatus; startedAt?: number; startMs?: number; durationMs?: number; error?: string; cost?: number;
  revision: number; model: boolean;
}
export interface CodemodePendingSlot {
  slotId: string;
  parentId: string;
  name: string;
  claimedBy?: string;
}
export interface CodemodeRow {
  id: string; code: string; output: string; outputPath?: string; status: ScriptStatus; startedAt?: number; durationMs?: number;
  calls: CodemodeCall[]; index: Map<string, CodemodeCall>; children: Map<string, CodemodeCall[]>; failures: Map<string, CodemodeCall>;
  counts: Record<CallStatus, number>; incomplete: boolean; evicted: boolean; restored: boolean;
  revision: number; priority: number; generation: number; snapshotLength: number; modelSlots: Set<number>;
  pendingSlots: Map<number, CodemodePendingSlot>; slotClaims: Map<number, string>;
}
export interface CodemodeEvent {
  type: string; toolName: string; toolCallId: string; parentToolCallId?: string;
  args?: unknown; result?: unknown; partialResult?: unknown; isError?: boolean; durationMs?: number;
}
const argsOf = (input: unknown): unknown => {
  if (typeof input !== "string") return input;
  try { return JSON.parse(input); } catch { return { preview: input }; }
};
const isSlotId = (id: string): boolean => id.includes("/?slot/");
const comparableToolName = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]/g, "");
const parseCallStatus = (state: unknown): CallStatus =>
  state === "ok" || state === "error"
    ? state
    : state === "cancelled"
      ? "cancelled"
      : state === "unfinished"
        ? "unknown"
        : "running";
const resolveParentId = (row: CodemodeRow, id: string): string => {
  const slash = id.lastIndexOf("/");
  if (slash <= 0) return row.id;
  const candidate = id.slice(0, slash);
  return row.index.has(candidate) ? candidate : row.id;
};
const serializeRawArgs = (input: unknown): string | undefined => {
  try {
    const parsed = snapshot(argsOf(input), 4096, true);
    return JSON.stringify(record(parsed.value) ?? {});
  } catch {
    return undefined;
  }
};
const serializeCallArgs = (args: Record<string, unknown>): string | undefined => {
  try {
    return JSON.stringify(args);
  } catch {
    return undefined;
  }
};

/** Active-branch UI evidence; execution and persisted messages stay authoritative. */
export class CodemodeStore {
  private rows = new Map<string, CodemodeRow>();
  private owners = new Map<string, CodemodeRow>();
  readonly results: ResultCache;
  readonly listeners = new Set<(row?: CodemodeRow) => void>();
  generation = 0;
  constructor(readonly limits = { rows: 32, calls: 1024 }, results = new ResultCache(), private readonly now = () => performance.now()) {
    this.results = results;
  }
  get(id: string): CodemodeRow | undefined { return this.rows.get(id); }
  latest(): CodemodeRow | undefined { return [...this.rows.values()].at(-1); }
  ensure(id: string, code?: unknown): CodemodeRow {
    let row = this.rows.get(id);
    if (!row) {
      while (this.rows.size >= this.limits.rows && this.rows.size) this.evict(this.rows.values().next().value!);
      row = {
        id, code: "", output: "", status: "pending", calls: [], index: new Map(), children: new Map(), failures: new Map(),
        counts: { running: 0, ok: 0, error: 0, cancelled: 0, unknown: 0 }, incomplete: false, evicted: false, restored: false,
        revision: 0, priority: 0, generation: this.generation, snapshotLength: 0, modelSlots: new Set(),
        pendingSlots: new Map(), slotClaims: new Map(),
      };
      this.rows.set(id, row);
    }
    if (typeof code === "string" && code !== row.code) {
      const display = clean(code, 65536);
      const clipped = code.length > 65536;
      if (row.code !== display || (clipped && !row.incomplete)) {
        row.code = display;
        if (clipped) row.incomplete = true;
        row.revision++;
      }
    }
    return row;
  }
  private evict(row: CodemodeRow): void {
    for (const call of row.calls) { this.owners.delete(call.id); this.results.delete(call.id); }
    row.calls = []; row.index.clear(); row.children.clear(); row.failures.clear(); row.modelSlots.clear();
    row.pendingSlots.clear(); row.slotClaims.clear(); row.code = ""; row.output = detachPrefix(row.output, 512);
    row.incomplete = true; row.evicted = true; row.revision++;
    this.rows.delete(row.id); this.notify(row);
  }
  clear(): void {
    this.generation++;
    for (const row of [...this.rows.values()]) this.evict(row);
    this.owners.clear(); this.results.clear(); this.notify();
  }
  notify(row?: CodemodeRow): void { for (const listener of this.listeners) listener(row); }
  private touch(row: CodemodeRow, call?: CodemodeCall): void { row.revision++; if (call) call.revision++; this.notify(row); }
  private add(row: CodemodeRow, id: string, name: string, args: unknown, parentId: string, replaceSlotId?: string): CodemodeCall | undefined {
    if (id.endsWith("/?")) return undefined;
    const existing = row.index.get(id); if (existing) return existing;
    const replaced = replaceSlotId ? row.index.get(replaceSlotId) : undefined;
    if (!replaced) {
      if (row.calls.length >= this.limits.calls) { row.incomplete = true; return undefined; }
      while (this.owners.size >= 4096) {
        const victim = [...this.rows.values()].find(item => item !== row);
        if (!victim) { row.incomplete = true; return undefined; }
        this.evict(victim);
      }
    }
    const captured = snapshot(argsOf(args), 4096, true);
    const parent = row.index.get(parentId);
    const call: CodemodeCall = { id, name: inline(name, 256), parentId, depth: parent ? parent.depth + 1 : 0,
      args: record(captured.value) ?? {}, argsComplete: captured.complete && args !== undefined, status: "running", revision: 0, model: name.startsWith("models.") };
    if (replaced) {
      row.index.delete(replaced.id);
      this.owners.delete(replaced.id);
      row.failures.delete(replaced.id);
      row.counts[replaced.status]--;
      const callIdx = row.calls.indexOf(replaced);
      if (callIdx >= 0) row.calls[callIdx] = call;
      else row.calls.push(call);
      const oldSiblings = row.children.get(replaced.parentId);
      if (replaced.parentId === parentId && oldSiblings) {
        const sibIdx = oldSiblings.indexOf(replaced);
        if (sibIdx >= 0) oldSiblings[sibIdx] = call;
        else oldSiblings.push(call);
      } else {
        if (oldSiblings) {
          const sibIdx = oldSiblings.indexOf(replaced);
          if (sibIdx >= 0) oldSiblings.splice(sibIdx, 1);
        }
        const siblings = row.children.get(parentId) ?? []; siblings.push(call); row.children.set(parentId, siblings);
      }
    } else {
      row.calls.push(call);
      const siblings = row.children.get(parentId) ?? []; siblings.push(call); row.children.set(parentId, siblings);
    }
    row.index.set(id, call); this.owners.set(id, row); row.counts.running++;
    if (!call.argsComplete) row.incomplete = true;
    return call;
  }
  private removeSlot(row: CodemodeRow, slotId: string): void {
    const existing = row.index.get(slotId);
    if (!existing || !isSlotId(slotId)) return;
    row.index.delete(slotId);
    this.owners.delete(slotId);
    row.failures.delete(slotId);
    row.counts[existing.status]--;
    const callIdx = row.calls.indexOf(existing);
    if (callIdx >= 0) row.calls.splice(callIdx, 1);
    const siblings = row.children.get(existing.parentId);
    if (siblings) {
      const sibIdx = siblings.indexOf(existing);
      if (sibIdx >= 0) siblings.splice(sibIdx, 1);
    }
  }
  private status(row: CodemodeRow, call: CodemodeCall, status: CallStatus): void {
    if (call.status === status) return;
    row.counts[call.status]--; row.counts[status]++; call.status = status; call.revision++;
    if (status === "error" || status === "cancelled") row.failures.set(call.id, call); else row.failures.delete(call.id);
  }
  private applySnapshotFields(row: CodemodeRow, call: CodemodeCall, value: Record<string, unknown>, next: CallStatus): void {
    if ((next !== "running" && next !== "unknown") || call.status === "running") this.status(row, call, next);
    let changed = false;
    if (typeof value.durationMs === "number" && call.durationMs !== value.durationMs) {
      call.durationMs = value.durationMs;
      changed = true;
    }
    if (typeof value.error === "string") {
      const cleaned = clean(value.error, 512);
      if (call.error !== cleaned) {
        call.error = cleaned;
        changed = true;
      }
    }
    if (typeof value.cost === "number" && call.cost !== value.cost) {
      call.cost = value.cost;
      changed = true;
    }
    if (changed) call.revision++;
  }
  private alignSlotOrder(row: CodemodeRow): void {
    if (row.slotClaims.size === 0) return;
    const top = row.children.get(row.id);
    if (!top || top.length <= 1) return;
    const slotRank = new Map<string, number>();
    for (const [slotIndex, callId] of row.slotClaims.entries()) {
      if (!slotRank.has(callId)) slotRank.set(callId, slotIndex);
    }
    const rankedPositions: number[] = [];
    const rankedCalls: CodemodeCall[] = [];
    for (let i = 0; i < top.length; i++) {
      const call = top[i]!;
      if (slotRank.has(call.id)) {
        rankedPositions.push(i);
        rankedCalls.push(call);
      }
    }
    if (rankedCalls.length <= 1) return;
    const sorted = [...rankedCalls].sort((a, b) => slotRank.get(a.id)! - slotRank.get(b.id)!);
    let changed = false;
    for (let i = 0; i < rankedPositions.length; i++) {
      if (top[rankedPositions[i]!] !== sorted[i]) {
        top[rankedPositions[i]!] = sorted[i]!;
        changed = true;
      }
    }
    if (!changed) return;
    const ordered: CodemodeCall[] = [];
    const seen = new Set<string>();
    const visit = (parentId: string) => {
      for (const child of row.children.get(parentId) ?? []) {
        if (seen.has(child.id)) continue;
        seen.add(child.id);
        ordered.push(child);
        visit(child.id);
      }
    };
    visit(row.id);
    for (const call of row.calls) {
      if (!seen.has(call.id)) ordered.push(call);
    }
    row.calls = ordered;
  }
  private findMatchingPendingSlot(row: CodemodeRow, toolName: string, args: unknown, parentId: string): [number, CodemodePendingSlot] | undefined {
    const cleanName = inline(toolName, 256);
    const unlinked: Array<[number, CodemodePendingSlot, CodemodeCall]> = [];
    for (const [index, slot] of row.pendingSlots.entries()) {
      if (slot.claimedBy || slot.parentId !== parentId) continue;
      const placeholder = row.index.get(slot.slotId);
      if (!placeholder || placeholder.status !== "running") continue;
      unlinked.push([index, slot, placeholder]);
    }
    if (unlinked.length === 0) return undefined;
    let candidates = unlinked.filter(([, slot]) => slot.name === cleanName);
    if (candidates.length === 0) {
      const wanted = comparableToolName(cleanName);
      candidates = unlinked.filter(([, slot]) => comparableToolName(slot.name) === wanted);
    }
    if (candidates.length === 0) return undefined;
    if (candidates.length > 1) {
      const expected = serializeRawArgs(args);
      if (expected !== undefined) {
        const argMatches = candidates.filter(([, , placeholder]) => serializeCallArgs(placeholder.args) === expected);
        if (argMatches.length > 0) candidates = argMatches;
      }
    }
    const [index, slot] = candidates[0]!;
    return [index, slot];
  }
  private matchUnresolvedChild(
    row: CodemodeRow,
    parentId: string,
    rawName: string,
    rawArgs: unknown,
    excludedIds: ReadonlySet<string>,
  ): CodemodeCall | undefined {
    const name = inline(rawName, 256);
    const unresolved = (row.children.get(parentId) ?? []).filter(
      (candidate) =>
        !excludedIds.has(candidate.id)
        && !isSlotId(candidate.id)
        && (candidate.status === "running" || candidate.status === "unknown"),
    );
    if (unresolved.length === 0) return undefined;
    let candidates = unresolved.filter((candidate) => candidate.name === name);
    if (candidates.length === 0) {
      const wanted = comparableToolName(name);
      candidates = unresolved.filter((candidate) => comparableToolName(candidate.name) === wanted);
    }
    if (candidates.length === 0) return undefined;
    if (candidates.length > 1) {
      const expectedArgsJson = serializeRawArgs(rawArgs);
      if (expectedArgsJson !== undefined) {
        const argMatch = candidates.find((candidate) => serializeCallArgs(candidate.args) === expectedArgsJson);
        if (argMatch) return argMatch;
      }
    }
    return candidates[0];
  }
  private merge(row: CodemodeRow, input: unknown, nested: boolean): void {
    const data = record(input), calls = data?.calls;
    if (!Array.isArray(calls)) return;
    if (nested && data?.complete === false && row.restored) row.incomplete = true;
    const capped = calls.slice(0, this.limits.calls);
    // Collect explicit real IDs first so `/?` placeholders never steal a call owned by another slot.
    const explicitRealIds = new Set<string>();
    if (!nested) {
      for (const item of capped) {
        const value = record(item);
        if (typeof value?.id === "string" && !value.id.endsWith("/?")) explicitRealIds.add(value.id);
      }
    }
    const matchedIds = new Set<string>(explicitRealIds);
    // Metadata snapshots are host-bounded for history; live snapshots may be larger.
    for (let index = 0; index < capped.length; index++) {
      const value = record(capped[index]);
      if (typeof value?.id !== "string" || typeof value.name !== "string") continue;
      const id = value.id;
      const parentId = resolveParentId(row, id);
      const next = parseCallStatus(value.status);
      const rawArgs = nested ? value.arguments : value.args;
      let call: CodemodeCall | undefined;
      if (id.endsWith("/?")) {
        if (nested) continue;
        const slotId = `${parentId}/?slot/${index}`;
        const existingClaimId = row.slotClaims.get(index);
        const pendingSlot = row.pendingSlots.get(index);
        if (existingClaimId && !explicitRealIds.has(existingClaimId)) {
          call = row.index.get(existingClaimId);
        }
        if (!call && pendingSlot?.claimedBy && !matchedIds.has(pendingSlot.claimedBy)) {
          const provisional = row.index.get(pendingSlot.claimedBy);
          if (provisional && (provisional.status === "running" || provisional.status === "unknown")) {
            call = provisional;
          }
        }
        if (!call && next !== "running" && next !== "unknown") {
          // Reconcile settled `/?` placeholders onto an unresolved real child (e.g. script timeout
          // cutting off an in-flight tool). When no real child exists (Pi 1.10.0 pending-namespace
          // failure/cancellation before `executeTool`), preserve the attempt under its slot identity.
          call = this.matchUnresolvedChild(row, parentId, value.name, rawArgs, matchedIds)
            ?? this.add(row, slotId, value.name, rawArgs, parentId);
        }
        if (!call) continue;
        matchedIds.add(call.id);
        row.slotClaims.set(index, call.id);
        row.pendingSlots.delete(index);
      } else {
        const pendingSlot = !nested ? row.pendingSlots.get(index) : undefined;
        if (pendingSlot && !pendingSlot.claimedBy && row.index.has(pendingSlot.slotId)) {
          if (row.index.has(id)) {
            this.removeSlot(row, pendingSlot.slotId);
            call = row.index.get(id);
          } else {
            call = this.add(row, id, value.name, rawArgs, parentId, pendingSlot.slotId);
          }
        } else {
          call = this.add(row, id, value.name, rawArgs, parentId);
        }
        if (!nested && call) {
          row.slotClaims.set(index, call.id);
          row.pendingSlots.delete(index);
        }
      }
      if (!call) continue;
      this.applySnapshotFields(row, call, value, next);
    }
    if (calls.length > this.limits.calls) row.incomplete = true;
  }
  private capture(row: CodemodeRow, call: CodemodeCall, value: unknown): void {
    // The event itself touches this row. A later eviction may be caused by an
    // unrelated tool, so the entry must also invalidate its own row on removal.
    this.results.set(call.id, value, () => { row.revision++; });
  }
  event(event: CodemodeEvent): void {
    if (event.parentToolCallId) {
      const row = this.rows.get(event.parentToolCallId) ?? this.owners.get(event.parentToolCallId);
      if (!row || row.priority >= 2) return;
      let replaceSlotId: string | undefined;
      let matchedPending: [number, CodemodePendingSlot] | undefined;
      if (event.type === "tool_execution_start" && !row.index.has(event.toolCallId)) {
        matchedPending = this.findMatchingPendingSlot(row, event.toolName, event.args, event.parentToolCallId);
        replaceSlotId = matchedPending?.[1].slotId;
      }
      const call = this.add(row, event.toolCallId, event.toolName, event.args, event.parentToolCallId, replaceSlotId);
      if (!call) { this.touch(row); return; }
      if (matchedPending) {
        matchedPending[1].claimedBy = call.id;
      }
      if (event.type === "tool_execution_start" && call.startedAt === undefined) {
        call.startedAt = this.now(); call.startMs = row.startedAt === undefined ? undefined : call.startedAt - row.startedAt;
      } else if (event.type === "tool_execution_update" && call.status === "running") {
        this.capture(row, call, event.partialResult);
      } else if (event.type === "tool_execution_end" && call.status === "running") {
        this.capture(row, call, event.result);
        call.durationMs = event.durationMs ?? (call.startedAt === undefined ? undefined : this.now() - call.startedAt);
        call.error = event.isError ? resultText(event.result, 512) : undefined;
        this.status(row, call, event.isError ? "error" : "ok");
      }
      this.touch(row, call); return;
    }
    if (event.toolName !== "codemode") return;
    const row = this.ensure(event.toolCallId, record(event.args)?.code);
    if (row.priority >= 2) return;
    if (event.type === "tool_execution_start") { row.startedAt ??= this.now(); row.status = "running"; }
    else if (event.type === "tool_execution_update") {
      // Normal built-in tools emit rich execution events immediately. Live snapshots track model
      // helper calls and pending-namespace `/?` slots (`<namespace>__<tool>` or settled `/?`).
      const details = record(record(event.partialResult)?.details);
      if (Array.isArray(details?.calls)) {
        const calls = details.calls;
        if (calls.length < row.snapshotLength) {
          row.incomplete = true;
          row.snapshotLength = calls.length;
          for (const idx of [...row.modelSlots]) if (idx >= calls.length) row.modelSlots.delete(idx);
          for (const idx of [...row.pendingSlots.keys()]) if (idx >= calls.length) row.pendingSlots.delete(idx);
          for (const idx of [...row.slotClaims.keys()]) if (idx >= calls.length) row.slotClaims.delete(idx);
        }
        if (calls.length > this.limits.calls) row.incomplete = true;
        const limit = Math.min(calls.length, this.limits.calls);
        for (let index = row.snapshotLength; index < limit; index++) {
          const item = record(calls[index]);
          const id = typeof item?.id === "string" ? item.id : undefined;
          const name = typeof item?.name === "string" ? item.name : undefined;
          if (!id || !name) continue;
          if (name.startsWith("models.")) {
            row.modelSlots.add(index);
          } else if (id.endsWith("/?")) {
            const st = parseCallStatus(item?.status);
            if (name.includes("__") || (st !== "running" && st !== "unknown")) {
              const parentId = resolveParentId(row, id);
              row.pendingSlots.set(index, {
                slotId: `${parentId}/?slot/${index}`,
                parentId,
                name: inline(name, 256),
              });
            }
          }
        }
        row.snapshotLength = calls.length;
        for (const index of [...row.modelSlots]) {
          const item = record(calls[index]);
          if (item && typeof item.id === "string" && typeof item.name === "string") {
            const parentId = resolveParentId(row, item.id);
            const call = this.add(row, item.id, item.name, item.args, parentId);
            if (call) {
              this.applySnapshotFields(row, call, item, parseCallStatus(item.status));
              row.slotClaims.set(index, call.id);
            }
          }
          if (item?.status !== "running") row.modelSlots.delete(index);
        }
        for (const [index, slot] of [...row.pendingSlots.entries()]) {
          const item = record(calls[index]);
          if (!item || typeof item.id !== "string") {
            row.pendingSlots.delete(index);
            continue;
          }
          const next = parseCallStatus(item.status);
          if (!item.id.endsWith("/?")) {
            const name = typeof item.name === "string" ? item.name : slot.name;
            let call: CodemodeCall | undefined;
            if (!slot.claimedBy && row.index.has(slot.slotId)) {
              if (row.index.has(item.id)) {
                this.removeSlot(row, slot.slotId);
                call = row.index.get(item.id);
              } else {
                call = this.add(row, item.id, name, item.args, slot.parentId, slot.slotId);
              }
            } else {
              call = this.add(row, item.id, name, item.args, slot.parentId);
            }
            if (call) {
              this.applySnapshotFields(row, call, item, next);
              row.slotClaims.set(index, call.id);
            }
            row.pendingSlots.delete(index);
            continue;
          }
          if (next === "running") {
            if (!slot.claimedBy && !row.index.has(slot.slotId)) {
              const call = this.add(row, slot.slotId, slot.name, item.args, slot.parentId);
              if (call) row.slotClaims.set(index, slot.slotId);
            }
          } else if (next === "error" || next === "cancelled") {
            let call: CodemodeCall | undefined;
            if (slot.claimedBy) {
              const provisional = row.index.get(slot.claimedBy);
              if (provisional && (provisional.status === "running" || provisional.status === "unknown")) {
                call = provisional;
              }
            }
            if (!call) {
              call = row.index.get(slot.slotId) ?? this.add(row, slot.slotId, slot.name, item.args, slot.parentId);
            }
            if (call) {
              this.applySnapshotFields(row, call, item, next);
              row.slotClaims.set(index, call.id);
            }
            row.pendingSlots.delete(index);
          }
        }
      }
    } else if (event.type === "tool_execution_end") this.finish(row, event.result, event.isError === true, event.durationMs, 2);
    this.touch(row);
  }
  finish(row: CodemodeRow, input: unknown, isError: boolean, durationMs?: number, priority = 3): void {
    if (row.evicted || priority < row.priority) return;
    row.output = resultText(input);
    if (row.restored && !Array.isArray(record(record(input)?.details)?.calls) && !record(input)?.nestedCalls) row.incomplete = true;
    row.durationMs = durationMs ?? row.durationMs ?? (row.startedAt === undefined ? undefined : this.now() - row.startedAt);
    const errorOffset = row.output.lastIndexOf("Script error:\n");
    const diagnostic = errorOffset < 0 ? "" : row.output.slice(errorOffset);
    row.status = !isError ? "completed" : /^Script error:\nScript timed out:/u.test(diagnostic) ? "timed_out"
      : /^Script error:\nScript aborted:/u.test(diagnostic) ? "interrupted" : "failed";
    this.merge(row, record(input)?.nestedCalls, true);
    this.merge(row, record(input)?.details, false);
    this.alignSlotOrder(row);
    for (const call of row.calls) if (call.status === "running") this.status(row, call, "unknown");
    const path = record(record(input)?.details)?.fullOutputPath;
    if (typeof path === "string") row.outputPath = clean(path, 2048);
    row.priority = priority;
    this.touch(row);
  }
  message(message: unknown, restored = false): void {
    const msg = record(message);
    if (msg?.role === "assistant" && Array.isArray(msg.content)) {
      for (const block of msg.content) { const item = record(block); if (item?.type === "toolCall" && item.name === "codemode" && typeof item.id === "string") this.ensure(item.id, record(item.arguments)?.code); }
    } else if (msg?.role === "toolResult" && msg.toolName === "codemode" && typeof msg.toolCallId === "string") {
      const row = this.ensure(msg.toolCallId);
      row.restored ||= restored;
      this.finish(row, message, msg.isError === true, typeof msg.durationMs === "number" ? msg.durationMs : undefined);
    }
  }
  rebuild(messages: Iterable<unknown>): void {
    this.clear();
    for (const message of messages) this.message(message, true);
    for (const row of this.rows.values()) if (row.priority === 0) { row.status = "unknown"; row.incomplete = true; }
  }
  get size(): number { return this.rows.size; }
}
