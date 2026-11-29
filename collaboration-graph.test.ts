// 原生图面确定性检查：复用原办公室检查的假 DOM/时钟思路，无依赖、无真实模型。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const SOURCE = readFileSync(new URL("./collaboration-graph.js", import.meta.url), "utf8");
class Element {
	children: Element[] = [];
	parentNode?: Element;
	className = "";
	/* 与真 DOM 一致：textContent = 自身文本 + 子节点文本。动作行会把工具名放进子 span，
	 * 裸字段会让父节点的 textContent 只剩前半句，所以这里必须是访问器。 */
	private text = "";
	get textContent() { return this.text + this.children.map((child) => child.textContent).join(""); }
	set textContent(value: string) { this.text = String(value); for (const child of [...this.children]) child.remove(); }
	dataset: Record<string, string> = {};
	style: Record<string, string> = {};
	attributes = new Map<string, string>();
	listeners = new Map<string, () => void>();
	clientWidth = 1200;
	writes = 0;
	// node 的 strip-only 类型擦除不支持参数属性（constructor(readonly tag)），所以显式赋值。
	tag: string;
	ownerDocument: any;
	constructor(tag: string, ownerDocument: any) {
		this.tag = tag;
		this.ownerDocument = ownerDocument;
	}
	get firstChild() { return this.children[0]; }
	appendChild(child: Element) { child.remove(); child.parentNode = this; this.children.push(child); return child; }
	insertBefore(child: Element, before?: Element) { child.remove(); child.parentNode = this; const at = this.children.indexOf(before!); this.children.splice(at < 0 ? 0 : at, 0, child); }
	remove() { if (this.parentNode) { const p = this.parentNode; p.children.splice(p.children.indexOf(this), 1); this.parentNode = undefined; } }
	setAttribute(key: string, value: string) { this.writes++; this.attributes.set(key, value); if (key === "class") this.className = value; }
	getAttribute(key: string) { return this.attributes.get(key); }
	addEventListener(type: string, callback: () => void) { this.listeners.set(type, callback); }
	click() { this.listeners.get("click")?.(); }
	querySelectorAll(selector: string): Element[] { const found: Element[] = []; for (const child of this.children) { if (child.className.split(" ").includes(selector.slice(1))) found.push(child); found.push(...child.querySelectorAll(selector)); } return found; }
}
function fixture() {
	let time = 1000, seq = 0, disconnected = 0;
	const timers = new Map<number, { at: number; run: () => void }>(), frames = new Map<number, () => void>();
	const mediaListeners = new Set<(event: any) => void>();
	let resizeCallback: (() => void) | null = null;
	const doc: any = { createElement: (tag: string) => new Element(tag, doc), createElementNS: (_: string, tag: string) => new Element(tag, doc) };
	const window: any = { document: doc, requestAnimationFrame: (run: () => void) => { frames.set(++seq, run); return seq; }, cancelAnimationFrame: (id: number) => frames.delete(id), setTimeout: (run: () => void, ms: number) => { timers.set(++seq, { at: time + ms, run }); return seq; }, clearTimeout: (id: number) => timers.delete(id), matchMedia: () => ({ matches: false, addEventListener: (_: string, run: (event: any) => void) => mediaListeners.add(run), removeEventListener: (_: string, run: (event: any) => void) => mediaListeners.delete(run) }), ResizeObserver: class { constructor(run: () => void) { resizeCallback = run; } observe() {} disconnect() { disconnected++; } } };
	runInNewContext(SOURCE, { window });
	const root = new Element("main", doc), selections: string[] = [];
	const graph = window.CollaborationGraph.create(root, { now: () => time, onSelect: (key: string) => selections.push(key), nonce: "safe-nonce" });
	const members = ["a", "b", "c"].map((id) => ({ key: `t\u0000${id}`, team: "t", id, role: "角色", status: "RUNNING", activities: [{ label: "思考中", detail: "不可显示的正文" }] }));
	graph.update(members);
	const flows = () => root.querySelectorAll(".cg-flow");
	/* 容器变宽/变窄：真实浏览器走 ResizeObserver，这里手动激同一个回调。
	 * 缩放按滚动区的内容宽算，假 DOM 里两处同步成同一个容器宽。 */
	const scrollBox = root.querySelectorAll(".cg-scroll")[0];
	const resize = (width: number) => { root.clientWidth = width; scrollBox.clientWidth = width; resizeCallback?.(); };
	return {
		root, graph, members, selections, timers, frames, mediaListeners, flows, window,
		get disconnected() { return disconnected; },
		get shell() { return root.children[0]; },
		resize,
		canvas: () => root.querySelectorAll(".cg-canvas")[0],
		frame: () => root.querySelectorAll(".cg-frame")[0],
		advance(ms: number) { time += ms; const callbacks = [...frames.values()]; frames.clear(); callbacks.forEach((run) => run()); for (const [id, timer] of [...timers]) if (timer.at <= time) { timers.delete(id); timer.run(); } },
		message(overrides: any = {}) { return { id: `m${++seq}`, from: "t\u0000a", to: "t\u0000b", kind: "question", status: "DELIVERED", at: time, ...overrides }; },
	};
}

test("keyed nodes stay stable during streamed updates; click selection is keyboard-compatible", () => {
	const f = fixture(), first = f.root.querySelectorAll(".cg-node")[1];
	const bases = f.root.querySelectorAll(".cg-ribbon"), counts = bases.map((n) => n.writes);
	for (let i = 0; i < 500; i++) f.graph.update(f.members, null);
	assert.equal(f.root.querySelectorAll(".cg-node")[1], first);
	assert.deepEqual(bases.map((n) => n.writes), counts.map((n) => n));
	assert.equal(first.tag, "button"); first.click(); assert.deepEqual(f.selections, ["t\u0000a"]);
	assert.equal(first.getAttribute("aria-pressed"), "true");
	f.graph.setSelected(null); assert.equal(first.getAttribute("aria-pressed"), "false"); f.graph.destroy();
});

test("leader status remains unknown until an actual independent state arrives", () => {
	const f = fixture();
	assert.equal(f.root.querySelectorAll(".cg-name")[0].textContent, "Leader");
	assert.equal(f.root.querySelectorAll(".cg-badge")[0].textContent, "未获取");
	f.graph.setLeaderState({ status: "IDLE", tools: [] });
	assert.equal(f.root.querySelectorAll(".cg-badge")[0].textContent, "空闲");
	f.graph.setConnected(false); assert.equal(f.root.querySelectorAll(".cg-badge")[0].textContent, "未获取"); f.graph.destroy();
});

