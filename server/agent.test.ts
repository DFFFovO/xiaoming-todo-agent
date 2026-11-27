import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test, type TestContext } from "node:test";
import { createAgent, type Complete } from "./agent.ts";
import { createJsonTaskStore } from "./task-store.ts";

async function setup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "xiaoming-agent-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return createJsonTaskStore(join(dir, "tasks.json"));
}

type Action = { name: string; args: unknown };
function scripted(rounds: (Action[] | string | Error)[]): Complete {
  return async () => {
    const round = rounds.shift();
    if (round instanceof Error) throw round;
    if (round === undefined) throw new Error("不应发生的额外请求");
    return {
      role: "assistant",
      content: typeof round === "string" ? round : null,
      refusal: null,
      ...(Array.isArray(round)
        ? {
            tool_calls: round.map((action, i) => ({
              id: `call-${i}`,
              type: "function" as const,
              function: {
                name: action.name,
                arguments:
                  typeof action.args === "string" ? action.args : JSON.stringify(action.args),
              },
            })),
          }
        : {}),
    };
  };
}
const user = [{ role: "user" as const, content: "测试" }];
test("没有上文的序号操作必须澄清，不调用模型猜测", async (t) => {
  const store = await setup(t);
  store.create("买牛奶");
  store.create("取快递");
  const answer = await createAgent(store, async () => {
    throw new Error("不应调用模型");
  })([{ role: "user", content: "把第二个删掉" }]);
  assert.match(answer, /哪条任务/);
  assert.equal(store.list().length, 2);
});

test("工具执行后实际持久化，并可重新加载", async (t) => {
  const store = await setup(t);
  const task = store.create("买牛奶");
  const reply = createAgent(
    store,
    scripted([
      [{ name: "listTasks", args: {} }],
      [{ name: "updateTask", args: { id: task.id, expectedTitle: task.title, done: true } }],
      "已完成",
    ]),
  );
  assert.equal(await reply(user), "已完成");
  assert.equal(store.list()[0].done, true);
});

test("未读取、虚构 ID、错标题、未知字段和空标题均不能修改清单", async (t) => {
  const store = await setup(t);
  const task = store.create("买牛奶");
  const original = store.list();
  const reply = createAgent(
    store,
    scripted([
      [{ name: "deleteTask", args: { id: task.id, expectedTitle: task.title } }],
      [{ name: "listTasks", args: {} }],
      [
        { name: "deleteTask", args: { id: "fake", expectedTitle: task.title } },
        { name: "deleteTask", args: { id: task.id, expectedTitle: "取快递" } },
        {
          name: "updateTask",
          args: { id: task.id, expectedTitle: task.title, done: true, extra: true },
        },
        { name: "createTask", args: { title: " " } },
        { name: "createTask", args: "{broken" },
        { name: "toString", args: {} },
      ],
      "请核实任务",
    ]),
  );
  await reply(user);
  assert.deepEqual(store.list(), original);
});

test("同一轮模型重复调用相同写操作只执行一次", async (t) => {
  const store = await setup(t);
  const action = { name: "createTask", args: { title: "取快递" } };
  await createAgent(store, scripted([[action, action], [action], "已记录"]))(user);
  assert.equal(store.list().length, 1);
});

test("写入后模型超时仍返回成功回执，防止用户误以为未执行", async (t) => {
  const store = await setup(t);
  const answer = await createAgent(
    store,
    scripted([[{ name: "createTask", args: { title: "洗衣服" } }], new Error("timeout")]),
  )(user);
  assert.match(answer, /已添加「洗衣服」/);
  assert.match(answer, /回复中断/);
  assert.equal(store.list().length, 1);
});

test("工具循环有上限且不会无休止调用", async (t) => {
  const store = await setup(t);
  let count = 0;
  const complete = scripted(Array.from({ length: 9 }, () => [{ name: "listTasks", args: {} }]));
  const answer = await createAgent(store, async (messages) => {
    count++;
    return complete(messages);
  })(user);
  assert.equal(count, 8);
  assert.match(answer, /操作上限/);
});

test("读取后任务被其他请求改名，旧标题无法删除它", async (t) => {
  const store = await setup(t);
  const task = store.create("买牛奶");
  const complete = scripted([
    [{ name: "listTasks", args: {} }],
    [{ name: "deleteTask", args: { id: task.id, expectedTitle: task.title } }],
    "任务已变化",
  ]);
  let round = 0;
  await createAgent(store, async (messages) => {
    if (++round === 2) store.update(task.id, { title: "买面包" });
    return complete(messages);
  })(user);
  assert.equal(store.list()[0].title, "买面包");
});
