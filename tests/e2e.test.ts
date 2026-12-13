/**
 * Opt-in end-to-end test: real pi subprocess, real HTTP backend (mock_llm).
 *
 *   make e2e
 *
 * Skipped unless MOCK_LLM_DIR is set, so `npm test` stays hermetic and fast.
 * mock_llm is a sibling checkout run through its own virtualenv.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const MODEL_ID = "mock-local-model";
const HALOGEN_MODEL_ID = "mock-halogen-model";
const MOCK_LLM_DIR = process.env.MOCK_LLM_DIR;
const MOCK_LLM_PYTHON =
  process.env.MOCK_LLM_PYTHON ?? (MOCK_LLM_DIR ? join(MOCK_LLM_DIR, ".venv", "bin", "python") : "");
const SKIP = !MOCK_LLM_DIR
  ? "opt-in: run `make e2e`"
  : !existsSync(MOCK_LLM_PYTHON)
    ? `no mock_llm python at ${MOCK_LLM_PYTHON}`
    : false;

const PI_TIMEOUT_MS = 60_000;

interface RunningMock {
  url: string;
  child: ChildProcess;
}

/** The caller's shell may carry MOCK_LLM_* variables that would change the mock's bind address. */
function mockEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("MOCK_LLM_")) {
      delete env[key];
    }
  }
  return env;
}

function startMock(logPath: string, engine: "llama" | "halogen", modelId: string): Promise<RunningMock> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      MOCK_LLM_PYTHON,
      ["-m", "mock_llm", "--port", "0", "--model-id", modelId, "--engine", engine, "--log", logPath],
      { cwd: MOCK_LLM_DIR, stdio: ["ignore", "pipe", "pipe"], env: mockEnvironment() },
    );
    let buffer = "";
    let settled = false;
    const finish = (error?: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (error) {
        reject(error);
      }
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(new Error(`mock_llm did not start; output so far: ${buffer}`));
    }, 20_000);
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      buffer += chunk;
      const match = buffer.match(/listening on https?:\/\/[^:\s]+:(\d+)/u);
      if (match) {
        finish();
        resolve({ child, url: `http://127.0.0.1:${match[1]}` });
      }
    });
    child.on("error", (error) => finish(new Error(`mock_llm spawn failed: ${error.message}`)));
    child.on("exit", (code) => finish(new Error(`mock_llm exited with ${code}; output: ${buffer}`)));
  });
}

interface PiResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runPi(args: string[], env: NodeJS.ProcessEnv, timeoutMs = PI_TIMEOUT_MS): Promise<PiResult> {
  return new Promise((resolve) => {
    const child = spawn("pi", args, { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      stderr += `\n[pi did not finish within ${timeoutMs} ms]`;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      stderr += `\n[pi spawn failed: ${error.message}]`;
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

async function stopMock(mock: RunningMock): Promise<void> {
  if (mock.child.exitCode !== null || mock.child.signalCode !== null) {
    return;
  }
  const exited = new Promise<void>((resolve) => mock.child.once("exit", () => resolve()));
  mock.child.kill("SIGTERM");
  const stopped = await Promise.race([
    exited.then(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 5000)),
  ]);
  if (!stopped) {
    mock.child.kill("SIGKILL");
    await exited;
  }
}

test("real pi lists and chats through mock_llm", { skip: SKIP }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "pi-local-e2e-"));
  const mocks: RunningMock[] = [];
  // One teardown owns the order: stop the backends, then remove their log directory.
  t.after(async () => {
    for (const mock of mocks) {
      await stopMock(mock);
    }
    rmSync(directory, { recursive: true, force: true });
  });

  const llamaLog = join(directory, "llama-requests.jsonl");
  const llama = await startMock(llamaLog, "llama", MODEL_ID);
  mocks.push(llama);
  const halogen = await startMock(join(directory, "halogen-requests.jsonl"), "halogen", HALOGEN_MODEL_ID);
  mocks.push(halogen);

  const agentDir = join(directory, "agent");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(
    join(agentDir, "pi-provider-local.json"),
    JSON.stringify({
      servers: [
        { id: "mock-local", engine: "llamacpp", baseUrl: `${llama.url}/v1`, apiKey: "test-key" },
        { id: "mock-halogen", engine: "halogen", baseUrl: `${halogen.url}/v1`, apiKey: "test-key" },
        { id: "llamacpp-n5", enabled: false },
        { id: "halogen-flash-server", enabled: false },
      ],
    }),
  );
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: directory, PI_CODING_AGENT_DIR: agentDir };
  delete env.PI_OFFLINE;

  const listed = await runPi(["-e", "./src/extension.ts", "--list-models", "mock-"], env);
  assert.equal(listed.code, 0, `${listed.stderr}\n(hint: run make link if the extension could not import pi packages)`);
  assert.match(listed.stdout, new RegExp(`mock-local\\s+${MODEL_ID}`, "u"), listed.stdout);
  assert.match(listed.stdout, new RegExp(`mock-halogen\\s+${HALOGEN_MODEL_ID}`, "u"), listed.stdout);

  const chat = await runPi(
    ["-e", "./src/extension.ts", "--no-session", "-p", "--model", `mock-local/${MODEL_ID}`, "hello"],
    env,
  );
  assert.equal(chat.code, 0, chat.stderr);
  // mock_llm is deterministic: the reply echoes the prompt.
  assert.match(chat.stdout, /You said: hello/u, chat.stdout);
  const requests = readFileSync(llamaLog, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "");
  assert.ok(
    requests.some((line) => line.includes("/v1/chat/completions")),
    `no chat request logged:\n${requests.join("\n")}`,
  );
});