test("actions contain whitelisted phases/tool names, never task or thought bodies", () => {
	const f = fixture();
	assert.equal(f.root.querySelectorAll(".cg-action")[1].textContent, "思考中");
	f.members[0].activities = [{ label: "任务已接收", detail: "secret task body" }]; f.graph.update(f.members);
	assert.equal(f.root.querySelectorAll(".cg-action")[1].textContent, "等待阶段事件");
	f.graph.update([{ ...f.members[0], status: "IDLE", communication: { active: true, status: "RUNNING", label: "执行工具", detail: "read" } }]);
	assert.equal(f.root.querySelectorAll(".cg-action")[1].textContent, "回答同伴 · 执行工具 · read");
	/* 动作分两级：阶段留正文，工具名收进更小更淡的 span；两者拼回的字面量与原串一致。 */
	assert.deepEqual(f.root.querySelectorAll(".cg-action")[1].children.map((child) => child.className), ["cg-action-tool"], "工具名单独放进 .cg-action-tool");
	assert.equal(f.root.querySelectorAll(".cg-action-tool")[0].textContent, " · read", "span 只带分隔符与工具名");
	assert.match(SOURCE, /\.cg-action-tool \{[^}]*font-size:11px/u, "工具名比动作小一级");
	assert.match(SOURCE, /\.cg-action-tool \{[^}]*opacity:\.72/u, "工具名比动作淡一级");
	assert.equal(f.root.querySelectorAll(".cg-badge")[1].textContent, "运行中");
	f.graph.update([{ ...f.members[0], status: "IDLE" }]); assert.equal(f.root.querySelectorAll(".cg-action")[1].textContent, "当前无活动任务"); f.graph.destroy();
});

const pulsers = (f: ReturnType<typeof fixture>) => f.flows().filter((n: Element) => n.dataset.burst === "true");

test("delivery pulses are finite, deduplicated, bounded, and not triggered by queued/failed data", () => {
	const f = fixture(), m = f.message();
	f.graph.communication(m); f.graph.communication(m);
	assert.equal(pulsers(f).length, 1);
	assert.equal(f.frames.size, 0, "涌动只用 CSS，不占逐帧");
	// 同一关系重复投递不堆元素；跨关系并发仍有上限。
	for (let i = 0; i < 60; i++) f.graph.communication(f.message());
	assert.ok(pulsers(f).length <= 8, `pulsing edges stay bounded: ${pulsers(f).length}`);
	const keys = ["t\u0000a", "t\u0000b", "t\u0000c", "@leader"];
	for (const from of keys) for (const to of keys) if (from !== to) f.graph.communication(f.message({ from, to }));
	assert.ok(pulsers(f).length <= 8, `cross-relation bursts stay bounded: ${pulsers(f).length}`);
	f.advance(2200); assert.equal(pulsers(f).length, 0);
	f.graph.communication(f.message({ status: "QUEUED" })); f.graph.communication(f.message({ status: "FAILED" }));
	assert.equal(pulsers(f).length, 0); f.graph.destroy();
});

test("queued to delivered transitions animate once, history refresh never replays", () => {
	const f = fixture(), m = f.message({ status: "QUEUED" });
	f.graph.communication(m); assert.equal(pulsers(f).length, 0);
	f.graph.communication({ ...m, status: "DELIVERED" }); assert.equal(pulsers(f).length, 1);
	f.graph.restoreCommunications([{ ...m, status: "DELIVERED" }]); assert.equal(pulsers(f).length, 0);
	f.graph.communication({ ...m, status: "DELIVERED" }); assert.equal(pulsers(f).length, 0);
	f.graph.removeCommunications([m.id]); assert.equal(f.root.querySelectorAll(".cg-edge").length, 0); f.graph.destroy();
});

test("hidden, disconnected, and reduced-motion events do not replay on return", () => {
	for (const setter of ["setVisible", "setConnected", "setReducedMotion"]) {
		const f = fixture(); f.graph.communication(f.message());
		f.graph[setter](setter === "setReducedMotion"); assert.equal(pulsers(f).length, 0);
		const missed = f.message(); f.graph.communication(missed);
		f.graph[setter](setter !== "setReducedMotion"); f.graph.communication(missed);
		assert.equal(pulsers(f).length, 0); f.graph.destroy();
	}
});

test("running members carry a flowing base line; idle and reduced-motion stop it", () => {
	const f = fixture(), flowFor = (key: string) => f.flows().find((n: Element) => n.dataset.key === key)!;
	assert.equal(flowFor("t\u0000a").dataset.active, "true");
	assert.equal(f.shell.dataset.motion, "on");
	f.graph.update([{ ...f.members[0], status: "IDLE" }, f.members[1], f.members[2]]);
	assert.equal(flowFor("t\u0000a").dataset.active, undefined);
	f.graph.update([{ ...f.members[0], status: "IDLE", communication: { active: true, status: "RUNNING" } }, f.members[1], f.members[2]]);
	assert.equal(flowFor("t\u0000a").dataset.active, "true", "只读回答也算活动");
	f.graph.setReducedMotion(true); assert.equal(f.shell.dataset.motion, "off");
	f.graph.setConnected(false); assert.equal(f.shell.dataset.motion, "off");
	f.graph.destroy();
});

test("parallel active members ride separate lanes on one shared beat", () => {
	const f = fixture(), flowFor = (key: string) => f.flows().find((n: Element) => n.dataset.key === key)!;
	const active = ["t\u0000a", "t\u0000b", "t\u0000c"].map(flowFor);
	const paths = new Set(active.map((flow) => flow.getAttribute("d")));
	assert.equal(paths.size, 3, "并行的三条同轴导轨各有独立起止锚点，不重叠");
	const delay = active.map((flow) => flow.style.animationDelay);
	assert.ok(delay.every((value) => value === delay[0]), `同一节拍：${delay.join(",")}`);
	assert.match(delay[0]!, /^-\d+ms$/u);
	for (const flow of f.flows()) assert.equal(flow.getAttribute("pathLength"), undefined, "涌动按固定空间周期，不再按路径百分比");
	// 车道稳定：状态不变时反复更新不重算路径，成员卡不会抖动。
	const writes = active.map((flow) => flow.writes);
	for (let i = 0; i < 50; i++) f.graph.update(f.members);
	assert.deepEqual(active.map((flow) => flow.writes), writes);
	f.graph.destroy();
});

test("leader carries live counts and stays the only dark surface", () => {
	const f = fixture(), stats = f.root.querySelectorAll(".cg-stat");
	assert.equal(stats.length, 3);
	assert.equal(stats[0].children[0].textContent, "3", "成员数来自真实节点");
	assert.equal(stats[1].children[0].textContent, "3", "进行中数来自真实状态");
	f.graph.communication(f.message({ status: "QUEUED" }));
	assert.equal(f.root.querySelectorAll(".cg-stat")[2].children[0].textContent, "1", "排队数来自真实投递");
	f.graph.destroy();
});

test("every running member keeps its pulse even when an edge carries a queued message", () => {
	const f = fixture(), key = (id: string) => `t\u0000${id}`;
	f.graph.communication(f.message({ from: "@leader", to: key("a"), kind: "dispatch", status: "QUEUED" }), false);
	const active = [...f.root.querySelectorAll(".cg-flow")].filter((node: Element) => node.dataset.active === "true").map((node: Element) => node.dataset.key);
	assert.deepEqual(active.sort(), [key("a"), key("b"), key("c")].sort(), "并发成员都保持涌动，排队状态只让归属丝带让位");
	f.graph.destroy();
});

