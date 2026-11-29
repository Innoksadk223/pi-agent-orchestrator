// CSS 整洁度守卫：卡片 c_m6i2g6 第 5 点。
// 这份样式表是两段叠起来的（早期浅色层 + 现在的 Platinum 暗场），历史上靠手写覆盖演化，
// 于是长出三类垃圾：没有规则体的悬空选择器、完全重复的规则块、以及标记与脚本都不再引用的
// 死选择器。这里把三类都钉成断言，避免再靠肉眼逐个找。
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import test from "node:test";

const here = dirname(fileURLToPath(import.meta.url));
const html = readFileSync(join(here, "web-dashboard.html"), "utf8");
const cssStart = html.indexOf('<style nonce="__CSP_NONCE__">');
const css = html.slice(cssStart + '<style nonce="__CSP_NONCE__">'.length, html.indexOf("</style>", cssStart));
// 动态 DOM 由脚本生成：图谱部分的 class 全在协作图脚本里。
const graphScript = join(here, "collaboration-graph.js");
const corpus = `${html.slice(html.indexOf("</style>"))}${existsSync(graphScript) ? readFileSync(graphScript, "utf8") : ""}`;

const rules = [];
let i = 0;
const skipTrivia = () => {
	for (;;) {
		while (i < css.length && /\s/u.test(css[i])) i++;
		if (css.startsWith("/*", i)) {
			const end = css.indexOf("*/", i + 2);
			i = end < 0 ? css.length : end + 2;
			continue;
		}
		return;
	}
};
const skipBlock = () => {
	let depth = 1;
	while (i < css.length) {
		if (css[i] === "{") depth++;
		else if (css[i] === "}" && --depth === 0) {
			i++;
			return;
		}
		i++;
	}
};
const parseBlock = (media) => {
	for (;;) {
		skipTrivia();
		if (i >= css.length) return;
		if (css[i] === "}") {
			i++;
			return;
		}
		if (css[i] === "@") {
			let prelude = "";
			while (i < css.length && css[i] !== "{" && css[i] !== ";") prelude += css[i++];
			if (css[i] === ";") {
				i++;
				continue;
			}
			if (css[i] !== "{") continue;
			i++;
			const name = prelude.trim().split(/\s+/u)[0];
			if (name === "@media" || name === "@supports") parseBlock(`${media ? `${media} && ` : ""}${prelude.replace(/\s+/gu, " ").trim()}`);
			else skipBlock();
			continue;
		}
		const start = i;
		let prelude = "";
		while (i < css.length && css[i] !== "{" && css[i] !== "}") {
			if (css.startsWith("/*", i)) break;
			prelude += css[i++];
		}
		if (css[i] !== "{") {
			if (prelude.trim()) rules.push({ media, dangling: prelude.trim() });
			continue;
		}
		i++;
		const bodyStart = i;
		let depth = 1;
		while (i < css.length) {
			if (css[i] === "{") depth++;
			else if (css[i] === "}" && --depth === 0) break;
			i++;
		}
		const body = css.slice(bodyStart, i).replace(/\s+/gu, " ").trim();
		i++;
		rules.push({ media, selectors: prelude.split(",").map((s) => s.replace(/\s+/gu, " ").trim()).filter(Boolean), body });
	}
};
parseBlock(null);

test("样式表里没有悬空选择器：每个选择器后面都有规则体", () => {
	const dangling = rules.filter((rule) => rule.dangling).map((rule) => rule.dangling);
	assert.deepEqual(dangling, [], `悬空选择器（后面直接跟 }，没有规则体）：${dangling.join(" | ")}`);
	assert.ok(rules.length > 200, `解析到的规则数量异常（${rules.length}），解析器可能已失效`);
});

test("样式表里没有完全重复的规则块", () => {
	const seen = new Map();
	const duplicates = [];
	for (const rule of rules) {
		if (rule.dangling) continue;
		const key = `${rule.media ?? ""}|${rule.selectors.join(",")}|${rule.body}`;
		if (seen.has(key)) duplicates.push(rule.selectors.join(", "));
		seen.set(key, true);
	}
	assert.deepEqual(duplicates, [], `重复规则：${duplicates.join(" | ")}`);
});

test("每个选择器引用的 class 都在标记或脚本里存在", () => {
	const declared = new Set();
	for (const rule of rules) {
		if (rule.dangling) continue;
		for (const selector of rule.selectors) {
			for (const match of selector.matchAll(/\.([a-zA-Z][\w-]*)/gu)) declared.add(match[1]);
		}
	}
	const missing = [...declared].filter((name) => !corpus.includes(name)).sort();
	assert.deepEqual(missing, [], `没有任何标记/脚本引用的死选择器：${missing.join(", ")}`);
});
