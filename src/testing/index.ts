/**
 * Test harness for Criteria adapter plugins (v2).
 *
 * `TestHost` starts an adapter either **in-process** (pass `config`) or
 * **sub-process** (pass `binary`) and provides a friendly API that mirrors
 * the real Criteria host.
 *
 * @example In-process
 * ```ts
 * import { TestHost } from "@brokenbots/criteria-typescript-adapter-sdk/testing";
 *
 * const host = new TestHost({
 *   config: {
 *     name: "test-adapter",
 *     version: "1.0.0",
 *     description: "test",
 *     async execute(req, helpers) {
 *       await helpers.outcomes.finalize("success");
 *     },
 *   },
 * });
 *
 * await host.openSession({ config: {}, secrets: {} });
 * const result = await host.execute({ stepName: "s1", input: {}, allowedOutcomes: ["success"] });
 * expect(result.outcome).toBe("success");
 * ```
 */

import { spawn } from "child_process";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import type { ServeConfig } from "../plugin/types-v2.js";
import { startServerV2, stopServerV2, fromProtoStruct } from "../plugin/server-v2.js";

export {
  CONFORMANCE_MIN_CALLS,
  CONFORMANCE_DEFAULT_CALLS,
  CONFORMANCE_DEFAULT_CALL_TIMEOUT_MS,
  ConcurrentExecuteConformanceFailure,
  echoConformanceCall,
  echoConformanceAdapter,
  runConcurrentExecuteConformance,
  assertConcurrentExecuteOnOneSession,
} from "./conformance.js";
export type {
  ConformanceCallSpec,
  ConformanceExpectedResult,
  ConformanceCallObservation,
  ConformanceViolation,
  ConformanceReport,
  ConcurrentExecuteConformanceOptions,
} from "./conformance.js";

/* -------------------------------------------------------------------------- */
/*  Proto loading (client side)                                               */
/* -------------------------------------------------------------------------- */

const PROTO_PATH = new URL("../../proto/criteria/v2/adapter.proto", import.meta.url).pathname;
const INCLUDE_DIR = new URL("../../proto", import.meta.url).pathname;

const packageDefinition = protoLoader.loadSync(PROTO_PATH, {
  longs: String,
  enums: String,
  defaults: true,
  oneofs: true,
  includeDirs: [INCLUDE_DIR],
});

const protoDescriptor = grpc.loadPackageDefinition(packageDefinition);
const criteriaPkg = protoDescriptor.criteria as grpc.GrpcObject | undefined;
const v2Pkg = criteriaPkg?.v2 as grpc.GrpcObject | undefined;
const AdapterService = (v2Pkg?.AdapterService ||
  protoDescriptor.AdapterService) as grpc.ServiceClientConstructor;

/* -------------------------------------------------------------------------- */
/*  Helper to parse go-plugin handshake line                                  */
/* -------------------------------------------------------------------------- */

function parseHandshakeLine(line: string): {
  coreProtocol: number;
  appProtocol: number;
  network: string;
  address: string;
  protocol: string;
} {
  const parts = line.trim().split("|");
  return {
    coreProtocol: parseInt(parts[0] || "0", 10),
    appProtocol: parseInt(parts[1] || "0", 10),
    network: parts[2] || "tcp",
    address: parts[3] || "",
    protocol: parts[4] || "grpc",
  };
}

function randomId(): string {
  return Math.random().toString(36).slice(2) + Date.now().toString(36);
}