test("accepted dispatches stay equally live until selection; unrelated parallel work dims without muting", () => {
	const f = fixture();
	const [a, b, c] = f.members.map((member) => member.key);
	const roster = [f.members[0], f.members[1], { ...f.members[2], status: "IDLE" }];
	f.graph.update(roster, null);
	for (const to of [a, b, c]) f.graph.communication(f.message({ from: "@leader", to, kind: "dispatch", status: "ACCEPTED" }));
	const waves = f.flows().filter((n) => n.dataset.key);
	assert.deepEqual(waves.filter((n) => n.dataset.active).map((n) => n.dataset.key), [a, b]);
	assert.deepEqual(f.root.querySelectorAll(".cg-edge-label").map((n) => n.textContent), Array(3).fill("派发 · 已接受"));
	const layers = [waves, f.flows().filter((n) => !n.dataset.key), ...[".cg-ribbon", ".cg-edge", ".cg-arrow", ".cg-edge-label"].map((selector) => f.root.querySelectorAll(selector))];
	for (const layer of layers) {
		assert.equal(layer.length, 3);
		assert.deepEqual(layer.map((n) => [n.dataset.muted, n.dataset.secondary]), Array(3).fill([undefined, undefined]));
	}
	f.graph.update(roster, a);
	for (const layer of layers) {
		assert.deepEqual(layer.map((n) => [n.dataset.muted, n.dataset.secondary]), [[undefined, undefined], [undefined, "true"], ["true", undefined]]);
	}
	assert.equal(waves[1].dataset.active, "true");
	assert.deepEqual(f.root.querySelectorAll(".cg-node").slice(1).map((n) => n.getAttribute("aria-pressed")), ["true", "false", "false"]);
	f.graph.destroy();
});

test("parallel members leave the leader card at separate junction points", () => {
	const f = fixture();
	const start = (id: string) => {
		const edge = [...f.root.querySelectorAll(".cg-ribbon")].find((node: Element) => String(node.getAttribute("d")).startsWith("M") && node.dataset.key?.endsWith(id));
		assert.ok(edge, `找不到 ${id} 的归属线`);
		return Number(String(edge.getAttribute("d")).split(/[ ,]/u)[1]);
	};
	const a = start("a"), b = start("b");
	assert.notEqual(a, b, "两名并行成员在主 Agent 卡上各有交点");
	assert.ok(Math.abs(a - b) > 10, "交点间距足够看出两条线分开");
	f.graph.destroy();
});

test("leader-member curves stay coaxial for one-way dispatch, tangent-horizontal through trunk corridor, and split +/-5px only on round-trip", () => {
	const f = fixture(), key = (id: string) => `t\u0000${id}`;
	const parseCubic = (d: string) => {
		const m = /^M([-\d.]+) ([-\d.]+) C([-\d.]+) ([-\d.]+) ([-\d.]+) ([-\d.]+) ([-\d.]+) ([-\d.]+)$/u.exec(d);
		assert.ok(m, `期望标准单段三次贝塞尔路径: ${d}`);
		return m.slice(1).map(Number);
	};
	// 单向派发：.cg-edge 与 .cg-ribbon、.cg-flow、.cg-flow-glow、.cg-flow-head 完全同轴同曲线，且起止控制点保持水平切线（c1y === sy, c2y === ey）
	f.graph.communication(f.message({ from: "@leader", to: key("a"), kind: "dispatch", status: "ACCEPTED" }), false);
	const ribbonA = f.root.querySelectorAll(".cg-ribbon").find((n) => n.dataset.key === key("a"))!;
	const flowA = f.root.querySelectorAll(".cg-flow").find((n) => n.dataset.key === key("a"))!;
	const glowA = f.root.querySelectorAll(".cg-flow-glow").find((n) => n.dataset.key === key("a"))!;
	const headA = f.root.querySelectorAll(".cg-flow-head").find((n) => n.dataset.key === key("a"))!;
	const portsA = f.root.querySelectorAll(".cg-port").filter((n) => n.dataset.key === key("a"));
	const edgeOut = f.root.querySelectorAll(".cg-edge")[0];
	assert.equal(edgeOut.getAttribute("d"), ribbonA.getAttribute("d"), "单向派发关系线与归属底轨完全共轨");
	assert.equal(flowA.getAttribute("d"), ribbonA.getAttribute("d"), "活动流光与归属底轨完全共轨");
	assert.equal(glowA.getAttribute("d"), ribbonA.getAttribute("d"), "柔光微晕层与归属底轨完全共轨");
	assert.equal(headA.getAttribute("d"), ribbonA.getAttribute("d"), "头脉冲粒子层与归属底轨完全共轨");
	assert.equal(portsA.length, 2, "每条主从同轴导轨拥有起止两个端点锚点");
	const [sx, sy, c1x, c1y, c2x, c2y, ex, ey] = parseCubic(String(edgeOut.getAttribute("d")));
	assert.equal(Number(portsA[0].getAttribute("cx")), sx);
	assert.equal(Number(portsA[0].getAttribute("cy")), sy);
	assert.equal(Number(portsA[1].getAttribute("cx")), ex);
	assert.equal(Number(portsA[1].getAttribute("cy")), ey);
	assert.equal(c1y, sy, "起点控制点 y 与起点 y 齐平，保证水平切线出卡");
	assert.equal(c2y, ey, "终点控制点 y 与终点 y 齐平，保证水平切线入卡");
	assert.ok(c1x > sx && c1x < ex && c2x > sx && c2x < ex, "S 型曲线控制点落在水平跨度内");
	// 控制点以各成员对应的 trunk 走廊为中心对称张开，不同 laneShift 的并行成员经过不同走廊 x
	const ribbonC = f.root.querySelectorAll(".cg-ribbon").find((n) => n.dataset.key === key("c"))!;
	const cNums = parseCubic(String(ribbonC.getAttribute("d")));
	assert.notEqual((c1x + c2x) / 2, (cNums[2] + cNums[4]) / 2, "不同车道的成员曲线以各自 trunkX 走廊为中心错开");
	// 齐平/单成员场景（dy === 0）：路径不得退化成水平直线，必须具备可见的 y 拱弧偏移
	const ribbonMid = f.root.querySelectorAll(".cg-ribbon").find((n) => n.dataset.key === key("b"))!;
	const midNums = parseCubic(String(ribbonMid.getAttribute("d")));
	assert.equal(midNums[1], midNums[7], "3 成员时的中间成员起止 y 齐平（dy === 0）");
	assert.ok(Math.abs(midNums[3] - midNums[1]) >= 10, "dy === 0 时控制点 y 仍有可测的拱弧偏移，不再退化成水平直线");
	assert.ok(Math.abs(midNums[5] - midNums[7]) >= 10, "dy === 0 时双控制点共同形成柔和拱弧");
	// 同成员同时存在回报反向边：两条边才做 ±5px 平行分轨，防止箭头对撞
	f.graph.communication(f.message({ from: key("a"), to: "@leader", kind: "report", status: "DELIVERED" }), false);
	const edges = f.root.querySelectorAll(".cg-edge");
	assert.equal(edges.length, 2);
	const outNums = parseCubic(String(edges[0].getAttribute("d")));
	const backNums = parseCubic(String(edges[1].getAttribute("d")));
	assert.equal(outNums[1], sy - 5, "双向时主→从微移 -5px");
	assert.equal(backNums[7], sy + 5, "双向时从→主在主卡端微移 +5px");
	assert.equal(outNums[7], ey - 5, "双向时主→从在成员端微移 -5px");
	assert.equal(backNums[1], ey + 5, "双向时从→主在成员端微移 +5px");
	assert.ok(Math.abs(((outNums[2] + outNums[4]) / 2) - ((backNums[2] + backNums[4]) / 2)) < 0.02, "往返双轨共享同一成员的 trunk 走廊 x，呈平行双轨");
	f.graph.destroy();
});

