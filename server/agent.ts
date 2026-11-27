import type OpenAI from "openai";
import { z } from "zod";
import type { ChatMessage } from "../shared/chat.ts";
import { systemPrompt } from "./agent-prompt.ts";
import { getModelClient, model } from "./model.ts";
import type { TaskStore } from "./task-store.ts";

type ModelMessage = OpenAI.Chat.Completions.ChatCompletionMessageParam;
type ModelAnswer = OpenAI.Chat.Completions.ChatCompletionMessage;
export type Complete = (messages: ModelMessage[]) => Promise<ModelAnswer>;

const title = z.string().trim().min(1).max(200);
const schemas = {
  listTasks: z.strictObject({}),
  createTask: z.strictObject({ title }),
  updateTask: z
    .strictObject({
      id: z.string().min(1),
      expectedTitle: title,
      title: title.optional(),
      done: z.boolean().optional(),
    })
    .refine((input) => input.title !== undefined || input.done !== undefined),
  deleteTask: z.strictObject({ id: z.string().min(1), expectedTitle: title }),
};
const descriptions = {
  listTasks: "读取最新清单，包括已完成任务。修改或删除前必须调用。",
  createTask: "记录一条未完成待办，不提供定时通知。",
  updateTask: "修改明确选中的任务：完成、恢复未完成或重命名。歧义时先追问。",
  deleteTask: "删除明确选中的任务。多个合理候选时先追问，不得猜测 ID。",
};
export const tools: OpenAI.Chat.Completions.ChatCompletionTool[] = Object.entries(schemas).map(
  ([name, schema]) => ({
    type: "function",
    function: {
      name,
      description: descriptions[name as keyof typeof descriptions],
      parameters: z.toJSONSchema(schema, { unrepresentable: "any" }),
    },
  }),
);

async function complete(messages: ModelMessage[]): Promise<ModelAnswer> {
  const body = {
    model,
    messages,
    tools,
    temperature: 0,
    max_tokens: 1800,
    // 非思考模式无需在工具回传时保存 reasoning_content。
    thinking: { type: "disabled" },
  };
  const response = await getModelClient().chat.completions.create(body);
  const choice = response.choices[0];
  if (!choice || choice.finish_reason === "length") throw new Error("模型回复不完整");
  return choice.message;
}

export function createAgent(tasks: TaskStore, request: Complete = complete) {
  return async function reply(history: ChatMessage[]): Promise<string> {
    // 没有展示过列表时，序号没有可靠参照；不能由模型临时读取数据库后自行套用。
    const latest = history.at(-1)?.content ?? "";
    if (
      !history.some((message) => message.role === "assistant") &&
      /第[一二三四五六七八九十百\d]+(?:个|条|项)|前一个|后一个/.test(latest)
    ) {
      return "你指的是哪条任务？当前对话还没有展示过清单，请先说‘看看清单’，或告诉我具体任务名称。";
    }
    const messages: ModelMessage[] = [{ role: "system", content: systemPrompt }, ...history];
    const seen = new Map<string, string>();
    const receipts: string[] = [];
    const observed = new Map<string, string>();
    let count = 0;

    function execute(name: string, raw: string): string {
      try {
        if (!Object.hasOwn(schemas, name)) return JSON.stringify({ error: "工具不存在" });
        const input = schemas[name as keyof typeof schemas].safeParse(JSON.parse(raw));
        if (!input.success)
          return JSON.stringify({
            error: "参数不合法：标题须为1至200字；更新须包含 title 或 done。",
          });
        const args = input.data;
        if (name === "listTasks") {
          const list = tasks.list();
          observed.clear();
          for (const task of list) observed.set(task.id, task.title);
          return JSON.stringify({ tasks: list });
        }
        const key = name + JSON.stringify(args);
        if (seen.has(key)) return seen.get(key)!;
        let result: unknown;
        let receipt: string;
        if (name === "createTask" && "title" in args && args.title) {
          result = tasks.create(args.title);
          receipt = `已添加「${args.title}」。`;
        } else if ("id" in args) {
          const current = tasks.list().find((task) => task.id === args.id);
          if (
            !current ||
            observed.get(args.id) !== args.expectedTitle ||
            current.title !== args.expectedTitle
          ) {
            return JSON.stringify({
              error: "任务不存在、已变更或尚未读取，请重新 listTasks 并核实目标。",
            });
          }
          if (name === "deleteTask") {
            if (!tasks.remove(args.id)) return JSON.stringify({ error: "任务已不存在" });
            result = { deleted: current };
            receipt = `已删除「${current.title}」。`;
          } else {
            const changes = {
              ...("title" in args && args.title !== undefined ? { title: args.title } : {}),
              ...("done" in args && args.done !== undefined ? { done: args.done } : {}),
            };
            result = tasks.update(args.id, changes);
            if (!result) return JSON.stringify({ error: "任务已不存在" });
            receipt = `已更新「${current.title}」：${JSON.stringify(changes)}。`;
          }
        } else return JSON.stringify({ error: "参数与工具不匹配" });
        receipts.push(receipt);
        const output = JSON.stringify({ ok: true, result });
        seen.set(key, output);
        return output;
      } catch {
        return JSON.stringify({ error: "操作未能确认成功，请查询清单核实，不要盲目重试。" });
      }
    }

    try {
      for (let round = 0; round < 8; round++) {
        const answer = await request(messages);
        if (!answer.tool_calls?.length) {
          if (answer.content?.trim()) return answer.content.trim();
          throw new Error("模型返回空内容");
        }
        if (count + answer.tool_calls.length > 20) break;
        messages.push(answer);
        for (const call of answer.tool_calls) {
          count++;
          const content =
            call.type === "function"
              ? execute(call.function.name, call.function.arguments)
              : JSON.stringify({ error: "不支持该工具类型" });
          messages.push({ role: "tool", tool_call_id: call.id, content });
        }
      }
      return [...receipts, "本轮已达到操作上限，请查看清单确认当前状态，再继续。"].join("\n");
    } catch {
      const reason =
        !process.env.DEEPSEEK_API_KEY && request === complete
          ? "请在本地 .env 中设置 DEEPSEEK_API_KEY 后重启服务。"
          : "模型暂时无法回复，请稍后重试。";
      return receipts.length
        ? `${receipts.join("\n")}\n后续回复中断。以上操作已成功，请先查看清单，避免重复添加。`
        : reason;
    }
  };
}
