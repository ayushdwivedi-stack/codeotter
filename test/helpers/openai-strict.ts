// A stand-in for OpenAI that rejects unsupported parameters.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export const REASONING_IDS = ["gpt-5", "gpt-5-mini", "gpt-5.6-sol", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6-luna", "o3", "o3-pro", "gpt-chat-latest"];

export type ChatBody = Record<string, unknown>;
export type Answer = (body: ChatBody) => string;
export interface StrictResult { status: number; json: unknown }
export interface SeenRequest { body: ChatBody; status: number; error?: string }

interface Row {
  names: string[];
  code: "unsupported_value" | "unsupported_parameter";
  rejects: (value: unknown) => boolean;
  message: (name: string, value: unknown) => string;
}
const ROWS: Row[] = [
  { names: ["temperature", "top_p"], code: "unsupported_value", rejects: (v) => v !== 1,
    message: (n, v) => `Unsupported value: '${n}' does not support ${String(v)} with this model. Only the default (1) value is supported.` },
  { names: ["frequency_penalty", "presence_penalty"], code: "unsupported_value", rejects: (v) => v !== 0,
    message: (n, v) => `Unsupported value: '${n}' does not support ${String(v)} with this model. Only the default (0) value is supported.` },
  { names: ["logprobs", "top_logprobs", "logit_bias", "stop"], code: "unsupported_parameter", rejects: () => true,
    message: (n) => `Unsupported parameter: '${n}' is not supported with this model.` },
  { names: ["max_tokens"], code: "unsupported_parameter", rejects: () => true,
    message: (n) => `Unsupported parameter: '${n}' is not supported with this model. Use 'max_completion_tokens' instead.` },
];

const errorJson = (message: string, param: string | null, code: string | null) => ({ error: { message, type: "invalid_request_error", param, code } });

export function strictOpenAI(body: ChatBody, answer: Answer): StrictResult {
  const id = String(body.model ?? "").replace(/^openai\//, "");
  if (REASONING_IDS.includes(id)) {
    for (const row of ROWS) {
      for (const name of row.names) {
        const value = body[name];
        if (value !== undefined && value !== null && row.rejects(value)) return { status: 400, json: errorJson(row.message(name, value), name, row.code) };
      }
    }
  }
  return { status: 200, json: { choices: [{ message: { role: "assistant", content: answer(body) }, finish_reason: "stop" }] } };
}

export async function startStrictOpenAI(answer: Answer) {
  const requests: SeenRequest[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const send = (body: ChatBody, status: number, json: unknown) => {
      requests.push({ body, status, ...(status === 200 ? {} : { error: (json as { error: { message: string } }).error.message }) });
      res.statusCode = status;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(json));
    };
    if (req.method !== "POST" || !(req.url ?? "").split("?")[0].endsWith("/chat/completions")) {
      return send({}, 404, errorJson(`Invalid URL (${req.method} ${req.url})`, null, null));
    }
    let body: ChatBody;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as ChatBody;
    } catch {
      return send({}, 400, errorJson("We could not parse the JSON body of your request.", null, null));
    }
    const { status, json } = strictOpenAI(body, answer);
    send(body, status, json);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    requests,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

export const promptOf = (body: ChatBody): string => {
  const first = Array.isArray(body.messages) ? (body.messages[0] as { content?: unknown } | undefined) : undefined;
  return typeof first?.content === "string" ? first.content : "";
};

export const reviewAnswer = (findingFile?: string): Answer => (body) => {
  const prompt = promptOf(body);
  if (prompt.includes("checking another reviewer")) return JSON.stringify({ scores: [{ index: 0, score: 9 }] });
  if (!prompt.includes("senior staff code reviewer")) return "# Draft\nFixture answer";
  return JSON.stringify({
    summary: "Edits a file.",
    verdict: "comment",
    scores: { quality: 80, correctness_risk: 10, test_coverage: 50, readability: 80, pr_hygiene: 70, blast_radius: 20 },
    findings: findingFile ? [{ file: findingFile, line: 1, severity: "medium", title: "Candidate", detail: "Fixture finding" }] : [],
    walkthrough: findingFile ? [{ file: findingFile, change: "Update value" }] : [],
  });
};