test("platinum glow filter uses userSpaceOnUse across full canvas so single-member horizontal curves never clip", () => {
	const f = fixture();
	const findById = (node: Element, id: string): Element | null => {
		if (node.getAttribute("id") === id) return node;
		for (const child of node.children) {
			const hit = findById(child, id);
			if (hit) return hit;
		}
		return null;
	};
	const filter = findById(f.root, "cg-platinum-glow");
	assert.ok(filter, "应存在 #cg-platinum-glow 柔光滤镜");
	assert.equal(filter.getAttribute("filterUnits"), "userSpaceOnUse", "必须显式使用 userSpaceOnUse 避免水平路径被裁为空图");
	const checkFilterBounds = () => {
		const canvasWVal = parseFloat(f.canvas().style.width);
		const canvasHVal = parseFloat(f.canvas().style.height);
		assert.equal(filter.getAttribute("x"), "-24");
		assert.equal(filter.getAttribute("y"), "-24");
		assert.equal(Number(filter.getAttribute("width")), canvasWVal + 48, "滤镜宽覆盖整张画布与外扩边距");
		assert.equal(Number(filter.getAttribute("height")), canvasHVal + 48, "滤镜高覆盖整张画布与外扩边距");
	};
	checkFilterBounds();
	// 1 名成员场景：主卡与单成员水平居中齐平（sy === ey，包围盒 height === 0），三层流光与端点锚点均正确挂接
	f.graph.update([f.members[0]]);
	checkFilterBounds();
	const singleKey = f.members[0].key;
	const ribbon = f.root.querySelectorAll(".cg-ribbon").find((n) => n.dataset.key === singleKey)!;
	const flow = f.root.querySelectorAll(".cg-flow").find((n) => n.dataset.key === singleKey)!;
	const glow = f.root.querySelectorAll(".cg-flow-glow").find((n) => n.dataset.key === singleKey)!;
	const head = f.root.querySelectorAll(".cg-flow-head").find((n) => n.dataset.key === singleKey)!;
	const ports = f.root.querySelectorAll(".cg-port").filter((n) => n.dataset.key === singleKey);
	assert.ok(ribbon && flow && glow && head, "1 名成员场景下主轨与三层流光节点均存在");
	assert.equal(glow.getAttribute("d"), ribbon.getAttribute("d"));
	assert.equal(head.getAttribute("d"), ribbon.getAttribute("d"));
	assert.equal(glow.dataset.active, "true");
	assert.equal(head.dataset.active, "true");
	assert.equal(ports.length, 2, "1 名成员场景下起止锚点完整挂接");
	assert.equal(ports[0].getAttribute("cy"), ports[1].getAttribute("cy"), "1 名成员水平路径起终点 y 一致（height === 0）");
	f.graph.destroy();
});

test("stopped seats stay hidden until the member is dispatched again", () => {
	const f = fixture(), nodeCount = () => f.root.querySelectorAll(".cg-node").length;
	const before = nodeCount();
	assert.equal(before, 4, "主 Agent + 3 名成员");
	f.graph.update([{ ...f.members[0], status: "STOPPED" }, f.members[1], f.members[2]]);
	assert.equal(nodeCount(), before - 1, "停止的席位不再画在图上");
	assert.equal(f.root.querySelectorAll(".cg-hidden")[0].textContent, "已隐藏 1 位已停止成员");
	assert.equal(f.root.querySelectorAll(".cg-stat")[0].children[0].textContent, "3", "成员计数仍按名册口径");
	f.graph.update(f.members);
	assert.equal(nodeCount(), before, "重新派发后自动回来");
	assert.equal(f.root.querySelectorAll(".cg-hidden")[0].textContent, "");
	f.graph.destroy();
});

test("peer traffic keeps both directions, separate arcs, and non-overlapping labels", () => {
	const f = fixture(), key = (id: string) => `t\u0000${id}`;
	f.graph.communication(f.message({ from: key("a"), to: key("b"), kind: "question", status: "DELIVERED" }), false);
	f.graph.communication(f.message({ from: key("b"), to: key("a"), kind: "answer", status: "DELIVERED" }), false);
	const edges = f.root.querySelectorAll(".cg-edge");
	assert.equal(edges.length, 2, "方向不同的两条关系不再合并成一条");
	assert.notEqual(edges[0].getAttribute("d"), edges[1].getAttribute("d"), "相反方向各占一条弧");
	const labels = f.root.querySelectorAll(".cg-edge-label");
	assert.equal(labels.length, 2);
	assert.notEqual(labels[0].style.top, labels[1].style.top, "同一区域的标签互相避让");
	const before = edges.map((edge: Element) => edge.getAttribute("d"));
	f.graph.communication(f.message({ from: key("c"), to: key("b"), kind: "message", status: "DELIVERED" }), false);
	assert.deepEqual(edges.slice(0, 2).map((edge: Element) => edge.getAttribute("d")), before, "新增关系不会让既有同伴车道换位");
	f.graph.destroy();
});

test("recent success fades; queued and failed relationships remain until removed", () => {
	const f = fixture(); f.graph.communication(f.message(), false); f.advance(31000);
	assert.equal(f.root.querySelectorAll(".cg-edge").length, 0);
	f.graph.communication(f.message({ status: "FAILED", reason: "answer" })); f.advance(60000);
	assert.equal(f.root.querySelectorAll(".cg-edge-label")[0].textContent, "提问 · 回答失败");
	f.graph.removeCommunications([]); // 空删除不破坏持久关系。
	f.graph.communication(f.message());
	assert.equal(f.root.querySelectorAll(".cg-edge-label")[0].textContent, "提问 · 回答失败", "新成功不能遮盖旧失败");
	f.graph.communication(f.message({ kind: "message", status: "QUEUED" }));
	assert.equal(f.root.querySelectorAll(".cg-edge-label")[0].textContent, "留言 · 排队 · 1失败");
	assert.equal(f.root.querySelectorAll(".cg-edge").length, 1); f.graph.destroy();
});

