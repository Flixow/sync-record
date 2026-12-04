import { afterEach, describe, expect, it } from "vitest";
import type { JobRecord } from "../../src/shared/project.js";
import { openJobsStream, parseJobsMessage, sameJobStatuses } from "../../src/web/lib/jobs-stream.js";

class FakeEventSource {
  static all: FakeEventSource[] = [];
  closed = false;
  private listeners = new Map<string, ((event: unknown) => void)[]>();
  constructor(readonly url: string) {
    FakeEventSource.all.push(this);
  }
  addEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  close(): void {
    this.closed = true;
  }
  emit(type: string, event: unknown = {}): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

const job = (id: string, status: JobRecord["status"], progress = 0): JobRecord => ({
  id,
  sid: "s",
  kind: "render",
  params: {},
  status,
  progress,
  stage: null,
  error: null,
  attempts: 1,
  pid: null,
  createdAtMs: 1,
  startedAtMs: null,
  endedAtMs: null,
  result: null,
});

const scope = globalThis as unknown as { EventSource?: unknown };
const before = scope.EventSource;
afterEach(() => {
  scope.EventSource = before;
  FakeEventSource.all = [];
});

describe("the jobs stream", () => {
  it("reads the jobs of a message, and ignores a message that is not a list of jobs", () => {
    expect(parseJobsMessage(JSON.stringify({ jobs: [job("a", "running", 0.4)] }))).toEqual([job("a", "running", 0.4)]);
    expect(parseJobsMessage(JSON.stringify({ jobs: [] }))).toEqual([]);
    expect(parseJobsMessage("not json")).toBeNull();
    expect(parseJobsMessage(JSON.stringify({ jobs: "x" }))).toBeNull();
    expect(parseJobsMessage(JSON.stringify({ jobs: [{ id: 1 }] }))).toBeNull();
    expect(parseJobsMessage(JSON.stringify([]))).toBeNull();
    expect(parseJobsMessage(undefined)).toBeNull();
  });

  it("tells a change of status from a change of progress", () => {
    expect(sameJobStatuses([job("a", "running", 0.1)], [job("a", "running", 0.7)])).toBe(true);
    expect(sameJobStatuses([job("a", "running")], [job("a", "done")])).toBe(false);
    expect(sameJobStatuses([job("a", "running")], [job("a", "running"), job("b", "queued")])).toBe(false);
    expect(sameJobStatuses([job("a", "queued"), job("b", "running")], [job("b", "running"), job("a", "queued")])).toBe(true);
    expect(sameJobStatuses([job("a", "running")], [job("b", "running")])).toBe(false);
  });

  it("without EventSource opens nothing and tells nothing: the caller polls", () => {
    scope.EventSource = undefined;
    let called = 0;
    expect(openJobsStream("/x", () => called++, () => called++)).toBeNull();
    expect(called).toBe(0);
  });

  it("hands every message's jobs to the page, from the URL it was given", () => {
    scope.EventSource = FakeEventSource;
    const seen: JobRecord[][] = [];
    const stream = openJobsStream("/api/sessions/s/project/events?token=t", (jobs) => seen.push(jobs), () => undefined);
    expect(stream).not.toBeNull();
    const source = FakeEventSource.all[0] as FakeEventSource;
    expect(source.url).toBe("/api/sessions/s/project/events?token=t");
    source.emit("message", { data: JSON.stringify({ jobs: [job("a", "queued")] }) });
    source.emit("message", { data: "garbage" });
    source.emit("message", { data: JSON.stringify({ jobs: [job("a", "running", 0.2)] }) });
    expect(seen).toEqual([[job("a", "queued")], [job("a", "running", 0.2)]]);
    expect(source.closed).toBe(false);
  });

  it("on an error closes the stream and falls back once; nothing is delivered after that", () => {
    scope.EventSource = FakeEventSource;
    let fallbacks = 0;
    const seen: JobRecord[][] = [];
    openJobsStream("/x", (jobs) => seen.push(jobs), () => fallbacks++);
    const source = FakeEventSource.all[0] as FakeEventSource;
    source.emit("error");
    source.emit("error");
    source.emit("message", { data: JSON.stringify({ jobs: [] }) });
    expect(source.closed).toBe(true);
    expect(fallbacks).toBe(1);
    expect(seen).toEqual([]);
  });

  it("a stream the page closed delivers and falls back to nothing", () => {
    scope.EventSource = FakeEventSource;
    let called = 0;
    const stream = openJobsStream("/x", () => called++, () => called++);
    const source = FakeEventSource.all[0] as FakeEventSource;
    stream?.close();
    source.emit("message", { data: JSON.stringify({ jobs: [] }) });
    source.emit("error");
    expect(source.closed).toBe(true);
    expect(called).toBe(0);
  });

  it("a browser whose EventSource throws gets no stream", () => {
    scope.EventSource = class {
      constructor() {
        throw new Error("blocked");
      }
    };
    expect(openJobsStream("/x", () => undefined, () => undefined)).toBeNull();
  });
});
