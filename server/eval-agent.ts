import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatMessage } from "../shared/chat.ts";
import { createAgent } from "./agent.ts";
import { scenarios } from "./agent-cases.ts";
import { createJsonTaskStore } from "./task-store.ts";

if (!process.env.DEEPSEEK_API_KEY) throw new Error("请在 .env 中配置 API Key");
const directory = await mkdtemp(join(tmpdir(), "xiaoming-eval-"));
const results: { name: string; passed: boolean; turns: unknown[]; error?: string }[] = [];
let cursor = 0;
async function worker() {
  while (cursor < scenarios.length) {
    const index = cursor++;
    const scenario = scenarios[index];
    const filename = join(directory, `${index}.json`);
    const store = createJsonTaskStore(filename);
    for (const [title, done] of scenario.initial) {
      const item = store.create(title);
      if (done) store.update(item.id, { done });
    }
    const history: ChatMessage[] = [...(scenario.history ?? [])];
    const result: (typeof results)[number] = { name: scenario.name, passed: true, turns: [] };
    try {
      const reply = createAgent(store);
      for (const turn of scenario.turns) {
        history.push({ role: "user", content: turn.user });
        const answer = await reply(history);
        history.push({ role: "assistant", content: answer });
        const actual = store.list().map((task) => [task.title, task.done]);
        result.turns.push({ user: turn.user, answer, expected: turn.expected, actual });
        assert.doesNotMatch(answer, /模型暂时无法|回复中断|操作上限/);
        assert.deepEqual(actual, turn.expected);
        if (turn.replyPattern) assert.match(answer, new RegExp(turn.replyPattern));
        assert.deepEqual(createJsonTaskStore(filename).list(), store.list());
      }
    } catch (error) {
      result.passed = false;
      result.error = error instanceof Error ? error.message : "测试异常";
    }
    results.push(result);
    console.log(`${result.passed ? "通过" : "失败"}：${scenario.name}`);
  }
}
try {
  await Promise.all([worker(), worker(), worker()]);
  const report = {
    model: process.env.DEEPSEEK_MODEL || "deepseek-flash",
    createdAt: new Date().toISOString(),
    passed: results.filter((r) => r.passed).length,
    total: results.length,
    results,
  };
  await writeFile("eval-results.json", JSON.stringify(report, null, 2));
  console.log(`真实模型场景：${report.passed}/${report.total}，详情见 eval-results.json`);
  process.exitCode = report.passed === report.total ? 0 : 1;
} finally {
  await rm(directory, { recursive: true, force: true });
}