/* -------------------------------------------------------------------------- */
/*  TestHost                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * How the fake host answers one adapter tool call (or plain permission
 * request). Parity knob for {@link TestHostOptions.autoGrantPermissions}:
 *
 * - `result`: grant the call, then answer with a (possibly chunked)
 *   `tool_call_result`. Omit `outputs` for a result with no outputs;
 *   set `callError` for a typed host error; set `chunkBytes` to split
 *   `outputs` into chunked fragments the way the real host does for
 *   large payloads.
 * - `deny`: answer with a cancellation (a denied tool call never sends a
 *   `tool_call_result`), carrying an optional reason.
 * - `bare_grant`: only grant, never answer — the old-host signature that
 *   makes the tool-call helper degrade to `host_unsupported`.
 * - `silence`: neither grant nor answer — the signature behind the typed
 *   timeout (no grant arrived, so the session is not cached).
 */
export type ToolCallReplay =
  | {
      kind: "result";
      outcome?: string;
      outputs?: Record<string, unknown>;
      callError?: string;
      chunkBytes?: number;
    }
  | { kind: "deny"; reason?: string }
  | { kind: "bare_grant" }
  /** Nothing at all: not granted, never answered (tests the timeout path). */
  | { kind: "silence" };

/** Payload of an adapter-sent permission.request event, as seen by the host. */
export interface ToolCallRequestPayload {
  kind?: string;
  request_id?: string;
  requestId?: string;
  target?: string;
  tool?: string;
  args?: Record<string, unknown>;
  args_digest?: string;
  argsDigest?: string;
  args_preview?: string;
  argsPreview?: string;
  [key: string]: unknown;
}

export class TestHost {
  private binary?: string;
  private config?: ServeConfig;

  private server?: grpc.Server;
  private client?: grpc.Client;
  private child?: ReturnType<typeof spawn>;
  private address?: string;

  private sessionId?: string;
  private _logChunks: { stream: "stdout" | "stderr"; chunk: string }[] = [];
  private _permStream?: grpc.ClientDuplexStream<unknown, unknown>;
  private _logStream?: grpc.ClientReadableStream<unknown>;
  private _autoGrantPermissions = false;
  private _permissionDelayMs = 0;
  private _lastPermissionRequest?: Record<string, unknown>;
  private _toolCallResult?: (payload: ToolCallRequestPayload) => ToolCallReplay | Promise<ToolCallReplay>;
  private _onTeardown?: (server: grpc.Server) => void;

  constructor(opts: {
    binary?: string;
    config?: ServeConfig;
    autoGrantPermissions?: boolean;
    permissionDelayMs?: number;
    toolCallResult?: (payload: ToolCallRequestPayload) => ToolCallReplay | Promise<ToolCallReplay>;
    onTeardown?: (server: grpc.Server) => void;
  }) {
    if (!opts.binary && !opts.config) {
      throw new Error("TestHost requires either `binary` or `config`");
    }
    this.binary = opts.binary;
    this.config = opts.config;
    this._autoGrantPermissions = opts.autoGrantPermissions ?? false;
    this._permissionDelayMs = opts.permissionDelayMs ?? 0;
    this._toolCallResult = opts.toolCallResult;
    this._onTeardown = opts.onTeardown;
  }