test("same names across teams cannot cross-wire and absent sources are ignored", () => {
	const f = fixture(); f.graph.update([...f.members, { key: "u\u0000a", team: "u", id: "a", status: "IDLE" }]);
	f.graph.communication(f.message({ to: "u\u0000a" }));
	f.graph.communication(f.message({ from: "missing" }));
	assert.equal(f.root.querySelectorAll(".cg-edge").length, 0);
	f.graph.communication(f.message()); assert.equal(f.root.querySelectorAll(".cg-edge").length, 1); f.graph.destroy();
});

test("destroy cleans timers, animation frames, media listeners, observer and root", () => {
	const f = fixture(); f.graph.communication(f.message());
	assert.equal(f.mediaListeners.size, 1); assert.equal(f.frames.size, 0); assert.ok(f.timers.size > 0);
	f.graph.destroy(); f.graph.destroy(); assert.equal(f.frames.size, 0); assert.equal(f.timers.size, 0);
	assert.equal(f.mediaListeners.size, 0); assert.equal(f.disconnected, 1); assert.equal(f.root.children.length, 0);
});

/* 流式布局：画布宽跟着容器走，缩放只在画布被下限顶住时保底；适配层拿到缩放后的尺寸。 */
const scaleOf = (f: ReturnType<typeof fixture>) => Number(String(f.canvas().style.transform).replace(/[^0-9.]/gu, ""));
const canvasW = (f: ReturnType<typeof fixture>) => parseFloat(f.canvas().style.width);
const frameW = (f: ReturnType<typeof fixture>) => parseFloat(f.frame().style.width);
const scroll = (f: ReturnType<typeof fixture>) => f.root.querySelectorAll(".cg-scroll")[0];
const boxOf = (f: ReturnType<typeof fixture>, index: number) => { const node = f.root.querySelectorAll(".cg-node")[index]; return { left: parseFloat(node.style.left), width: parseFloat(node.style.width) }; };
const close = (actual: number, expected: number, label: string) => assert.ok(Math.abs(actual - expected) < 0.001, `${label}: ${actual} ≠ ${expected}`);

test("fitScale clamps container width against the unscaled canvas width", () => {
	const f = fixture(), fit = f.window.CollaborationGraph.fitScale;
	assert.deepEqual([700, 900, 1200].map((width) => fit(width, 980)), [0.75, 0.918, 1], "700→0.75，画布 980 时 900→0.918，1200→1");
	assert.equal(fit(700, 980), 0.75, "700/980 低于可读下限，停在下限");
	assert.equal(fit(900, 980), fit(900, 980), "纯函数反复调用结果一致，无副作用");
	assert.equal(fit(1200, 980), 1, "容器比画布宽时不再放大");
	assert.equal(fit(600, 820), 0.75, "紧凑画布同样受 0.75 下限约束");
	assert.equal(fit(0, 980), 1, "未挂载或宽度未知时不缩放");
	assert.ok(980 * fit(900, 980) <= 900, "画布宽×k 不越过容器，不会撑出亚像素滚动条");
	assert.equal(fit(820, 820), 1, "画布已经跟到容器宽时缩放保持 1");
	f.graph.destroy();
});

test("canvasWidth follows the container inside hard clamps instead of a fixed 980/820", () => {
	const f = fixture(), width = f.window.CollaborationGraph.canvasWidth;
	assert.deepEqual([698, 640, 980, 1200].map((px) => width(px, false)), [698, 640, 980, 980], "非紧凑 clamp(容器内容宽, 640, 980)");
	assert.deepEqual([400, 320, 480, 560, 820, 1600].map((px) => width(px, true)), [560, 560, 560, 560, 820, 820], "紧凑 clamp(容器内容宽, 560, 820)");
	assert.equal(width(698.9, false), 698, "向下取整，缩放后的宽不会亚像素越过容器");
	assert.equal(width(0, false), 980, "宽度未知（未挂载）时退回上限，保持原图");
	assert.equal(width(Number.NaN, true), 820, "NaN 一样退回上限");
	f.graph.destroy();
});

test("graphMetrics never lets the member column leave the canvas at any width", () => {
	const f = fixture(), metrics = f.window.CollaborationGraph.graphMetrics;
	// 画布宽的下限就是两个卡片硬下限排得开的宽：560（紧凑）/ 640（常规），所以每一档都不许缩卡片。
	for (const width of [560, 600, 639, 640, 660, 698, 780, 820, 900, 980]) {
		const compact = width < 640, m = metrics(width, compact);
		assert.ok(m.memberRight <= width - 12, `${width}/${compact ? "紧凑" : "常规"}：成员右缘 ${m.memberRight} 不越过画布 ${width}`);
		assert.ok(m.leaderRight < m.memberX, `${width}：主卡右缘 ${m.leaderRight} 在成员列 ${m.memberX} 左侧，不碰撞`);
		assert.ok(m.trunk > m.leaderRight && m.trunk < m.memberX, `${width}：主干 ${m.trunk} 落在两列之间`);
		assert.ok(m.leaderW >= 196, `${width}：主卡不低于硬下限 196（${m.leaderW}）`);
		assert.ok(m.memberW >= 168, `${width}：成员卡不低于硬下限 168（${m.memberW}）`);
		assert.equal(m.width, width, "分配器不改画布宽");
	}
	const at560 = metrics(560, true);
	assert.deepEqual([at560.leaderW, at560.memberW, at560.memberRight], [196, 197, 454], "最小紧凑画布上两张卡仍分别是 196 / 197");
	assert.deepEqual([metrics(980, false), metrics(820, true)].map((m) => [m.leaderX, m.leaderW, m.memberX, m.memberW, m.trunk]), [[28, 236, 420, 320, 340], [28, 196, 320, 288, 240]], "两个参考宽度还原参考坐标（成员列 320/288）");
	f.graph.destroy();
});

test("the graph root scales to the fitted size; node boxes stay unscaled", () => {
	const f = fixture();
	f.resize(700);
	const canvas = f.canvas();
	assert.equal(canvas.style.transform, "scale(1)", "700 宽容器：画布跟着收到 700，不需要缩放");
	assert.equal(canvas.style.transformOrigin, "0 0");
	assert.equal(canvas.parentNode?.className, "cg-frame", "缩放层外面要套一层适配容器");
	assert.ok(canvas.children.some((child) => child.className === "cg-lines"), "线条层与节点在同一个被缩放的元素里");
	assert.equal(canvas.querySelectorAll(".cg-node").length, 4, "节点也在同一个被缩放的元素里");
	const m = f.window.CollaborationGraph.graphMetrics(700, false), node = boxOf(f, 1);
	assert.equal(node.left, m.memberX, "成员列左缘按画布宽等比分配（700 → 300）");
	assert.equal(node.width, m.memberW, "成员卡宽按画布宽等比分配（700 → 229）");
	assert.equal(node.left, 300); assert.equal(node.width, 229);
	assert.equal(f.root.querySelectorAll(".cg-node")[1].style.transform ?? "", "", "节点自身不缩放");
	f.graph.destroy();
});

