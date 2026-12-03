import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { startChannelBridge } from "./channel-bridge.ts";
import { isReadOnlyTurn } from "./member-chat.ts";
import { CONSULT_TURN_NOTICE } from "./channel-protocol.ts";
import memberChat from "./member-chat.ts";
import {
	CHANNEL_MARKER_ENV,
	CHANNEL_PATH,
	CHANNEL_TOKEN_ENV,
	CHANNEL_TOKEN_HEADER,
	CHANNEL_TOOL_NAME,
	CHANNEL_URL_ENV,
	READONLY_MARKER,
} from "./channel-protocol.ts";

// ---------------------------------------------------------------------------
// 测试脚手架
// ---------------------------------------------------------------------------

function fakeExtensionApi() {
	const handlers = new Map<string, (event: any) => any>();
	const tools: any[] = [];
	return {
		tools,
		handlers,
		api: {
			on: (event: string, handler: (payload: any) => any) => {
				handlers.set(event, handler);
			},
			registerTool: (tool: any) => tools.push(tool),
		} as any,
	};
}

/** 只在本次调用期间覆盖环境变量，结束后原样还原（含「原本不存在」）。 */
async function withEnv(
	values: Record<string, string | undefined>,
	run: () => Promise<void> | void,
): Promise<void> {
	const saved = new Map<string, string | undefined>();
	for (const [key, value] of Object.entries(values)) {
		saved.set(key, process.env[key]);
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	try {
		await run();
	} finally {
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

interface CapturedRequest {
	token: string | undefined;
	method: string | undefined;
	path: string;
	payload: any;
}

/** 假扮 bridge：只认一个令牌，记录每个请求，回一句带 seq 的 text。 */
async function startFakeChannel(expectToken: string) {
	const captured: CapturedRequest[] = [];
	const server = createServer((request: IncomingMessage, response: ServerResponse) => {
		const chunks: Buffer[] = [];
		request.on("data", (chunk: Buffer) => chunks.push(chunk));
		request.on("end", () => {
			const header = request.headers[CHANNEL_TOKEN_HEADER];
			const token = Array.isArray(header) ? header[0] : header;
			const send = (status: number, body: unknown) => {
				const text = JSON.stringify(body);
				response.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
				response.end(text);
			};
			if (token !== expectToken) {
				send(401, { error: "Unknown or missing channel token." });
				return;
			}
			const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
			captured.push({
				token,
				method: request.method,
				path: (request.url ?? "").split("?")[0],
				payload,
			});
			if (payload.action === "post") send(200, { text: "已发言 #7" });
			else if (payload.action === "read") send(200, { text: "#6 coder-b → @reviewer: 契约变了" });
			else send(200, { text: "coder-a（你）\ncoder-b" });
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address() as AddressInfo;
	return {
		captured,
		url: `http://127.0.0.1:${address.port}${CHANNEL_PATH}`,
		async close() {
			await new Promise<void>((resolve) => {
				server.close(() => resolve());
				server.closeAllConnections();
			});
		},
	};
}

function singleTool(api: { tools: any[] }): any {
	assert.equal(api.tools.length, 1, "配好通道后只注册一个工具");
	return api.tools[0];
}

function resultText(result: any): string {
	return result.content.map((part: any) => part.text).join("");
}

// ---------------------------------------------------------------------------
// 注册条件、成员身份分节、只读回合拦截
// ---------------------------------------------------------------------------

test("member chat registers nothing without a channel and blocks mutations during a read-only consult turn", async () => {
	await withEnv({ [CHANNEL_URL_ENV]: undefined, [CHANNEL_TOKEN_ENV]: undefined }, () => {
		const idle = fakeExtensionApi();
		memberChat(idle.api);
		assert.equal(idle.tools.length, 0, "没有通道时不注册任何能力");
		assert.equal(idle.handlers.size, 0, "没有通道时也不挂任何钩子");
	});

	await withEnv(
		{ [CHANNEL_URL_ENV]: "http://127.0.0.1:1/channel", [CHANNEL_TOKEN_ENV]: "token", [CHANNEL_MARKER_ENV]: undefined },
		() => {
			const connected = fakeExtensionApi();
			memberChat(connected.api);
			const tool = singleTool(connected);
			assert.equal(tool.name, CHANNEL_TOOL_NAME);
			assert.equal(tool.name, "team_chat");
			const description: string = tool.description;
			assert.ok(description.length <= 240, `描述不超过 240 字符：${description.length}`);
			assert.ok(description.includes("群聊"), "描述要写成群聊语义");
			assert.ok(description.includes("@成员id"), "描述要说明 @ 才唤醒人");
			assert.ok(description.includes("交活只写进 <report>") && description.includes("必发的三种") && description.includes("已落盘的东西直接 read"));
			for (const removed of ["私信", "收件人", "replyTo", "inbox"]) {
				assert.ok(!description.includes(removed), `描述里不该再有一对一措辞：${removed}`);
			}

			const beforeAgentStart = connected.handlers.get("before_agent_start")!;
			const toolCall = connected.handlers.get("tool_call")!;
			const options: any = { appendSystemPrompt: "Team: t | Member: coder-a", sections: {} };
			beforeAgentStart({ type: "before_agent_start", prompt: "普通任务", systemPromptOptions: options });
			assert.equal(options.appendSystemPrompt, "", "成员身份块从 append 挪走");
			assert.equal(options.sections.member_identity, "Team: t | Member: coder-a");
			assert.equal(options.sections && Object.keys(options.sections).length, 1, "不改动其它分节");
			assert.equal(toolCall({ type: "tool_call", toolName: "write" }), undefined, "普通回合不拦截写入");

			beforeAgentStart({
				type: "before_agent_start",
				prompt: `${READONLY_MARKER} ${CONSULT_TURN_NOTICE}：只回答下面的问题。`,
			});
			assert.equal(toolCall({ type: "tool_call", toolName: "read" }), undefined, "只读回合放行 read");
			for (const toolName of ["bash", "edit", "write", "team_chat", "some_unknown_tool"]) {
				const block = toolCall({ type: "tool_call", toolName });
				assert.equal(block?.block, true, `${toolName} 必须在只读回合被拦截`);
				assert.match(block.reason, /只读回合/u);
				assert.match(block.reason, /Leader 咨询/u);
			}

			beforeAgentStart({ type: "before_agent_start", prompt: "普通任务" });
			assert.equal(toolCall({ type: "tool_call", toolName: "bash" }), undefined, "新回合重置只读状态");
			beforeAgentStart({ type: "before_agent_start", prompt: `${READONLY_MARKER}\n只回答` });
			connected.handlers.get("agent_settled")!({});
			assert.equal(toolCall({ type: "tool_call", toolName: "bash" }), undefined, "settle 之后恢复可写");
		},
	);
});

// ---------------------------------------------------------------------------
// 只读回合判定
// ---------------------------------------------------------------------------

test("isReadOnlyTurn only trusts the harness turn header, never a quoted marker", () => {
	const marker = READONLY_MARKER;
	// 正例
	assert.equal(isReadOnlyTurn(`${marker}\n只回答`, marker), true, "标记单独成行");
	assert.equal(isReadOnlyTurn(`${marker} ${CONSULT_TURN_NOTICE}：只回答下面的问题。`, marker), true);
	assert.equal(isReadOnlyTurn(`\n\n  ${marker}  \n只回答`, marker), true, "首行前有空行也算");
	assert.equal(
		isReadOnlyTurn(
			`${marker} ${CONSULT_TURN_NOTICE}：只回答下面的问题。不要修改文件、不要运行 bash、不要发送消息、不要输出报告信封。\n\nConsult c-1: 为什么失败`,
			marker,
		),
		true,
		"runtime 拼的咨询回合头",
	);
	assert.equal(isReadOnlyTurn(`${marker}\r\n只回答`, marker), true, "CRLF 也算单独成行");

	// 反例
	assert.equal(isReadOnlyTurn("普通任务\n" + marker, marker), false, "正文里的标记不算");
	assert.equal(isReadOnlyTurn(`${marker} 这里引用标记但后面跟别的文字`, marker), false);
	assert.equal(isReadOnlyTurn(`${marker} 本轮是只读的同伴通信回合：只回答`, marker), false, "旧的一对一回合头不再生效");
	assert.equal(isReadOnlyTurn(`> ${marker}\n只回答`, marker), false, "引用块里的标记不算");
	assert.equal(isReadOnlyTurn(`${marker}${CONSULT_TURN_NOTICE}`, marker), false, "标记与说明之间必须有空格");
	assert.equal(isReadOnlyTurn("", marker), false);
	assert.equal(isReadOnlyTurn("   \n\t\n", marker), false);
	assert.equal(isReadOnlyTurn(`${marker}\n只回答`, ""), false, "没有标记时不判定为只读回合");
});

// ---------------------------------------------------------------------------
// 工具对 bridge 的请求形状
// ---------------------------------------------------------------------------

test("team_chat posts read/members payloads to the channel and hands back the reply text", async () => {
	const server = await startFakeChannel("channel-token");
	try {
		await withEnv(
			{ [CHANNEL_URL_ENV]: server.url, [CHANNEL_TOKEN_ENV]: "channel-token", [CHANNEL_MARKER_ENV]: undefined },
			async () => {
				const api = fakeExtensionApi();
				memberChat(api.api);
				const tool = singleTool(api);

				const posted = await tool.execute("call-1", { action: "post", text: "契约变了，@coder-b 起回调" }, undefined);
				assert.equal(resultText(posted), "已发言 #7", "返回的 text 原样交给模型");
				assert.deepEqual(server.captured.at(-1)!.payload, {
					action: "post",
					text: "契约变了，@coder-b 起回调",
				});
				assert.equal(server.captured.at(-1)!.token, "channel-token", "带上成员令牌");
				assert.equal(server.captured.at(-1)!.method, "POST");
				assert.equal(server.captured.at(-1)!.path, CHANNEL_PATH);

				const read = await tool.execute("call-2", { action: "read", since: 3, limit: 5 }, undefined);
				assert.equal(resultText(read), "#6 coder-b → @reviewer: 契约变了");
				assert.deepEqual(server.captured.at(-1)!.payload, { action: "read", since: 3, limit: 5 });

				const readDefault = await tool.execute("call-3", { action: "read" }, undefined);
				assert.equal(resultText(readDefault).length > 0, true);
				assert.deepEqual(server.captured.at(-1)!.payload, { action: "read" }, "没给的游标不凭空造字段");

				const members = await tool.execute("call-4", { action: "members" }, undefined);
				assert.equal(resultText(members), "coder-a（你）\ncoder-b");
				assert.deepEqual(server.captured.at(-1)!.payload, { action: "members" });

				assert.equal(server.captured.length, 4);
			},
		);
	} finally {
		await server.close();
	}
});

test("team_chat surfaces a bridge rejection as a thrown error", async () => {
	const server = await startFakeChannel("the-real-token");
	try {
		await withEnv(
			{ [CHANNEL_URL_ENV]: server.url, [CHANNEL_TOKEN_ENV]: "stale-token", [CHANNEL_MARKER_ENV]: undefined },
			async () => {
				const api = fakeExtensionApi();
				memberChat(api.api);
				const tool = singleTool(api);
				await assert.rejects(tool.execute("call-1", { action: "post", text: "还有人在吗" }, undefined), /Unknown or missing channel token/u);
				assert.equal(server.captured.length, 0, "被拒的请求不落到板上");
			},
		);
	} finally {
		await server.close();
	}
});

test("team_chat works against the real loopback bridge", async () => {
	const seen: Array<{ identity: { team: string; member: string }; payload: Record<string, unknown> }> = [];
	const bridge = await startChannelBridge(async (identity, payload) => {
		seen.push({ identity, payload });
		return { status: 200, body: { text: `#1 ${identity.member}: ${String(payload.text ?? "")}` } };
	});
	try {
		const token = bridge.issue("t-1", "coder-a");
		await withEnv(
			{ [CHANNEL_URL_ENV]: bridge.url, [CHANNEL_TOKEN_ENV]: token, [CHANNEL_MARKER_ENV]: undefined },
			async () => {
				const api = fakeExtensionApi();
				memberChat(api.api);
				const tool = singleTool(api);
				const result = await tool.execute("call-1", { action: "post", text: "接口定好了 @reviewer" }, undefined);
				assert.equal(resultText(result), "#1 coder-a: 接口定好了 @reviewer");
			},
		);
		assert.deepEqual(seen, [
			{ identity: { team: "t-1", member: "coder-a" }, payload: { action: "post", text: "接口定好了 @reviewer" } },
		]);
	} finally {
		await bridge.close();
	}
});