  /** Start the adapter and connect. */
  async start(): Promise<void> {
    if (this.config) {
      // In-process
      const { server, address } = await startServerV2(this.config, this._onTeardown ? { onTeardown: this._onTeardown } : {});
      this.server = server;
      this.address = address;
      this.client = new AdapterService(address, grpc.credentials.createInsecure());
    } else if (this.binary) {
      // Sub-process handshake
      const child = spawn(this.binary, [], {
        env: {
          ...process.env,
          CRITERIA_PLUGIN: "7a1bf31f-c805-4e75-a31c-22195c9fdd4c",
        },
      });
      this.child = child;

      const handshake = await new Promise<string>((resolve, reject) => {
        let buf = "";
        const timer = setTimeout(() => reject(new Error("Handshake timeout")), 10000);
        child.stdout!.on("data", (chunk: Buffer) => {
          buf += chunk.toString();
          const idx = buf.indexOf("\n");
          if (idx >= 0) {
            clearTimeout(timer);
            resolve(buf.slice(0, idx));
          }
        });
        child.on("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
        child.on("exit", (code) => {
          clearTimeout(timer);
          reject(new Error(`Adapter exited early with code ${code}`));
        });
      });

      const parsed = parseHandshakeLine(handshake);
      this.address = parsed.address;
      this.client = new AdapterService(this.address, grpc.credentials.createInsecure());
    }
  }

  /** Ensure started. */
  private async ensureStarted(): Promise<void> {
    if (!this.client) await this.start();
  }

  /**
   * The raw gRPC service client, for advanced harness use — raw-RPC drivers
   * and the conformance cases (see ./conformance.js). Throws when the host
   * has not been started yet.
   */
  get rawClient(): grpc.Client {
    if (!this.client) throw new Error("TestHost not started: call start() first");
    return this.client;
  }

  /** Open a session. */
  async openSession(opts: { sessionId?: string; config?: Record<string, unknown>; secrets?: Record<string, string> }): Promise<void> {
    await this.ensureStarted();
    const client = this.client!;
    const sid = opts.sessionId ?? randomId();
    this.sessionId = sid;
    return new Promise((resolve, reject) => {
      (client as any).OpenSession(
        { sessionId: sid, config: opts.config ?? {}, secrets: opts.secrets ?? {} },
        (err: any, _resp: any) => {
          if (err) return reject(err);
          resolve(undefined);
        }
      );
    });
  }

  /** Execute a step. */
  async execute(opts: {
    stepName: string;
    input?: Record<string, unknown>;
    allowedOutcomes?: string[];
  }): Promise<{ outcome: string; reason?: string; payload?: Record<string, unknown> }> {
    await this.ensureStarted();
    if (!this.sessionId) throw new Error("Session not open");
    const client = this.client!;

    // Start streams
    const execStream = (client as any).Execute({
      sessionId: this.sessionId,
      stepName: opts.stepName,
      input: opts.input ?? {},
      allowedOutcomes: opts.allowedOutcomes ?? [],
    });

    const logStream = (client as any).Log({ sessionId: this.sessionId });
    this._logStream = logStream;
    const permStream = (client as any).Permissions();
    this._permStream = permStream;

    // Collect logs
    logStream.on("data", (evt: any) => {
      if (evt.stdout) this._logChunks.push({ stream: "stdout", chunk: evt.stdout });
      if (evt.stderr) this._logChunks.push({ stream: "stderr", chunk: evt.stderr });
    });
    // Cancelling the log stream (teardown) surfaces as a CANCELLED 'error' in
    // grpc-js; swallow it so the expected cancel doesn't fail the test run.
    logStream.on("error", () => {});

    // Handle permission decisions from adapter -> host (acknowledge)
    permStream.on("data", (evt: any) => {
      if (evt.acknowledge?.requestId) {
        // Server acknowledged our allow/deny
      }
    });

    // Collect result and handle permission requests from adapter
    const result = await new Promise<any>((resolve, reject) => {
      let resolved = false;
      execStream.on("data", (evt: any) => {
        if (resolved) return;
        if (evt.result) {
          resolved = true;
          resolve(evt.result);
          permStream.end();
          this._permStream = undefined;
          return;
        }
        const adapterEvt = evt.adapter as Record<string, unknown> | undefined;
        if (adapterEvt?.eventKind === "permission.request") {
          const payload = fromProtoStruct(adapterEvt.payload) as ToolCallRequestPayload;
          this._lastPermissionRequest = payload as Record<string, unknown>;
          const reqId = (payload.request_id ?? payload.requestId) as string | undefined;
          if (reqId) {
            const grant = () => {
              if (this._permissionDelayMs > 0) {
                setTimeout(() => permStream.write({ request: { requestId: reqId } }), this._permissionDelayMs);
              } else {
                permStream.write({ request: { requestId: reqId } });
              }
            };
            const delayed = (fn: () => void) =>
              this._permissionDelayMs > 0 ? setTimeout(fn, this._permissionDelayMs) : fn();

            // A configured replay knob governs every permission.request the
            // adapter sends; without one, autoGrantPermissions grants bare
            // (which is the old-host signature for adapter tool calls).
            if (this._toolCallResult) {
              void Promise.resolve()
                .then(() => this._toolCallResult!(payload))
                .then((replay) => {
                  if (replay.kind === "deny") {
                    // A denied call never produces a tool_call_result — the
                    // host answers with a cancellation.
                    delayed(() =>
                      permStream.write({ cancel: { requestId: reqId, reason: replay.reason ?? "denied by test" } })
                    );
                    return;
                  }
                  if (replay.kind === "silence") return;
                  grant();
                  if (replay.kind === "bare_grant") return;
                  const outcome = replay.outcome ?? "";
                  const callError = replay.callError ?? "";
                  const outputsJson =
                    replay.outputs === undefined
                      ? Buffer.alloc(0)
                      : Buffer.from(JSON.stringify(replay.outputs), "utf8");
                  const chunkBytes = replay.chunkBytes;
                  if (!chunkBytes || chunkBytes <= 0 || outputsJson.length <= chunkBytes) {
                    delayed(() => permStream.write({ toolCallResult: { requestId: reqId, outcome, callError, outputsJson } }));
                    return;
                  }
                  // Chunked result: split outputs_json into chunkBytes-sized
                  // fragments, each carrying its Chunk position and its own
                  // slice of outputs_json (the way the real host streams
                  // large outputs).
                  const total = Math.ceil(outputsJson.length / chunkBytes);
                  for (let seq = 0; seq < total; seq++) {
                    const slice = outputsJson.subarray(seq * chunkBytes, (seq + 1) * chunkBytes);
                    const final = seq === total - 1;
                    delayed(() =>
                      permStream.write({
                        toolCallResult: {
                          requestId: reqId,
                          outcome,
                          callError,
                          outputsJson: slice,
                          chunk: { seq, total, final },
                        },
                      })
                    );
                  }
                })
                .catch(() => {
                  // A throwing replay knob must not crash the test run; deny.
                  delayed(() => permStream.write({ cancel: { requestId: reqId, reason: "toolCallResult replay failed" } }));
                });
              return;
            }
            if (this._autoGrantPermissions) {
              grant();
            }
          }
        }
      });
      execStream.on("error", (err: any) => {
        if (!resolved) reject(err);
      });
      execStream.on("end", () => {
        if (!resolved) reject(new Error("Execute stream ended without result"));
      });
      permStream.on("data", (evt: any) => {
        if (evt.acknowledge?.requestId) {
          // Server acknowledged our allow/deny
        }
      });
      permStream.on("error", (_err: any) => {
        // ignore
      });
    });

    // outputs travel on the outputs_json bytes field (the legacy map<string,string>
    // outputs field was removed in the v2 typed-outputs cutover). proto-loader
    // maps outputs_json → outputsJson.
    const outputsJson = (result as { outputsJson?: Uint8Array | string }).outputsJson;
    const outputs: Record<string, unknown> = outputsJson
      ? JSON.parse(Buffer.from(outputsJson).toString("utf8"))
      : {};

    return {
      outcome: result.outcome ?? "",
      reason: typeof outputs.reason === "string" ? outputs.reason : undefined,
      payload: result.payload ? fromProtoStruct(result.payload) : undefined,
    };
  }

  /** The most recent permission.request payload observed from the adapter (plain JS object). */
  get lastPermissionRequest(): Record<string, unknown> | undefined {
    return this._lastPermissionRequest;
  }

  /** Grant a pending permission (by requestId). */
  async grantPermission(requestId: string): Promise<void> {
    const permStream = this._permStream ?? (this.client as any).Permissions();
    permStream.write({ request: { requestId } });
    return new Promise((resolve) => setTimeout(resolve, 50));
  }

  /** Deny a pending permission (by requestId). */
  async denyPermission(requestId: string): Promise<void> {
    const permStream = this._permStream ?? (this.client as any).Permissions();
    permStream.write({ cancel: { requestId, reason: "denied by test" } });
    return new Promise((resolve) => setTimeout(resolve, 50));
  }

  /** Snapshot the current session. */
  async snapshot(): Promise<{ schemaVersion: number; state: Uint8Array }> {
    await this.ensureStarted();
    if (!this.sessionId) throw new Error("Session not open");
    const client = this.client!;
    return new Promise((resolve, reject) => {
      (client as any).Snapshot({ sessionId: this.sessionId }, (err: any, resp: any) => {
        if (err) return reject(err);
        resolve({ schemaVersion: resp.schemaVersion ?? 1, state: resp.state ?? new Uint8Array() });
      });
    });
  }

  /** Restore a snapshot. */
  async restore(snapshot: { schemaVersion: number; state: Uint8Array }): Promise<void> {
    await this.ensureStarted();
    if (!this.sessionId) throw new Error("Session not open");
    const client = this.client!;
    return new Promise((resolve, reject) => {
      (client as any).Restore(
        { sessionId: this.sessionId, schemaVersion: snapshot.schemaVersion, state: snapshot.state },
        (err: any, _resp: any) => {
          if (err) return reject(err);
          resolve(undefined);
        }
      );
    });
  }

  /** Close the session. */
  async closeSession(): Promise<void> {
    await this.ensureStarted();
    if (!this.sessionId) return;
    const client = this.client!;
    return new Promise((resolve, reject) => {
      (client as any).CloseSession({ sessionId: this.sessionId }, (err: any, _resp: any) => {
        if (err) return reject(err);
        this.sessionId = undefined;
        resolve(undefined);
      });
    });
  }

  /**
   * Cancel the Permissions stream from the client side, the way the real
   * Criteria host does when it tears the stream down. The server-side
   * Permissions handler then drains every pending permission and in-flight
   * adapter tool call with its typed stream-closed failure.
   */
  cancelPermissionsStream(): void {
    try {
      this._permStream?.cancel();
    } catch {
      /* already closed */
    }
  }

  /**
   * Cancel the Log stream from the client side, the way the real Criteria host
   * does at teardown (`SessionManager.Close` → `cancelLog`). An explicit cancel
   * sends an HTTP/2 CANCEL that the server sees promptly — unlike a bare
   * `client.close()`, which tears the channel down without per-stream cancels.
   */
  cancelLogStream(): void {
    try {
      this._logStream?.cancel();
    } catch {
      /* already closed */
    }
  }

  /** Stop the adapter / disconnect. */
  async stop(): Promise<void> {
    if (this.client) {
      this.client.close();
      this.client = undefined;
    }
    if (this.server) {
      stopServerV2(this.server);
      this.server = undefined;
    }
    if (this.child) {
      this.child.kill("SIGTERM");
      this.child = undefined;
    }
  }
}

/* -------------------------------------------------------------------------- */
/*  Struct helpers                                                            */
/* -------------------------------------------------------------------------- */

function toProtoValue(value: unknown): object {
  if (value === null || value === undefined) return { nullValue: 0 };
  if (typeof value === "boolean") return { boolValue: value };
  if (typeof value === "number") return { numberValue: value };
  if (typeof value === "string") return { stringValue: value };
  if (Array.isArray(value)) return { listValue: { values: value.map(toProtoValue) } };
  if (typeof value === "object") return { structValue: toProtoStruct(value as Record<string, unknown>) };
  return { stringValue: String(value) };
}

function toProtoStruct(obj: Record<string, unknown>): object {
  const fields: Record<string, object> = {};
  for (const [k, v] of Object.entries(obj)) {
    fields[k] = toProtoValue(v);
  }
  return { fields };
}