test("adapter frame takes the scaled size so the scroll area matches the fitted graph", () => {
	const f = fixture();
	const height = parseFloat(f.canvas().style.height), width = parseFloat(f.canvas().style.width);
	assert.equal(width, 980);
	assert.ok(height > 0);
	f.resize(698);
	assert.equal(canvasW(f), 698, "画布宽跟着容器走");
	assert.equal(frameW(f), 698, "适配层宽度 = 画布宽 × 缩放比");
	assert.ok(frameW(f) <= scroll(f).clientWidth, "适配层不越过滚动区内容宽");
	assert.equal(parseFloat(f.frame().style.height), height, "缩放比 1 时高度不缩");
	f.resize(240);
	close(scaleOf(f), 0.75, "240 宽：画布被 560 下限顶住，缩到可读下限");
	assert.equal(canvasW(f), 560, "紧凑画布下限 560");
	close(frameW(f), 420, "560×0.75 = 420，比容器宽，于是允许横滚");
	close(parseFloat(f.frame().style.height), height * 0.75, "适配层高度 = 图高 × 缩放比");
	assert.match(SOURCE, /\.cg-frame \{[^}]*overflow:hidden/u, "适配层裁掉未缩放的布局溢出，滚动区不会按原尺寸留白");
	f.graph.destroy();
});

test("half-screen container (698px) fits with scale 1 and no horizontal overflow", () => {
	const f = fixture();
	f.resize(698);
	const node = boxOf(f, 1), card = boxOf(f, 0);
	assert.equal(canvasW(f), 698, "画布宽 = 容器内容宽，不再是死值 980");
	assert.equal(scaleOf(f), 1, "不需要缩小");
	assert.equal(f.shell.dataset.scale, "1");
	assert.ok(frameW(f) <= scroll(f).clientWidth, `内容宽 ${frameW(f)} ≤ clientWidth ${scroll(f).clientWidth}，没有横向滚动条`);
	assert.ok(canvasW(f) * scaleOf(f) <= scroll(f).clientWidth, "画布×缩放不越过滚动区");
	const m = f.window.CollaborationGraph.graphMetrics(698, false);
	assert.equal(node.left, m.memberX); assert.equal(node.width, m.memberW);
	assert.ok(node.left + node.width <= 698, "成员卡完整落在画布内");
	assert.ok(card.left + card.width < node.left, "主卡与成员卡不重叠");
	assert.equal(m.memberW, 228, "698 下成员卡宽 228，名字与角色标签排得开");
	f.graph.destroy();
});

test("wide container keeps the pre-change 980 layout; mid and compact widths reflow", () => {
	const f = fixture();
	assert.equal(canvasW(f), 980, "1200 宽容器：画布仍是 980");
	assert.equal(scaleOf(f), 1);
	assert.deepEqual([boxOf(f, 0).left, boxOf(f, 0).width, boxOf(f, 1).left, boxOf(f, 1).width], [28, 236, 420, 320], "主卡列不变，成员列加宽到 320");
	f.resize(900);
	assert.equal(canvasW(f), 900, "900 ≥ 640：画布跟着容器收窄到 900");
	assert.equal(scaleOf(f), 1, "仍不需要缩放");
	assert.equal(boxOf(f, 1).left + boxOf(f, 1).width, 680, "成员列按比例前移");
	f.resize(480);
	assert.equal(canvasW(f), 560, "480 < 640：紧凑画布被 560 下限顶住");
	close(scaleOf(f), 0.857, "480/560 = 0.857，靠缩放铺满");
	assert.ok(frameW(f) <= 480, "缩放后不越过容器");
	assert.ok(boxOf(f, 1).left + boxOf(f, 1).width <= 560 - 12, "紧凑布局不溢出画布");
	assert.ok(boxOf(f, 0).left + boxOf(f, 0).width < boxOf(f, 1).left, "紧凑布局主卡与成员卡不碰撞");
	assert.equal(boxOf(f, 0).width, 196, "主卡硬下限 196");
	assert.ok(boxOf(f, 1).width >= 168, "成员卡硬下限 168");
	f.resize(300);
	assert.equal(canvasW(f), 560, "300 也停在紧凑画布下限 560");
	close(scaleOf(f), 0.75, "300/560 低于可读下限，停在 0.75");
	assert.equal(f.shell.dataset.scale, "0.75");
	assert.ok(frameW(f) > 300, "0.75 仍放不下才允许横滚");
	f.resize(200);
	close(scaleOf(f), 0.75, "再窄也停在下限而不是继续缩");
	close(frameW(f), 420, "缩放后的内容宽固定为 420，超出的部分横滚");
	f.graph.destroy();
});

test("multiple teams at half width keep headings and cards inside the canvas", () => {
	const f = fixture();
	f.graph.update([...f.members, { key: "t\u0000d", team: "t", id: "d", role: "角色", status: "IDLE" }, { key: "u\u0000e", team: "u", id: "e", role: "角色", status: "RUNNING" }]);
	f.resize(698);
	const headings = f.root.querySelectorAll(".cg-team");
	assert.equal(headings.length, 2, "两个团队各有标题");
	for (const heading of headings) assert.ok(parseFloat(heading.style.left) + parseFloat(heading.style.width) <= 698, "团队标题不越过画布右缘");
	for (const node of f.root.querySelectorAll(".cg-node")) assert.ok(parseFloat(node.style.left) + parseFloat(node.style.width) <= 698, "所有卡片都在画布内");
	assert.equal(f.frame().style.width, "698px", "适配层等于画布宽，滚动区不留白");
	assert.equal(scaleOf(f), 1);
	f.graph.destroy();
});

test("container resize re-allocates the columns; same width keeps hitting the layout cache", () => {
	const f = fixture(), node = f.root.querySelectorAll(".cg-node")[1];
	assert.equal(boxOf(f, 1).left, 420, "1200 宽起点");
	f.resize(700);
	assert.equal(f.root.querySelectorAll(".cg-node")[1], node, "成员没变就不重建节点");
	assert.equal(boxOf(f, 1).left, 300, "列宽按新画布重新分配");
	const ribbon = f.root.querySelectorAll(".cg-ribbon")[0], writes = ribbon.writes, path = ribbon.getAttribute("d");
	for (let i = 0; i < 10; i++) f.graph.update(f.members);
	assert.equal(ribbon.writes, writes, "同一容器宽下继续命中 layoutKey，不重画线条");
	assert.equal(ribbon.getAttribute("d"), path);
	f.resize(1200);
	assert.equal(canvasW(f), 980, "回到 1200 宽：恢复 980 画布");
	assert.equal(boxOf(f, 1).left, 420, "列宽复位");
	assert.equal(f.root.querySelectorAll(".cg-node")[1], node, "往返缩放都不重建成员卡");
	f.graph.destroy();
});

test("edge labels stay inside the compact canvas instead of being clipped", () => {
	const f = fixture(), key = (id: string) => `t\u0000${id}`;
	f.graph.communication(f.message({ from: key("a"), to: key("b"), kind: "question", status: "DELIVERED" }), false);
	f.graph.communication(f.message({ from: "@leader", to: key("a"), kind: "dispatch", status: "QUEUED" }), false);
	f.resize(480);
	const width = parseFloat(f.canvas().style.width);
	assert.equal(width, 560, "紧凑画布被 560 下限顶住");
	const labels = f.root.querySelectorAll(".cg-edge-label");
	assert.equal(labels.length, 2);
	for (const label of labels) {
		const left = parseFloat(label.style.left), top = parseFloat(label.style.top);
		assert.ok(left >= 4, `标签左缘留在画布内：${left}`);
		assert.ok(left + 96 <= width - 4, `标签右缘不越过画布：${left + 96} ≤ ${width - 4}`);
		assert.ok(top >= 4 && top <= 440);
	}
	assert.ok(labels.some((label: Element) => parseFloat(label.style.left) === width - 96 - 4), "同伴标签本来会越过右缘，被夹到画布内边距上");
	f.graph.destroy();
});

/* 紧凑下限：画布 560 上两张卡是硬约束（196/168），低于 560 只能靠缩放，0.75 还放不下才横滚；
 * 同时紧凑主卡的标签不许逐字拆行、文本行不许被压扁。 */
test("compact floor holds 196/168 hard, scales below 560, and the leader text never collapses", () => {
	const f = fixture(), LEADER_H = 146;
	// 假 DOM 没有排版引擎，量的是「防塌陷」规则本身：行不缩、计数整组换行、数字+标签不拆字。
	assert.match(SOURCE, /\.cg-heading,\.cg-role,\.cg-model,\.cg-stats,\.cg-action \{ flex-shrink:0; \}/u, "文本行禁止被 flex 压成几像素");
	assert.match(SOURCE, /\.cg-stats \{[^}]*flex-wrap:wrap/u, "计数在「数字+标签」之间换行");
	assert.match(SOURCE, /\.cg-stat \{[^}]*white-space:nowrap/u, "单个计数不逐字拆行");
	assert.match(SOURCE, /\.cg-node\[data-leader="true"\] \.cg-heading \{ flex-wrap:wrap; \}/u, "主卡名字先占满一行，徽标让到下一行");
	for (const container of [320, 360, 400, 440]) {
		f.resize(container);
		const canvas = canvasW(f), leader = f.root.querySelectorAll(".cg-node")[0], member = f.root.querySelectorAll(".cg-node")[1];
		assert.equal(canvas, 560, `${container}：紧凑画布被 560 下限顶住`);
		assert.equal(parseFloat(leader.style.width), 196, `${container}：主卡硬下限 196`);
		assert.ok(parseFloat(member.style.width) >= 168, `${container}：成员卡硬下限 168（${member.style.width}）`);
		assert.ok(parseFloat(member.style.left) + parseFloat(member.style.width) <= canvas - 12, `${container}：成员列不越过画布`);
		assert.ok(parseFloat(leader.style.left) + parseFloat(leader.style.width) < parseFloat(member.style.left), `${container}：主卡与成员卡不碰撞`);
		const expected = Math.min(1, Math.max(0.75, Math.floor((container / 560) * 1000) / 1000));
		close(scaleOf(f), expected, `${container}：scale = clamp(容器/560, 0.75, 1)`);
		close(frameW(f), 560 * expected, `${container}：适配层 = 560×scale`);
		if (560 * expected > container) assert.ok(frameW(f) > container, `${container}：0.75 仍放不下，于是放行横滚`);
		else assert.ok(frameW(f) <= container, `${container}：缩放后铺得下，不横滚`);
		assert.equal(parseFloat(leader.style.height), LEADER_H, `${container}：196 宽下主卡内容仍是一行排得下的 146`);
	}
	const leaderAfter = f.root.querySelectorAll(".cg-node")[0];
	leaderAfter.scrollHeight = 182;
	f.graph.update(f.members);
	assert.equal(parseFloat(f.root.querySelectorAll(".cg-node")[0].style.height), 184, "内容真的超过 146 时按内容加高，而不是压扁文字");
	leaderAfter.scrollHeight = 0;
	f.resize(696);
	assert.equal(canvasW(f), 696, "真实页里 698 容器去掉 1px 边框后就是 696");
	assert.equal(scaleOf(f), 1);
	assert.deepEqual([boxOf(f, 0).width, parseFloat(f.root.querySelectorAll(".cg-node")[0].style.height), boxOf(f, 1).width], [196, 146, 227], "696：主卡 196×146、成员 227");
	f.resize(1200);
	assert.deepEqual([canvasW(f), boxOf(f, 0).width, parseFloat(f.root.querySelectorAll(".cg-node")[0].style.height), boxOf(f, 1).width], [980, 236, 146, 320], "1200：980 / 236×146 / 320");
	assert.equal(scaleOf(f), 1, "1200 不缩放");
	f.graph.destroy();
});

test("member and leader cards render model name and thinking level, stay hidden when absent, and refresh on update", () => {
	const f = fixture();
	const firstMemberCard = f.root.querySelectorAll(".cg-node")[1];
	const firstModelRow = firstMemberCard.querySelectorAll(".cg-model")[0];
	assert.equal(firstModelRow.hidden, true);
	assert.equal(firstModelRow.title || "", "");

	f.graph.update([
		{ ...f.members[0], model: "anthropic/claude-sonnet-4-5", thinking: "high" },
		{ ...f.members[1], model: "gpt-5.1", thinking: "medium" },
		f.members[2],
	]);
	const m0Row = f.root.querySelectorAll(".cg-node")[1].querySelectorAll(".cg-model")[0];
	const m0Name = f.root.querySelectorAll(".cg-node")[1].querySelectorAll(".cg-model-name")[0];
	const m0Thinking = f.root.querySelectorAll(".cg-node")[1].querySelectorAll(".cg-model-thinking")[0];
	assert.equal(m0Row.hidden, false);
	assert.equal(m0Name.textContent, "claude-sonnet-4-5");
	assert.equal(m0Thinking.textContent, "high");
	assert.equal(m0Thinking.hidden, false);
	assert.equal(m0Row.title, "anthropic/claude-sonnet-4-5 · high");

	const m1Name = f.root.querySelectorAll(".cg-node")[2].querySelectorAll(".cg-model-name")[0];
	const m1Thinking = f.root.querySelectorAll(".cg-node")[2].querySelectorAll(".cg-model-thinking")[0];
	assert.equal(m1Name.textContent, "gpt-5.1");
	assert.equal(m1Thinking.textContent, "medium");

	f.graph.update([
		{ ...f.members[0], model: "openai/o3-pro", thinking: "xhigh" },
		f.members[1],
		f.members[2],
	]);
	assert.equal(m0Name.textContent, "o3-pro");
	assert.equal(m0Thinking.textContent, "xhigh");
	assert.equal(m0Row.title, "openai/o3-pro · xhigh");

	// 清空模型与思考后重新隐藏并清除 title
	f.graph.update([f.members[0], f.members[1], f.members[2]]);
	assert.equal(m0Row.hidden, true);
	assert.equal(m0Row.title || "", "");

	const leaderCard = f.root.querySelectorAll(".cg-node")[0];
	const leaderModelRow = leaderCard.querySelectorAll(".cg-model")[0];
	const leaderModelName = leaderCard.querySelectorAll(".cg-model-name")[0];
	const leaderThinking = leaderCard.querySelectorAll(".cg-model-thinking")[0];
	assert.equal(leaderModelRow.hidden, true);

	f.graph.setLeaderState({ status: "RUNNING", tools: [], model: "anthropic/claude-opus-4-6", thinking: "max" });
	assert.equal(leaderModelRow.hidden, false);
	assert.equal(leaderModelName.textContent, "claude-opus-4-6");
	assert.equal(leaderThinking.textContent, "max");
	assert.equal(leaderModelRow.title, "anthropic/claude-opus-4-6 · max");

	f.graph.setConnected(false);
	assert.equal(leaderModelRow.hidden, true);
	f.graph.setConnected(true);
	assert.equal(leaderModelRow.hidden, false);
	assert.equal(leaderModelName.textContent, "claude-opus-4-6");
	f.graph.destroy();
});

test("member card keeps fixed height in regular and compact widths without clipping model row", () => {
	const f = fixture();
	f.graph.update([{ ...f.members[0], model: "anthropic/claude-sonnet-4-5", thinking: "high" }, f.members[1], f.members[2]]);
	for (const width of [1200, 698, 480, 320]) {
		f.resize(width);
		const memberCard = f.root.querySelectorAll(".cg-node")[1];
		assert.equal(parseFloat(memberCard.style.height), 104, `width ${width} keeps CARD_H=104 when nothing wraps`);
		assert.ok(parseFloat(memberCard.style.width) >= 168, `width ${width} keeps memberW >= 168`);
	}
	f.graph.destroy();
});

/* 模型名固定单行：一行放不下用省略号收尾，卡高不再随名字长短变化，完整 model id 留在 title 上。
 * 卡片仍按内容长高（窄宽度下名字换行等），后面的卡片与连线锚点跟着下移。 */
test("long model names stay on one line with an ellipsis and the full id in the title", () => {
	const f = fixture(), names = ["gemini-4-carbon【神秘】", "gemini-4-hydrogen【神秘】", "deepseek-flash【神秘】"];
	const update = () => f.graph.update(names.map((model, index) => ({ ...f.members[index], model: `google/${model}`, thinking: index === 1 ? "xhigh" : "high" })));
	const cards = () => f.root.querySelectorAll(".cg-node").slice(1);
	const heights = () => cards().map((card) => parseFloat(card.style.height));
	const tops = () => cards().map((card) => parseFloat(card.style.top));
	/* 假 DOM 没有排版引擎：单行省略的规则直接锁在默认 CSS 上，卡片高度用 scrollHeight 模拟。 */
	const rule = (selector: string) => new RegExp(`\\${selector} \\{([^}]*)\\}`, "u").exec(SOURCE)?.[1] ?? "";
	const modelRule = rule(".cg-model"), nameRule = rule(".cg-model-name");
	assert.match(modelRule, /flex-wrap:\s*nowrap/u, "模型行不再换行");
	assert.match(modelRule, /white-space:\s*nowrap/u, "模型行锁成单行");
	assert.match(nameRule, /white-space:\s*nowrap/u, "模型名锁成单行");
	assert.match(nameRule, /text-overflow:\s*ellipsis/u, "放不下时用省略号收尾");
	assert.match(nameRule, /overflow:\s*hidden/u, "省略号需要配合裁切");
	assert.doesNotMatch(nameRule, /white-space:\s*normal/u, "模型名不再换行撑高卡片");
	assert.doesNotMatch(nameRule, /overflow-wrap/u, "不再按任意字符断行");

	update();
	assert.deepEqual(cards().map((card) => card.querySelectorAll(".cg-model-name")[0].textContent), names, "卡面写的是去掉 provider 的短名");
	assert.deepEqual(cards().map((card) => card.querySelectorAll(".cg-model")[0].title), names.map((name, index) => `google/${name} · ${index === 1 ? "xhigh" : "high"}`), "完整 model id 与思考档留在 title 上，hover 可见");
	assert.deepEqual(heights(), [104, 104, 104], "长模型名不再撑高卡片");
	assert.deepEqual(tops(), [58, 192, 326], "行距保持 CARD_H + 间距");

	/* 卡片仍按真实内容长高：假 DOM 用 scrollHeight 给出量到的内容高。 */
	(cards()[0] as any).scrollHeight = 156;
	update();
	assert.deepEqual(heights(), [158, 104, 104], "只有内容超出的那张卡长高");
	assert.deepEqual(tops(), [58, 246, 380], "后面的卡片从上一张下沿 + 原有间距继续排");
	assert.ok(tops()[1] >= tops()[0] + heights()[0] && tops()[2] >= tops()[1] + heights()[1], "相邻卡片不碰撞");
	const ports = f.root.querySelectorAll(".cg-port").filter((part) => part.dataset.key === f.members[1].key);
	assert.equal(Number(ports[1].getAttribute("cy")), 246 + 52, "连线锚点跟着卡片实际高度走到行中");

	const leader = f.root.querySelectorAll(".cg-node")[0];
	f.graph.setLeaderState({ status: "RUNNING", tools: [], model: "google/gemini-4-carbon【神秘】", thinking: "max" });
	assert.equal(leader.querySelectorAll(".cg-model-name")[0].textContent, "gemini-4-carbon【神秘】", "主卡同样显示长模型名");
	assert.equal(leader.querySelectorAll(".cg-model")[0].title, "google/gemini-4-carbon【神秘】 · max", "主卡 title 带完整 model id");
	const leaderChildren = leader.children.map((child) => child.className);
	assert.deepEqual(leaderChildren, ["cg-heading", "cg-role", "cg-action", "cg-stats", "cg-model"], "主卡按 标题→定位→动作（主行）→计数→底部模型页脚 顺序排列");
	const memberChildren = cards()[0].children.map((child) => child.className);
	assert.deepEqual(memberChildren, ["cg-heading", "cg-rail", "cg-action", "cg-model"], "成员卡按 标题（名字+角色标签+状态）→侧轨→动作→底部模型页脚 顺序排列");
	const memberHeading = cards()[0].querySelectorAll(".cg-heading")[0];
	assert.deepEqual(memberHeading.children.map((child) => child.className), ["cg-name", "cg-role-tag", "cg-badge"], "角色标签搬进标题行，排在名字之后、状态徽标之前");

	/* 换回短模型名后回落，不在卡间留下高出来的空白。 */
	(cards()[0] as any).scrollHeight = 0;
	f.graph.update(f.members);
	assert.deepEqual(heights(), [104, 104, 104], "内容变矮后回到 CARD_H");
	assert.deepEqual(tops(), [58, 192, 326], "整列重新按 CARD_H + 间距排布");
	f.graph.destroy();
});
