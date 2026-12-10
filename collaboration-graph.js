/* CollaborationGraph · 只读原生协作图
 * 复用现有 Dashboard 字体/状态 tokens；不连接 SSE、不读取通信正文、不派工。
 * 深夜观测台：暗场画布上的暗玻璃成员卡 + 全页唯一亮面 Leader 卡，定向涌动线只表达「有人在动」。
 */
(function (global) {
	"use strict";
	var SVG = "http://www.w3.org/2000/svg";
	var MAX_MESSAGES = 200, MAX_BURSTS = 8, RECENT_MS = 30000, BURST_MS = 2100;
	/* 节点卡尺寸由设计定稿写死；高度是「内容装得下」的基线，真实高度由浏览器量出来，量不到时退回这里。 */
	/* 主舞台：Leader 292×204（画面第一重心，宽于且高于成员卡），成员卡 268×124，走廊 104，整组 664 放进 760 画布；
	 * 宽屏 4 张活跃成员卡配 WIDE_DENSITY 阶梯自动收紧间距，1440 桌面一屏看全不滚。 */
	var MEMBER_W = 268, LEADER_W = 292, COLUMN_GAP = 104, GROUP_W = LEADER_W + COLUMN_GAP + MEMBER_W;
	var CARD_H = 124, CARD_GAP = 20, LEADER_H = 204, STACK_GAP = 26;
	/* 退场档：已完成／空闲／未获取的成员收成矮卡，排在活跃成员之后，中间隔一条分组标签。 */
	var REST_H = 54, REST_GAP = 10, TIER_LABEL_H = 30;
	var REST = { SETTLED: 1, IDLE: 1, UNKNOWN: 1 };
	/* 紧凑（单列）时卡片左侧留一条竖向走廊：Leader 在最上、成员依次向下，连线若走列中心会整段
	 * 被中间的卡片盖住（线在 z1、卡在 z2），看起来就是「断了」。走廊宽 26，中心留 13，车道再各错 4。 */
	var COMPACT_GUTTER = 26, COMPACT_LANE_GAP = 4;
	/* 图例浮层：底边距 16 ＋ 与卡片的间隙 8。图例本身的高按实测取（窄屏会折成两行），量不到时按单行 34 估。 */
	var LEGEND_BOTTOM = 16, LEGEND_CLEAR = 8, LEGEND_FALLBACK_H = 34;
	/* 宽屏密度阶梯：[成员间距, 上下留白]：1–3 人保持舒展（36px），4 人或矮屏时顺阶梯收紧，
	 * 让桌面开 4 位活跃成员也能一屏看全、不必翻滚。 */
	var WIDE_DENSITY = [[36, 24], [24, 18], [16, 14], [12, 10], [8, 0]];
	/* 紧凑纵向排列的密度阶梯：[卡间距, 上下留白]，第一档就是设计值。
	 * 详情面板把画布挤成窄列、可视高也变浅时，顺着阶梯收紧间距与留白，让 Leader 与全部成员同屏；
	 * 高度够用时第一档直接命中，行为与设计稿一致。 */
	var COMPACT_DENSITY = [[CARD_GAP, 20], [16, 16], [12, 12], [10, 10], [8, 8]];
	/* 并行：共享主干上的车道（最多 5 条，间距 7px）与统一涌动周期 2200ms（与 .cg-flow CSS 动画周期严格一致）。 */
	var LANE_COUNT = 5, LANE_GAP = 7, FLOW_MS = 2200;
	/* 自适应：画布宽跟着容器走，宽屏下限就是整组排得开的 760；紧凑（纵向排列）只跟容器走。 */
	var FIT_FLOOR = 0.6, FIT_MAX = 1, FIT_STEPS = 1000;
	/* 只在真实手机宽度容器进入纵向单列；窄桌面保留卡片布局，双列最小画布按容器缩放。 */
	var CANVAS_MIN = GROUP_W, CANVAS_MAX = 1200, COMPACT_MIN = 320, COMPACT_MAX = 760, COMPACT_BREAK = 420;
	var ACTIVE = { STARTING: 1, RUNNING: 1, TOOL: 1, RETRY: 1 };
	/* 停止的席位默认不画在图上：它已不可继续执行，留着只是一排死卡。
	 * 重新派发会先进入 STARTING/RUNNING，于是自动重新出现。 */
	var HIDDEN = { STOPPED: 1 };
	var LABELS = { UNKNOWN: "未获取", APPROVED: "已授权", STARTING: "启动中", RUNNING: "运行中", TOOL: "工具中", IDLE: "空闲", SETTLED: "已完成", INTERRUPTED: "已中断", STOPPED: "已停止", ERROR: "错误", RETRY: "重试中", REPORT_INVALID: "格式错误" };
	var KINDS = { dispatch: "派发", steer: "引导", report: "回报", question: "提问", answer: "回答", message: "留言", request_answer: "应答" };
	var DELIVERY = { QUEUED: "排队", ACCEPTED: "已接受", DELIVERED: "已投递", SUBMITTED: "已提交", READY: "结果就绪", FAILED: "失败", CANCELED: "已取消", INTERRUPTED: "已中断", REPORT_INVALID: "格式错误" };
	var SENT = { ACCEPTED: true, DELIVERED: true, SUBMITTED: true, READY: true };
	/* 涌动：固定空间周期（dasharray 28+212=240px）与统一时长，所有路径速度一致，
	 * 相位由脚本写入的负 animation-delay 对齐到同一时钟；各层 dasharray 与 keyframes 的 240 周期必须同步。 */
	var CSS = `
/* height:100% 只在容器给出确定高度时生效（协作图视图里的 #graph-root 是固定高）；
 * 这时画布万一比容器高，由 .cg-scroll 自己滚，而不是整块溢出到页面底部去。
 * 窄屏 graph-view 是 auto 高，百分比高度按 auto 处理，滚动仍然交给页面。 */
.cg-root { --cg-ink:var(--ink,#eef1f6); --cg-soft:var(--ink-2,#a3aab5); --cg-faint:var(--ink-3,#747b87); --cg-line:var(--line,rgb(255 255 255 / .08)); --cg-line-strong:var(--line-strong,rgb(255 255 255 / .14)); --cg-silver:var(--silver,#c8d0dc); --cg-ok:var(--ok,#8fd6a8); --cg-warn:var(--warn,#e0a865); --cg-err:var(--err,#ef8a80); --cg-ease:var(--ease-emph,cubic-bezier(.2,0,0,1)); position:relative; display:flex; flex-direction:column; height:100%; min-height:inherit; min-width:0; color:var(--cg-ink); font-family:var(--font-ui,system-ui,sans-serif); }
.cg-root * { box-sizing:border-box; }
.cg-scroll { flex:1 1 auto; min-height:0; overflow:auto; overscroll-behavior:contain; scrollbar-color:rgb(255 255 255 / .12) transparent; }
.cg-canvas { position:relative; margin-inline:auto; isolation:isolate; }
/* 适配层：canvas 用 transform 缩放，布局尺寸仍是原图；外层 frame 必须显式收成缩放后的宽高，
 * 否则滚动区按原尺寸计算，内容缩了、下面却留一大片空白。 */
.cg-frame { position:relative; margin-inline:auto; overflow:hidden; }
.cg-back { position:absolute; z-index:0; pointer-events:none; border:1px solid rgb(183 197 215 / .13); border-radius:18px; background:linear-gradient(150deg,rgb(115 132 154 / .18),rgb(23 29 39 / .30)); backdrop-filter:blur(3px); transform:rotate(5deg); box-shadow:0 4px 9px -3px rgb(0 0 0 / .43); transition:transform var(--d-3,300ms) var(--cg-ease),opacity var(--d-3,300ms) var(--cg-ease); }
.cg-back[data-leader="true"] { border-radius:20px; border-color:rgb(207 217 230 / .19); background:linear-gradient(150deg,rgb(170 181 198 / .23),rgb(65 77 92 / .21)); }
.cg-lines { position:absolute; inset:0; z-index:1; overflow:visible; pointer-events:none; }
/* 节点卡：暗玻璃（--glass-card），18px 圆角，不加 blur；统一走令牌时长与曲线，悬停只提亮描边与光面、不位移。 */
.cg-node { position:absolute; z-index:2; display:flex; flex-direction:column; min-width:0; padding:12px 14px; border:var(--glass-card-line,1px solid rgb(255 255 255 / .12)); border-radius:18px; background:var(--glass-card,#14171d); box-shadow:var(--glass-card-shadow,0 24px 48px -16px rgb(0 0 0 / .5)),var(--glass-card-top,inset 0 1px 0 rgb(255 255 255 / .12)); color:var(--cg-ink); text-align:left; font:inherit; transition:border-color var(--d-2,200ms) var(--cg-ease),box-shadow var(--d-2,200ms) var(--cg-ease),opacity var(--d-3,300ms) var(--cg-ease),transform var(--d-1,120ms) var(--ease-press,cubic-bezier(.2,0,0,1)); }
button.cg-node { cursor:pointer; }
button.cg-node:active { transform:scale(.988); }
.cg-node:focus-visible { outline:2px solid var(--focus,#c8d4ea); outline-offset:2px; }
.cg-node[aria-pressed="true"] { border-color:rgb(200 208 220 / .6); box-shadow:0 0 0 4px rgb(200 208 220 / .10),0 2px 4px rgb(0 0 0 / .35),0 24px 48px -20px rgb(0 0 0 / .75); }
.cg-node[data-dim="true"] { opacity:.55; }
/* 退场档：已完成／空闲的成员收成一行矮卡——头像、名字、状态一行读完，职责与动作让位；
 * 底板不跟着矮下去，只缩进一层、压暗，像被挪到后排。 */
.cg-root .cg-node[data-tier="rest"] { padding:8px 12px; border-radius:14px; }
.cg-root .cg-node[data-tier="rest"] { justify-content:center; }
.cg-root .cg-node[data-tier="rest"] .cg-heading { grid-template-areas:"avatar name badge"; grid-template-rows:auto; gap:0 10px; }
/* 头像在成员卡上跨两行；矮卡只有一行，必须把 span 重置，否则会多出一条隐式行，名字与状态顶对齐。 */
.cg-root .cg-node[data-tier="rest"] .cg-heading > .cg-avatar { grid-row:auto; }
.cg-root .cg-node[data-tier="rest"] .cg-heading > .cg-name { grid-row:auto; }
.cg-root .cg-node[data-tier="rest"] .cg-heading > .cg-badge { grid-row:auto; }
.cg-root .cg-node[data-tier="rest"] .cg-avatar { width:24px; height:24px; border-radius:8px; }
.cg-root .cg-node[data-tier="rest"] .cg-avatar svg { width:16px; height:16px; }
.cg-root .cg-node[data-tier="rest"] .cg-name { font-size:14px; font-weight:600; line-height:18px; }
.cg-root .cg-node[data-tier="rest"] :is(.cg-role-tag,.cg-stage,.cg-model) { display:none; }
.cg-root .cg-back[data-tier="rest"] { opacity:.42; }
.cg-root .cg-node[data-tier="rest"]::after { opacity:.55; }
/* 名字 + 职责 + 状态：一行排完，放不下先缩职责。 */
/* 头像到名字 10px、名字到职责 8px（§3.5）：用 8px 间距 + 头像右移 2px 拼出来。 */
.cg-heading { display:flex; align-items:center; gap:8px; min-width:0; }
/* 成员卡头部按原版排版：头像跨两行，名字在上、职责在名字正下方，状态贴右上。 */
.cg-root button.cg-node .cg-heading { display:grid; grid-template-columns:auto minmax(0,1fr) auto; grid-template-rows:auto auto; column-gap:8px; row-gap:1px; align-items:center; }
.cg-root button.cg-node .cg-heading > .cg-avatar { grid-row:1 / span 2; }
.cg-root button.cg-node .cg-heading > .cg-name { grid-column:2; grid-row:1; }
.cg-root button.cg-node .cg-heading > .cg-role-tag { grid-column:2; grid-row:2; }
.cg-root button.cg-node .cg-heading > .cg-badge { grid-column:3; grid-row:1; justify-self:end; }
.cg-avatar svg { width:18px; height:18px; fill:none; stroke:currentColor; stroke-width:1.5; stroke-linecap:round; stroke-linejoin:round; }
.cg-avatar { display:grid; place-items:center; flex:none; margin-right:2px; width:30px; height:30px; border:1px solid var(--cg-line-strong); border-radius:10px; background:linear-gradient(180deg,rgb(255 255 255 / .10),rgb(255 255 255 / .04)); color:var(--cg-ink); font:650 13px/1 var(--font-ui,system-ui,sans-serif); text-transform:uppercase; }
/* 名字优先：名字不参与收缩，放不下时先收职责；名字自己超长时按 100% 上限省略。 */
.cg-name { flex:0 0 auto; min-width:0; max-width:100%; font:650 16px/20px var(--font-ui,system-ui,sans-serif); letter-spacing:-.01em; color:var(--cg-ink); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.cg-role-tag { flex:0 1 auto; min-width:0; padding:0; border:0; border-radius:0; background:none; color:var(--cg-faint); font:500 11.5px/15px var(--font-ui,system-ui,sans-serif); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.cg-node[data-leader="false"] .cg-badge { margin-left:auto; }
/* 状态表达全站统一：8px 圆点 + 文字，没有描边胶囊。 */
/* position:relative 不能省：展示层给「工具中」加的转圈描边是 .cg-badge[data-state="TOOL"]::after
 * 绝对定位，没有定位上下文时它会挂到卡片左缘，变成一个半截断在卡外的孤弧。 */
.cg-badge { position:relative; display:inline-flex; align-items:center; gap:6px; flex:none; font:500 12px/16px var(--font-ui,system-ui,sans-serif); color:var(--cg-soft); white-space:nowrap; }
.cg-badge::before { content:""; width:8px; height:8px; border-radius:999px; background:currentColor; }
.cg-badge[data-state="RUNNING"],.cg-badge[data-state="TOOL"] { color:var(--cg-ink); }
.cg-badge[data-state="STARTING"],.cg-badge[data-state="RETRY"],.cg-badge[data-state="APPROVED"] { color:var(--cg-warn); }
.cg-badge[data-state="ERROR"],.cg-badge[data-state="INTERRUPTED"],.cg-badge[data-state="STOPPED"] { color:var(--cg-err); }
.cg-badge[data-state="SETTLED"] { color:var(--cg-ok); }
/* 当前阶段：卡面第二行，单行省略，不带小白点。 */
.cg-stage { display:flex; flex-direction:column; min-width:0; transition:transform var(--d-2,200ms) var(--cg-ease); }
.cg-action { margin-top:8px; font:400 14px/19px var(--font-ui,system-ui,sans-serif); color:var(--cg-soft); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.cg-action-tool { font-size:12px; color:var(--cg-faint); }
/* 第三行：模型 id + 思考档位胶囊，上方一根 1px 分隔线。 */
.cg-model { display:flex; flex-wrap:nowrap; align-items:center; gap:8px; margin-top:8px; padding-top:8px; border-top:1px solid var(--cg-line); min-width:0; font-family:var(--font-mono,ui-monospace,monospace); font-size:12px; line-height:1.3; color:var(--cg-faint); white-space:nowrap; overflow:hidden; }
.cg-model-name { flex:1 1 0; min-width:0; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.cg-model-thinking { flex:none; height:18px; padding:0 7px; border-radius:999px; background:rgb(255 255 255 / .06); color:var(--cg-soft); font:500 11px/18px var(--font-mono,ui-monospace,monospace); }
.cg-model[hidden] { display:none; }
.cg-node { container-type:inline-size; }
/* 卡片棱：2px 渐变描边。左上受光最亮、往右下淡掉，底边留一线反光——等亮的一圈会读成塑料板。
 * 数值取自参考卡片：描边两档 50%/85%，填充 50/83/87/50。 */
.cg-node::after { content:""; position:absolute; inset:0; z-index:1; padding:2px; border-radius:inherit; pointer-events:none;
  background:linear-gradient(158deg,light-dark(#fffffff7,#ffffffe6) 0%,light-dark(#ffffff9e,#ffffff6b) 16%,light-dark(#ffffff16,#0f11151a) 44%,light-dark(#ffffff26,#0f11151f) 70%,light-dark(#ffffffd0,#0f111536) 100%);
  -webkit-mask:linear-gradient(#000 0 0) content-box exclude,linear-gradient(#000 0 0);
  mask:linear-gradient(#000 0 0) content-box exclude,linear-gradient(#000 0 0);
}
.cg-node[data-leader="true"]::after { background:linear-gradient(158deg,#ffffff 0%,#ffffff70 18%,#ffffff00 48%,#1a23200a 76%,#1a23201f 100%); }
/* 卡片高度是固定值时，overflow:hidden 的文本行会被 flex 压成几像素高；文本行一律不许缩。 */
.cg-heading,.cg-role,.cg-model,.cg-stats,.cg-action { flex-shrink:0; }
.cg-stage { flex-shrink:0; }
/* 身份占两行，任务与模型分层。状态变化由连线表达，卡面不循环发光。 */
button.cg-node { --cg-faint:#b1bac8; background:linear-gradient(135deg,#393f4b,#292f39 48%,#1d2028); box-shadow:0 2px 5px rgb(0 0 0 / .55),inset 0 1px 0 rgb(255 255 255 / .09); border-color:rgb(214 227 246 / .23); }
button.cg-node .cg-heading { display:grid; grid-template-columns:auto minmax(0,1fr) auto; grid-template-areas:"avatar name badge" "avatar role badge"; gap:1px 10px; }
button.cg-node .cg-avatar { grid-area:avatar; width:34px; height:34px; }
button.cg-node .cg-name { grid-area:name; font-size:17px; }
button.cg-node .cg-role-tag { grid-area:role; color:var(--cg-soft); }
button.cg-node .cg-badge { grid-area:badge; align-self:start; }
button.cg-node .cg-model-thinking { border:1px solid var(--cg-line-strong); }
.cg-root .cg-back { border-color:light-dark(#688a9845,#ffffff4d); background:linear-gradient(145deg,light-dark(#688a9866,#54647a8c),light-dark(#4a687857,#3a485c73) 56%,light-dark(#82a2b04d,#68789066)); -webkit-backdrop-filter:blur(10px) saturate(140%); backdrop-filter:blur(10px) saturate(140%); box-shadow:0 10px 22px -14px light-dark(#1f2a2433,#000000a6); }
/* 夜间成员卡是浅色冰瓷，卡内墨色与语义色都跟着翻深；画布上的标签不受影响，所以只在卡上换。 */
.cg-root button.cg-node { --cg-ink:var(--glass-card-ink,var(--ink)); --cg-soft:var(--glass-card-ink-2,var(--ink-2)); --cg-faint:var(--glass-card-ink-3,var(--ink-3)); --cg-line:var(--glass-card-rule,var(--line)); --cg-ok:light-dark(var(--ok),#2f6b45); --cg-warn:light-dark(var(--warn),#7a5a12); --cg-err:light-dark(var(--err),#96362f); background:var(--glass-card); -webkit-backdrop-filter:blur(24px) saturate(1.6); backdrop-filter:blur(24px) saturate(1.6); border:var(--glass-card-line); box-shadow:var(--glass-card-shadow),var(--glass-card-top); }
@media (hover:hover) {
  .cg-root button.cg-node:hover { border-color:light-dark(#8fa5ae,rgb(15 17 21 / .42)); background:radial-gradient(ellipse 130% 80% at 50% 0%,light-dark(#ffffff5c,#ffffff33),transparent 72%),var(--glass-card); box-shadow:var(--glass-card-shadow),var(--glass-card-top),0 20px 44px -22px light-dark(#3d52471f,#000000b3); }
  .cg-root button.cg-node:hover .cg-badge { color:var(--cg-ink); }
}
.cg-root button.cg-node[aria-pressed="true"] { border-color:light-dark(var(--silver),rgb(15 17 21 / .55)); }
.cg-root button.cg-node .cg-avatar { border-radius:50%; background:linear-gradient(180deg,light-dark(#ffffff8c,rgb(15 17 21 / .07)),light-dark(#ffffff33,rgb(15 17 21 / .03))); border-color:light-dark(#1a232026,rgb(15 17 21 / .16)); color:var(--cg-ink); box-shadow:inset 0 1px 0 light-dark(#ffffffcc,rgb(255 255 255 / .8)),inset 0 -6px 10px -8px light-dark(#1a23201a,rgb(15 17 21 / .10)); }
.cg-root button.cg-node .cg-model-thinking { background:light-dark(rgb(255 255 255 / .06),rgb(15 17 21 / .07)); }
/* 层级三档：运行态在前（重名字、状态胶囊），完成/空闲退后（浅影、名字降一档、动作字转淡），出错才给语义边。 */
.cg-root button.cg-node:is([data-state="SETTLED"],[data-state="IDLE"],[data-state="UNKNOWN"]) { box-shadow:var(--glass-card-shadow-rest,0 8px 16px -12px rgb(0 0 0 / .3)),var(--glass-card-top); }
.cg-root button.cg-node:is([data-state="SETTLED"],[data-state="IDLE"],[data-state="UNKNOWN"]) .cg-name { font-weight:600; }
.cg-root button.cg-node:is([data-state="SETTLED"],[data-state="IDLE"],[data-state="UNKNOWN"]) .cg-action { color:var(--cg-faint); }
.cg-root button.cg-node:is([data-state="RUNNING"],[data-state="TOOL"],[data-state="STARTING"],[data-state="RETRY"],[data-state="APPROVED"]) .cg-badge { color:var(--cg-ink); font-weight:600; }
/* 活跃态的状态点加一圈晕：比加胶囊轻，也不跟「工具中」的转圈弧打架。 */
.cg-root button.cg-node:is([data-state="RUNNING"],[data-state="TOOL"],[data-state="STARTING"],[data-state="RETRY"],[data-state="APPROVED"]) .cg-badge::before { box-shadow:0 0 0 3px light-dark(rgb(15 17 21 / .09),rgb(15 17 21 / .1)); }
.cg-root button.cg-node:is([data-state="ERROR"],[data-state="STOPPED"],[data-state="INTERRUPTED"]) { border-color:light-dark(rgb(162 75 69 / .5),rgb(150 54 47 / .55)); }
/* 选中比悬停再高一档：外扩 2px 光环，静止不改色。 */
.cg-root button.cg-node[aria-pressed="true"] { box-shadow:var(--glass-card-shadow),var(--glass-card-top),0 0 0 2px light-dark(rgb(95 125 138 / .3),rgb(15 17 21 / .16)); }
/* Leader：全页唯一实心亮面，垂直渐变、无斜向高光带。 */
.cg-node[data-leader="true"] { padding:16px 18px; border-radius:20px; border-color:rgb(255 255 255 / .86); background:var(--glass-leader); box-shadow:var(--glass-leader-shadow,inset 0 1px 0 #fff,0 2px 4px rgb(0 0 0 / .18),0 26px 52px -22px rgb(0 0 0 / .5)),inset 0 1px 0 #fff; color:#0f1115; }
.cg-node[data-leader="true"] .cg-avatar { background:rgb(15 17 21 / .05); border-color:rgb(15 17 21 / .10); color:#0f1115; box-shadow:inset 0 1px 0 #fff; }
.cg-node[data-leader="true"] .cg-heading { align-items:baseline; }
.cg-node[data-leader="true"] .cg-name { font:700 20px/25px var(--font-display,"Avenir Next",sans-serif); letter-spacing:-.02em; color:#0f1115; }
.cg-node[data-leader="true"] .cg-role { margin-top:3px; font:500 12.5px/17px var(--font-ui,system-ui,sans-serif); color:rgb(15 17 21 / .64); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.cg-node[data-leader="true"] .cg-badge { color:rgb(15 17 21 / .72); }
.cg-node[data-leader="true"] .cg-action { margin-top:8px; color:#0f1115; font-weight:500; }
.cg-node[data-leader="true"] .cg-model { margin-top:auto; border-top:0; padding-top:8px; color:rgb(15 17 21 / .64); }
.cg-node[data-leader="true"] .cg-model-name { color:rgb(15 17 21 / .64); }
.cg-node[data-leader="true"] .cg-model-thinking { background:rgb(15 17 21 / .06); color:rgb(15 17 21 / .72); }
.cg-stats { display:flex; flex-wrap:wrap; gap:12px; margin-top:8px; font:400 12px/16px var(--font-ui,system-ui,sans-serif); color:rgb(15 17 21 / .64); }
.cg-stat { display:flex; flex:0 0 auto; gap:4px; align-items:baseline; white-space:nowrap; }
.cg-stat b { font:700 15px/20px var(--font-ui,system-ui,sans-serif); color:#0f1115; font-variant-numeric:tabular-nums; }
/* 主舞台的仪表：三段等分，数字放大成整张图的第二重心，段间用一条淡竖线分隔。
 * 只在 Leader 卡上覆盖，成员卡与共用规则不动。 */
.cg-node[data-leader="true"] .cg-stats { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:0; margin-top:12px; }
.cg-node[data-leader="true"] .cg-stat { flex-direction:column; gap:1px; padding-left:10px; border-left:1px solid rgb(15 17 21 / .10); }
.cg-node[data-leader="true"] .cg-stat:first-child { padding-left:0; border-left:0; }
.cg-node[data-leader="true"] .cg-stat b { font:700 22px/24px var(--font-display,"Avenir Next",sans-serif); letter-spacing:-.02em; }
.cg-node[data-leader="true"] .cg-stat span { font:500 11px/14px var(--font-ui,system-ui,sans-serif); letter-spacing:.04em; }
@media (hover:hover) { .cg-node[data-leader="true"]:hover { background:linear-gradient(180deg,#fff,#fcfdff 44%,#f3f5f9 100%),#f9fbfd; } }
.cg-team,.cg-tier { position:absolute; font:500 12px/16px var(--font-ui,system-ui,sans-serif); color:var(--cg-faint); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
/* 分层标签：一条细横线把「在忙的」和「退场的」隔开，字比团队名再淡一档。 */
.cg-tier { display:flex; align-items:center; gap:8px; letter-spacing:.02em; opacity:.8; }
.cg-tier::after { content:""; flex:1 1 auto; height:1px; background:var(--cg-line); }
/* 连线：1.5px 玄银，静止 0.35、活动 0.9；涌动三层共享 240px 周期。 */
.cg-ribbon { fill:none; stroke:url(#cg-link-fade); stroke-width:3.4; stroke-linecap:round; stroke-linejoin:round; opacity:1; transition:opacity var(--d-3,300ms) var(--cg-ease); }
.cg-ribbon[data-live="true"] { opacity:1; }
.cg-edge { stroke:url(#cg-link-fade); stroke-width:3.4; stroke-linecap:round; stroke-linejoin:round; fill:none; }
.cg-edge[data-status="QUEUED"] { stroke:var(--cg-warn); stroke-dasharray:5 5; }
.cg-edge[data-status="FAILED"] { stroke:var(--cg-err); }
.cg-edge[data-status="CANCELED"],.cg-edge[data-status="INTERRUPTED"] { stroke:var(--cg-soft); stroke-dasharray:3 5; }
/* 涌动：借鉴 uiverse.io/loaders/G27XLEO_spotty-chipmunk-84.html 双层同轨光点微晕、
 * uiverse.io/loaders/Z4drus_cowardly-deer-31.html 短脉冲同轴滑行轨迹与
 * uiverse.io/loaders/PhilibertGentien_smart-pug-99.html 渐变弧段结构。
 * 三层共享 240px 空间周期与 2200ms 统一时长（与 FLOW_MS 同步），相位由负 animation-delay 对齐到同一时钟；
 * 柔光层（16+224）与头粒子（3+237）分别前移 16px / 26px 精准锁定在主流光前端。 */
.cg-flow-glow { fill:none; stroke:var(--cg-silver); stroke-width:3.4; stroke-linecap:round; stroke-linejoin:round; stroke-dasharray:16 224; stroke-dashoffset:224; stroke-opacity:0; }
.cg-flow { fill:none; stroke:var(--cg-ink); stroke-width:3.4; stroke-linecap:round; stroke-linejoin:round; stroke-dasharray:48 192; stroke-dashoffset:0; stroke-opacity:0; }
.cg-flow-head { fill:none; stroke:var(--cg-ink); stroke-width:3.4; stroke-linecap:round; stroke-linejoin:round; stroke-dasharray:3 237; stroke-dashoffset:214; stroke-opacity:0; }
.cg-flow[data-active="true"] { stroke-opacity:.95; animation:cg-wave var(--d-flow,2200ms) linear infinite; }
.cg-flow-glow[data-active="true"] { stroke-opacity:.25; animation:cg-wave-glow var(--d-flow,2200ms) linear infinite; }
.cg-flow-head[data-active="true"] { stroke-opacity:1; animation:cg-wave-head var(--d-flow,2200ms) linear infinite; }
.cg-flow[data-burst="true"] { stroke-width:3; stroke-opacity:1; animation:cg-wave var(--d-4,450ms) linear 3; }
.cg-flow-glow[data-burst="true"] { stroke-width:5.8; stroke-opacity:.3; animation:cg-wave-glow var(--d-4,450ms) linear 3; }
.cg-flow-head[data-burst="true"] { stroke-width:3.6; stroke-opacity:1; animation:cg-wave-head var(--d-4,450ms) linear 3; }
.cg-flow[data-muted="true"],.cg-flow-glow[data-muted="true"],.cg-flow-head[data-muted="true"] { stroke-opacity:0; }
.cg-root[data-motion="off"] .cg-flow,.cg-root[data-motion="off"] .cg-flow-glow,.cg-root[data-motion="off"] .cg-flow-head { animation:none; stroke-opacity:0; }
@keyframes cg-wave { from { stroke-dashoffset:240; } to { stroke-dashoffset:0; } }
@keyframes cg-wave-glow { from { stroke-dashoffset:224; } to { stroke-dashoffset:-16; } }
@keyframes cg-wave-head { from { stroke-dashoffset:214; } to { stroke-dashoffset:-26; } }
/* 端子收到 0：光带直接贴到卡边，卡缘不再挂圆点。 */
.cg-port { r:0; fill:var(--cg-silver); stroke:var(--cg-silver); stroke-width:1.25; }
.cg-port[data-live="true"] { fill:var(--cg-silver); stroke:var(--cg-silver); }
/* 方向交给涌动本身；箭头元素留着承载状态色，只是不画出来。 */
.cg-arrow { fill:var(--cg-silver); visibility:hidden; }
.cg-arrow[data-status="QUEUED"] { fill:var(--cg-warn); }
.cg-arrow[data-status="FAILED"] { fill:var(--cg-err); }
.cg-arrow[data-status="CANCELED"],.cg-arrow[data-status="INTERRUPTED"] { fill:var(--cg-soft); }
/* 边标签：半透明磨砂微胶囊，避开黑底块裁切，在日间与夜间画布上都保持轻盈可读。 */
.cg-edge-label { position:absolute; z-index:3; padding:2px 8px; border:1px solid var(--cg-line); border-radius:999px; background:var(--glass-1,rgb(22 24 30 / .72)); -webkit-backdrop-filter:blur(12px) saturate(1.4); backdrop-filter:blur(12px) saturate(1.4); box-shadow:0 2px 8px -3px rgb(0 0 0 / .28); color:var(--cg-soft); font:500 11px/15px var(--font-ui,system-ui,sans-serif); white-space:nowrap; pointer-events:none; }
.cg-edge-label[data-status="QUEUED"] { color:var(--cg-warn); }
.cg-edge-label[data-status="FAILED"] { color:var(--cg-err); }
.cg-ribbon[data-muted="true"],.cg-edge[data-muted="true"],.cg-arrow[data-muted="true"],.cg-port[data-muted="true"] { opacity:.15; }
.cg-ribbon[data-hidden="true"] { stroke-opacity:0; }
.cg-root [data-secondary="true"] { opacity:.72; }
.cg-root .cg-port[data-hidden="true"] { opacity:0; }
.cg-edge-label[data-muted="true"] { opacity:.25; }
/* 图例浮在画布左下角（玻璃一档），不用边框盒子占一条。 */
.cg-legend { position:absolute; left:16px; bottom:16px; z-index:4; display:flex; align-items:center; flex-wrap:wrap; gap:16px; padding:8px 12px; border:1px solid rgb(255 255 255 / .10); border-radius:12px; background:var(--glass-1); box-shadow:var(--elev-1,0 1px 2px rgb(0 0 0 / .4),0 8px 24px -12px rgb(0 0 0 / .6)),inset 0 1px 0 rgb(255 255 255 / .10); -webkit-backdrop-filter:blur(24px) saturate(1.5); backdrop-filter:blur(24px) saturate(1.5); font:500 12px/16px var(--font-ui,system-ui,sans-serif); color:var(--cg-soft); opacity:1; transition:opacity var(--d-2,200ms) var(--cg-ease); }
.cg-root[data-legend="off"] .cg-legend { opacity:0; pointer-events:none; }
.cg-legend span { display:flex; gap:6px; align-items:center; }
.cg-legend i { display:inline-block; width:16px; height:0; border-top:2px solid var(--cg-silver); }
.cg-legend .cg-legend-base { border-top-color:rgb(200 208 220 / .35); }
.cg-legend .cg-legend-flow { border-top-color:var(--cg-silver); }
.cg-legend .cg-legend-message { border-top-width:1.5px; border-color:var(--cg-soft); }
.cg-legend .cg-legend-queued { border-color:var(--cg-warn); border-top-style:dashed; }
.cg-legend .cg-legend-failed { border-color:var(--cg-err); }
.cg-hidden { color:var(--cg-faint); }
.cg-offline { margin-left:auto; color:var(--cg-warn); }
.cg-empty { position:absolute; padding:18px; color:var(--cg-faint); font:400 14px/20px var(--font-ui,system-ui,sans-serif); }
@media(prefers-reduced-motion:reduce) { .cg-node,.cg-back,.cg-stage,.cg-ribbon,.cg-legend { transition:border-color var(--d-2,200ms) var(--cg-ease),opacity var(--d-2,200ms) var(--cg-ease); } button.cg-node:active { transform:none; } .cg-flow,.cg-flow-glow,.cg-flow-head { animation:none; stroke-opacity:0; } .cg-node[data-leader="true"] { animation:none; } }
`;

	function status(value) {
		var key = String(value || "UNKNOWN").toUpperCase().split(" · ")[0];
		if (key.indexOf("RETRY") === 0) return "RETRY";
		return LABELS[key] ? key : "UNKNOWN";
	}
	function shortModel(model) {
		var raw = String(model || "").trim();
		if (!raw) return "";
		var slash = raw.indexOf("/");
		return slash >= 0 && slash < raw.length - 1 ? raw.slice(slash + 1) : raw;
	}
	function setModelMeta(n, model, thinking) {
		var rawModel = String(model || "").trim();
		var rawThinking = String(thinking || "").trim();
		var displayModel = shortModel(rawModel);
		var hasMeta = Boolean(displayModel || rawThinking);
		n.modelRow.hidden = !hasMeta;
		if (!hasMeta) {
			n.modelName.textContent = "";
			n.modelThinking.textContent = "";
			n.modelThinking.hidden = true;
			if (typeof n.modelRow.removeAttribute === "function") n.modelRow.removeAttribute("title");
			else n.modelRow.title = "";
			return "";
		}
		n.modelName.textContent = text(displayModel, 80);
		n.modelName.hidden = !displayModel;
		n.modelThinking.textContent = rawThinking ? text(rawThinking, 24) : "";
		n.modelThinking.hidden = !rawThinking;
		var full = [rawModel, rawThinking].filter(Boolean).join(" · ");
		n.modelRow.title = text(full, 180);
		return full;
	}
	function text(value, limit) { return String(value == null ? "" : value).slice(0, limit || 160); }
	/* 同伴连线：两端都在卡片右缘，控制点统一向右撑开，读作向外让出的一条弧。 */
	function bulgeData(a, b, bulge) {
		return "M" + a[0] + " " + a[1] + " C" + (a[0] + bulge) + " " + a[1] + " " + (b[0] + bulge) + " " + b[1] + " " + b[0] + " " + b[1];
	}
	function bulgeAt(a, b, bulge, t) {
		var c1 = [a[0] + bulge, a[1]], c2 = [b[0] + bulge, b[1]], mt = 1 - t;
		return [mt * mt * mt * a[0] + 3 * mt * mt * t * c1[0] + 3 * mt * t * t * c2[0] + t * t * t * b[0], mt * mt * mt * a[1] + 3 * mt * mt * t * c1[1] + 3 * mt * t * t * c2[1] + t * t * t * b[1]];
	}
	/* 箭头按真实切线画，使用小巧锐利的燕尾窄角箭头，竖向同伴连线也能指对方向。 */
	function arrowMarks(tip, near) {
		var ux = tip[0] - near[0], uy = tip[1] - near[1], len = Math.sqrt(ux * ux + uy * uy) || 1;
		ux /= len; uy /= len;
		var bx = tip[0] - ux * 7.2, by = tip[1] - uy * 7.2, nx = tip[0] - ux * 5.2, ny = tip[1] - uy * 5.2, px = -uy * 2.8, py = ux * 2.8;
		return tip[0].toFixed(1) + "," + tip[1].toFixed(1) + " " + (bx + px).toFixed(1) + "," + (by + py).toFixed(1) + " " + nx.toFixed(1) + "," + ny.toFixed(1) + " " + (bx - px).toFixed(1) + "," + (by - py).toFixed(1);
	}
	/* 主从曲线：始终输出单段标准三次贝塞尔（M sx sy C c1x c1y c2x c2y ex ey），
	 * 兼容 Dashboard 渲染契约，同时把 route() 提供的 trunkX 走廊真正编进控制点几何：
	 * - 有明确纵向落差（|dy| >= 18）时，起止控制点严格保持水平切线（c1y === a.y, c2y === b.y），
	 *   并以 trunkX（含各成员 laneShift）为对称轴张开 c1x = tx + h * dir、c2x = tx - h * dir，
	 *   其中 h <= sqrt(leftSpan * rightSpan) * 0.36 保证 x(t) 严格单调无回折，
	 *   中段陡峭穿过各自车道对应的 trunk 走廊，还原「水平出主卡 → 沿走廊竖向分流 → 水平进成员卡」的走向；
	 * - 纵向落差很小（|dy| < 18，含单成员或居中成员 dy === 0）时，单段水平切线会退化成直线；
	 *   此时按拱高下限（14–24px，按跨度与 |dy| 平滑缩放）给控制点施加柔和的 y 拱弧，水平位置随 trunkX 两侧分布，
	 *   保证肉眼清晰可见弧度且不与其他成员线碰撞。 */
	function fmtNum(v) {
		var n = Math.round(v * 100) / 100;
		return Object.is(n, -0) ? "0" : String(n);
	}
	function trunkControlPoints(a, b, trunkX, bowSign) {
		var dx = b[0] - a[0], dy = b[1] - a[1], absDx = Math.abs(dx), absDy = Math.abs(dy);
		var dir = dx >= 0 ? 1 : -1;
		var minX = Math.min(a[0], b[0]), maxX = Math.max(a[0], b[0]);
		var margin = Math.min(14, absDx * 0.18);
		var rawTrunk = typeof trunkX === "number" && isFinite(trunkX) ? trunkX : (a[0] + b[0]) / 2;
		var tx = absDx > margin * 2 ? Math.min(maxX - margin, Math.max(minX + margin, rawTrunk)) : (a[0] + b[0]) / 2;
		var leftSpan = Math.abs(tx - a[0]), rightSpan = Math.abs(b[0] - tx);
		if (absDy < 18) {
			var span = Math.max(24, absDx);
			var bow = Math.min(24, Math.max(14, span * 0.14)) * (1 - absDy / 28);
			var sign = bowSign || (dy < 0 ? -1 : 1);
			var arch = bow * sign;
			var c1x = a[0] + Math.max(14, leftSpan * 0.72) * dir;
			var c2x = b[0] - Math.max(14, rightSpan * 0.72) * dir;
			var midY0 = (a[1] + b[1]) / 2;
			var c1y = absDy > 0 ? midY0 + arch : a[1] + arch;
			var c2y = absDy > 0 ? midY0 + arch : b[1] + arch;
			return { p0: a, c1: [c1x, c1y], c2: [c2x, c2y], p3: b, trunkX: tx };
		}
		var pull = Math.min(Math.min(leftSpan, rightSpan) * 0.45, Math.sqrt(leftSpan * rightSpan) * 0.36);
		var sc1x = tx + pull * dir;
		var sc2x = tx - pull * dir;
		return { p0: a, c1: [sc1x, a[1]], c2: [sc2x, b[1]], p3: b, trunkX: tx };
	}
	/* 圆角折线：紧凑模式要「下—左—下—右」四个折点，贝塞尔做不出直角走廊，
	 * 这里逐段倒角，半径不超过相邻两段长度的一半。 */
	function elbowData(points, radius) {
		var d = "M" + fmtNum(points[0][0]) + " " + fmtNum(points[0][1]);
		for (var i = 1; i < points.length - 1; i++) {
			var p = points[i - 1], c = points[i], n = points[i + 1];
			var v1x = c[0] - p[0], v1y = c[1] - p[1], v2x = n[0] - c[0], v2y = n[1] - c[1];
			var l1 = Math.sqrt(v1x * v1x + v1y * v1y), l2 = Math.sqrt(v2x * v2x + v2y * v2y);
			if (!l1 || !l2) continue;
			var r = Math.min(radius, l1 / 2, l2 / 2);
			var ax = c[0] - (v1x / l1) * r, ay = c[1] - (v1y / l1) * r;
			var bx = c[0] + (v2x / l2) * r, by = c[1] + (v2y / l2) * r;
			d += " L" + fmtNum(ax) + " " + fmtNum(ay) + " Q" + fmtNum(c[0]) + " " + fmtNum(c[1]) + " " + fmtNum(bx) + " " + fmtNum(by);
		}
		var last = points[points.length - 1];
		return d + " L" + fmtNum(last[0]) + " " + fmtNum(last[1]);
	}
	/* 折线按长度取中点，标签放在走廊竖段中间。 */
	function polyMid(points) {
		var total = 0, lens = [];
		for (var i = 1; i < points.length; i++) { var l = Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]); lens.push(l); total += l; }
		var half = total / 2;
		for (var j = 0; j < lens.length; j++) {
			if (half <= lens[j] && lens[j] > 0) { var t = half / lens[j]; return [points[j][0] + (points[j + 1][0] - points[j][0]) * t, points[j][1] + (points[j + 1][1] - points[j][1]) * t]; }
			half -= lens[j];
		}
		return points[points.length - 1];
	}
	function segEval(seg, t) {
		var mt = 1 - t;
		return [
			mt * mt * mt * seg.p0[0] + 3 * mt * mt * t * seg.c1[0] + 3 * mt * t * t * seg.c2[0] + t * t * t * seg.p3[0],
			mt * mt * mt * seg.p0[1] + 3 * mt * mt * t * seg.c1[1] + 3 * mt * t * t * seg.c2[1] + t * t * t * seg.p3[1],
		];
	}
	function curveData(a, b, trunkX, bowSign) {
		var s = trunkControlPoints(a, b, trunkX, bowSign);
		return "M" + fmtNum(s.p0[0]) + " " + fmtNum(s.p0[1]) + " C" + fmtNum(s.c1[0]) + " " + fmtNum(s.c1[1]) + " " + fmtNum(s.c2[0]) + " " + fmtNum(s.c2[1]) + " " + fmtNum(s.p3[0]) + " " + fmtNum(s.p3[1]);
	}
	function cubicAt(a, b, t, trunkX, bowSign) {
		return segEval(trunkControlPoints(a, b, trunkX, bowSign), t);
	}
	/* 归属底轨与通信轨同轴同曲线（stroke 描边），以 M <startX> <startY> 开头，不再另画偏移轮廓。 */
	function ribbonData(a, b, trunkX, bowSign) {
		return curveData(a, b, trunkX, bowSign);
	}
	/* 沿弦渐隐：光带两端各收 26px，线在卡边不会一刀截断。用的是 mask，不改几何、不改 stroke，
	 * 所以 d 与状态配色都原样；角度按两端连线取，陡峭的长弧中段才不会被横向遮罩吃掉。
	 * 收边距离取定值而不是百分比：短线上按百分比扣会扣掉一大半，看起来像没接到卡片。 */
	function taperMask(a, b) {
		var dx = b[0] - a[0], dy = b[1] - a[1];
		var chord = Math.sqrt(dx * dx + dy * dy);
		if (!chord || !isFinite(chord)) return "";
		var pct = Math.max(8, Math.min(26, Math.round(2600 / chord)));
		var deg = Math.atan2(dx, -dy) * 180 / Math.PI;
		return "linear-gradient(" + deg.toFixed(1) + "deg, transparent 0%, #000 " + pct + "%, #000 " + (100 - pct) + "%, transparent 100%)";
	}
	function applyTaper(element, a, b) {
		if (!element || !element.style) return;
		var mask = taperMask(a, b);
		if (!mask) return;
		element.style.maskImage = mask;
		element.style.webkitMaskImage = mask;
	}

	/* 纯函数：输入容器宽与未缩放的图宽，输出 clamp(容器宽 / 图宽, 0.64, 1)，无副作用。
	 * 半屏桌面允许整幅双列图缩至 64%，移动端由 COMPACT_BREAK 切到单列；向下取整避免亚像素横向滚动条。 */
	function fitScale(containerWidth, canvasWidthValue) {
		var box = Number(containerWidth), canvas = Number(canvasWidthValue);
		if (!(box > 0) || !(canvas > 0)) return FIT_MAX;
		var exact = Math.floor((box / canvas) * FIT_STEPS) / FIT_STEPS;
		return Math.min(FIT_MAX, Math.max(FIT_FLOOR, exact));
	}

	/* 纯函数：画布宽 = max(容器宽, 双列图所需最小宽度)，再限制最大宽度；缩放层负责适配窄窗口。
	 * 紧凑布局是纵向排列、卡宽跟容器走。宽度未知（未挂载）时取上限。 */
	function canvasWidth(containerWidth, compact) {
		var box = Number(containerWidth), min = compact ? COMPACT_MIN : CANVAS_MIN, max = compact ? COMPACT_MAX : CANVAS_MAX;
		if (!(box > 0) || !isFinite(box)) return max;
		return Math.min(max, Math.max(min, Math.floor(box)));
	}

	/* 纯函数：画布宽 → 各列坐标。宽屏是写死的「Leader 260 + 走廊 160 + 成员 300」，
	 * 整组在画布中水平居中；紧凑是单列，两卡都是 100% 宽（左右各 16 留白）。 */
	function graphMetrics(width, compact) {
		var w = Number(width) > 0 ? Math.round(Number(width)) : (compact ? COMPACT_MAX : CANVAS_MAX);
		if (compact) {
			var padX = Math.min(24, Math.max(12, Math.round(w * 0.04)));
			/* 左缘让出走廊，卡片整体右移；走廊中心给连线走，右侧留白与左侧对称。 */
			var cardX = padX + COMPACT_GUTTER, cardW = w - padX - cardX;
			return { width: w, compact: true, leaderX: cardX, leaderW: cardW, leaderRight: w - padX, memberX: cardX, memberW: cardW, memberRight: w - padX, trunk: Math.round(w / 2), gutter: padX + Math.round(COMPACT_GUTTER / 2) };
		}
		var groupW = GROUP_W;
		var leaderX = Math.max(0, Math.round((w - groupW) / 2));
		var leaderW = LEADER_W, memberW = MEMBER_W;
		var memberX = leaderX + leaderW + COLUMN_GAP;
		return { width: w, compact: false, leaderX: leaderX, leaderW: leaderW, leaderRight: leaderX + leaderW, memberX: memberX, memberW: memberW, memberRight: memberX + memberW, trunk: leaderX + leaderW + Math.round(COLUMN_GAP / 2) };
	}

	function create(root, options) {
		if (!root || typeof root.appendChild !== "function") throw new TypeError("CollaborationGraph.create 需要根节点");
		var opts = options || {}, doc = root.ownerDocument || global.document;
		var now = opts.now || function () { return Date.now(); };
		var timeout = opts.setTimer || global.setTimeout.bind(global), cancelTimeout = opts.clearTimer || global.clearTimeout.bind(global);
		var nodes = new Map(), messages = new Map(), edges = new Map(), seen = new Set(), bursts = new Map();
		var selected = null, visible = true, connected = true, destroyed = false, expiry = null;
		var leader = { status: "UNKNOWN", tools: [] }, layoutKey = "", geometry = null, statsKey = "", fit = { scale: 1, width: 0, height: 0 };
		var lanes = new Map(), laneSig = "", hiddenCount = 0, hiddenTeams = new Map();
		var mql = typeof global.matchMedia === "function" ? global.matchMedia("(prefers-reduced-motion: reduce)") : null;
		var motion = opts.reducedMotion === undefined ? !(mql && mql.matches) : !opts.reducedMotion;

		function el(tag, cls, content) { var n = doc.createElement(tag); if (cls) n.className = cls; if (content != null) n.textContent = content; return n; }
		function svg(tag, cls) { var n = doc.createElementNS(SVG, tag); if (cls) n.setAttribute("class", cls); return n; }
		var shell = el("section", "cg-root"), style = el("style"), scroll = el("div", "cg-scroll"), frame = el("div", "cg-frame"), canvas = el("div", "cg-canvas"), lines = svg("svg", "cg-lines");
		/* uiverse.io/loaders/G27XLEO_spotty-chipmunk-84.html 柔光模糊滤镜，纯中性白瓷光晕；
		 * 使用 userSpaceOnUse 并在 layout() 同步画布包围区域，防止严格水平路径（height===0）在浏览器中被 objectBoundingBox 裁为空图。 */
		var defs = svg("defs"), glowFilter = svg("filter"), glowBlur = svg("feGaussianBlur");
		glowFilter.setAttribute("id", "cg-platinum-glow");
		glowFilter.setAttribute("filterUnits", "userSpaceOnUse");
		glowFilter.setAttribute("x", "-24"); glowFilter.setAttribute("y", "-24");
		glowFilter.setAttribute("width", "1028"); glowFilter.setAttribute("height", "488");
		glowBlur.setAttribute("stdDeviation", "1.6");
		glowFilter.appendChild(glowBlur); defs.appendChild(glowFilter);
		/* 连线渐变：从 Leader 侧 85% 亮到成员侧 18%，方向交给渐变，不再用箭头。
		 * 颜色走 --cg-silver，日间／夜间自动跟着换。 */
		var linkFade = doc.createElementNS("http://www.w3.org/2000/svg", "linearGradient");
		linkFade.setAttribute("id", "cg-link-fade");
		linkFade.setAttribute("x1", "0"); linkFade.setAttribute("y1", "0");
		linkFade.setAttribute("x2", "1"); linkFade.setAttribute("y2", "0");
		[["0", "0.86"], ["1", "0.56"]].forEach(function (stop) {
			var node = doc.createElementNS("http://www.w3.org/2000/svg", "stop");
			node.setAttribute("offset", stop[0]);
			node.setAttribute("stop-opacity", stop[1]);
			node.style.stopColor = "var(--cg-silver, #c8d0dc)";
			linkFade.appendChild(node);
		});
		defs.appendChild(linkFade); lines.appendChild(defs);
		/* 九层固定分组：节点层（归属轨/锚点 → 柔光晕 → 常驻流光 → 头粒子）与边层（通信关系 → 脉冲柔光 → 脉冲主束 → 脉冲头粒子 → 箭头）分离，重排不误删边脉冲。 */
		var gBases = svg("g", "cg-layer"), gFlowGlows = svg("g", "cg-layer"), gFlows = svg("g", "cg-layer"), gFlowHeads = svg("g", "cg-layer"), gEdges = svg("g", "cg-layer"), gBurstGlows = svg("g", "cg-layer"), gBursts = svg("g", "cg-layer"), gBurstHeads = svg("g", "cg-layer"), gHeads = svg("g", "cg-layer");
		gFlowGlows.setAttribute("filter", "url(#cg-platinum-glow)");
		gBurstGlows.setAttribute("filter", "url(#cg-platinum-glow)");
		[gBases, gFlowGlows, gFlows, gFlowHeads, gEdges, gBurstGlows, gBursts, gBurstHeads, gHeads].forEach(function (g) { lines.appendChild(g); });
		function clearGroup(g) { while (g.firstChild) g.firstChild.remove(); }
		style.nonce = opts.nonce || (doc.currentScript && doc.currentScript.nonce) || "";
		style.textContent = CSS;
		shell.setAttribute("aria-label", "Agent 协作图");
		scroll.setAttribute("tabindex", "0"); scroll.setAttribute("aria-label", "协作图画布，可上下左右滚动");
		lines.setAttribute("aria-hidden", "true");
		canvas.appendChild(lines); frame.appendChild(canvas); scroll.appendChild(frame); shell.appendChild(style); shell.appendChild(scroll);
		/* 键盘导航：方向键按几何位置在成员卡之间移动焦点，Home/End 到头尾。
		 * 协作图是二维布局，按 Tab 顺序走会和眼睛看到的顺序错位，所以补一条方向键路径。 */
		canvas.addEventListener("keydown", function (e) {
			var keys = ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End"];
			if (keys.indexOf(e.key) < 0) return;
			var list = Array.prototype.slice.call(canvas.querySelectorAll("button.cg-node"));
			if (list.length < 2) return;
			var here = list.indexOf(doc.activeElement);
			if (here < 0) return;
			e.preventDefault();
			var target = null;
			if (e.key === "Home") target = list[0];
			else if (e.key === "End") target = list[list.length - 1];
			else {
				var box = list[here].getBoundingClientRect();
				var cx = box.left + box.width / 2, cy = box.top + box.height / 2, horizontal = e.key === "ArrowLeft" || e.key === "ArrowRight";
				var best = Infinity;
				list.forEach(function (node, i) {
					if (i === here) return;
					var b = node.getBoundingClientRect(), dx = (b.left + b.width / 2) - cx, dy = (b.top + b.height / 2) - cy;
					var along = e.key === "ArrowDown" ? dy : e.key === "ArrowUp" ? -dy : e.key === "ArrowRight" ? dx : -dx;
					if (along < 8) return;                       /* 只在该方向找 */
					var score = along + (horizontal ? Math.abs(dy) : Math.abs(dx)) * 1.6;  /* 斜向的罚一点，保持顺手 */
					if (score < best) { best = score; target = node; }
				});
			}
			if (target) target.focus();
		});
		var legend = el("div", "cg-legend"), offline = el("span", "cg-offline"), hiddenNote = el("span", "cg-hidden");
		[['cg-legend-base', "归属"], ["cg-legend-flow", "活动"], ["cg-legend-message", "真实通信"], ["cg-legend-queued", "排队"], ["cg-legend-failed", "失败"]].forEach(function (item) { var span = el("span"); span.appendChild(el("i", item[0])); span.appendChild(el("span", "", item[1])); legend.appendChild(span); });
		legend.appendChild(hiddenNote); legend.appendChild(offline); shell.appendChild(legend); root.appendChild(shell);

		function makeNode(key, isLeader) {
			var button = el(isLeader ? "div" : "button", "cg-node");
			var heading = el("div", "cg-heading");
			var avatar = el("span", "cg-avatar");
			var name = el("span", "cg-name");
			var badge = el("span", "cg-badge");
			/* 成员卡的角色是名字右侧的淡字（不再是描边胶囊）；主卡保留独立一行，因为它是句子而不是标签。 */
			var role = el(isLeader ? "div" : "span", isLeader ? "cg-role" : "cg-role-tag");
			var stage = el("div", "cg-stage");
			var action = el("div", "cg-action");
			var modelRow = el("div", "cg-model"), modelName = el("span", "cg-model-name"), modelThinking = el("span", "cg-model-thinking");
			paintAvatar(avatar, isLeader ? "leader" : "member");
			avatar.hidden = isLeader;
			heading.appendChild(avatar);
			heading.appendChild(name);
			if (!isLeader) heading.appendChild(role);
			heading.appendChild(badge);
			button.appendChild(heading);
			if (isLeader) button.appendChild(role);
			var stats = null, statValues = [];
			if (isLeader) {
				stats = el("div", "cg-stats");
				[["成员", "0"], ["进行中", "0"], ["排队", "0"]].forEach(function (pair) {
					var item = el("span", "cg-stat"), value = el("b", "", pair[1]);
					item.appendChild(value); item.appendChild(el("span", "", pair[0]));
					stats.appendChild(item); statValues.push(value);
				});
			}
			stage.appendChild(action);
			button.appendChild(stage);
			/* 主卡的计数排在动作之下：DOM 顺序与视觉顺序一致（动作是主行，计数是脚注），不用 CSS order 倒置。 */
			if (stats) button.appendChild(stats);
			modelRow.appendChild(modelName); modelRow.appendChild(modelThinking); modelRow.hidden = true;
			button.appendChild(modelRow);
			button.dataset.leader = String(isLeader);
			button.dataset.key = key;
			if (!isLeader) {
				button.type = "button";
				button.setAttribute("aria-pressed", "false");
				button.addEventListener("click", function () { setSelected(key); if (opts.onSelect) opts.onSelect(key, button); });
			}
			var back = el("div", "cg-back");
			back.dataset.leader = String(isLeader);
			back.setAttribute("aria-hidden", "true");
			canvas.appendChild(back); canvas.appendChild(button);
			return { back: back, key: key, element: button, name: name, avatar: avatar, badge: badge, role: role, modelRow: modelRow, modelName: modelName, modelThinking: modelThinking, action: action, stage: stage, stats: stats, statValues: statValues, raw: {}, box: null, bases: [], ports: [], flow: null, flowGlow: null, flowHead: null };
		}
		/* 头像用符号，不用名字首字母：成员是机器人头，Leader 是冠冕。
		 * 24 框、1.6 描边、圆头，跟全站图标同规格。 */
		var AVATAR_ICONS = {
			leader: "M4.8 16.6h14.4M5.6 16.6 4.1 8.2l4.6 3.1L12 5.9l3.3 5.4L20 8.2l-1.5 8.4",
			member: "M12 3.6v2.2M7.7 5.8h8.6A2.6 2.6 0 0 1 18.9 8.4v6a2.6 2.6 0 0 1-2.6 2.6H7.7A2.6 2.6 0 0 1 5.1 14.4v-6A2.6 2.6 0 0 1 7.7 5.8zM9.5 10.9v1.5M14.5 10.9v1.5"
		};
		function paintAvatar(span, kind) {
			span.textContent = "";
			var icon = doc.createElementNS(SVG, "svg");
			icon.setAttribute("viewBox", "0 0 24 24");
			icon.setAttribute("aria-hidden", "true");
			icon.setAttribute("focusable", "false");
			var path = doc.createElementNS(SVG, "path");
			path.setAttribute("d", AVATAR_ICONS[kind] || AVATAR_ICONS.member);
			icon.appendChild(path);
			span.appendChild(icon);
		}
		var main = makeNode("@leader", true), empty = el("div", "cg-empty", "暂无成员。注册团队后在此显示。");
		canvas.appendChild(empty);
		var headings = [];

		function setBadge(n, value) {
			var s = status(value); n.badge.textContent = LABELS[s]; n.badge.dataset.state = s; n.element.dataset.state = s;
			if (n !== main) { var tier = REST[s] === 1 ? "rest" : "live"; n.element.dataset.tier = tier; n.back.dataset.tier = tier; }
			return s;
		}
		function isRest(n) { return n.element.dataset.tier === "rest"; }
		/* 视觉顺序：按团队分组，每组内活跃成员在前、退场成员在后（各自保持名册序），
		 * 与 layout() 的实际从上到下卡片顺序完全一致，避免多团队混排时连线锚点错位打叉。 */
		var order = [];
		function visualOrder() {
			var byTeam = new Map();
			nodes.forEach(function (n, key) {
				var team = n.raw.team || "default";
				if (!byTeam.has(team)) byTeam.set(team, { live: [], rest: [] });
				(isRest(n) ? byTeam.get(team).rest : byTeam.get(team).live).push(key);
			});
			var out = [];
			byTeam.forEach(function (bucket) { out = out.concat(bucket.live, bucket.rest); });
			return out;
		}
		function isActive(n) { return ACTIVE[n.element.dataset.state] === 1; }
		/* 动作分两级返回：main 是阶段（14px），tool 是工具名（12px 淡字）。两者拼回的字面量与
		 * 改动前一致，测试断言的文案不用变；工具名只在确实带工具的阶段才拆出来。 */
		function actionFor(raw, s) {
			var comm = raw.communication;
			if (comm && comm.active) return { main: "回答同伴" + (comm.label && comm.label !== "回答同伴" ? " · " + text(comm.label, 40) : ""), tool: comm.detail && /^工具|执行工具/.test(comm.label) ? text(comm.detail, 40) : "" };
			if (s === "STARTING") return { main: "准备成员会话" };
			if (s === "ERROR") return { main: "本轮运行出错" };
			if (s === "STOPPED" || s === "INTERRUPTED") return { main: raw.control && raw.control.canResume ? "手动暂停，等待继续" : "本轮已中断" };
			if (s === "APPROVED") return { main: "已授权，尚未开工" };
			if (s === "IDLE" || s === "SETTLED") return { main: "当前无活动任务" };
			if (s === "UNKNOWN") return { main: "暂无实时状态" };
			if (s === "RETRY") return { main: "自动重试中" };
			if (raw.action) return { main: text(raw.action, 96) };
			var activities = raw.activities || (raw.state && raw.state.activities) || [];
			var phases = ["思考中", "执行工具", "工具完成", "工具失败", "压缩上下文"];
			for (var i = activities.length - 1; i >= 0; i--) { var a = activities[i]; if (phases.indexOf(a.label) >= 0) return { main: text(a.label, 96), tool: a.detail && /^工具|执行工具/.test(a.label) ? text(a.detail, 40) : "" }; }
			return { main: "等待阶段事件" };
		}
		/* 阶段与工具名合成一行：阶段留在正文，工具名收进一个更小更淡的 span。
		 * 每次先写 textContent（真 DOM 里会清掉上一条的 span），再追加新的工具名。 */
		function setAction(n, mainText, tool) {
			n.action.textContent = mainText;
			n.action.title = tool ? mainText + " · " + tool : mainText;
			if (tool) n.action.appendChild(el("span", "cg-action-tool", " · " + tool));
		}
		function updateNode(n, raw) {
			n.raw = raw;
			n.name.textContent = text(raw.id || raw.name, 100);
			paintAvatar(n.avatar, "member");
			n.role.textContent = text(raw.role || "团队成员", 180);
			var modelFull = setModelMeta(n, raw.model, raw.thinking);
			var s = setBadge(n, raw.communication && raw.communication.active ? raw.communication.status : raw.status || (raw.state && raw.state.status));
			var act = actionFor(raw, s);
			setAction(n, act.main, act.tool);
			n.name.title = n.name.textContent; n.role.title = n.role.textContent;
			/* 退场矮卡把职责/动作/模型行都收了起来，读屏也别再念它们，否则念出的内容和看到的不一致。 */
			n.element.setAttribute("aria-label", (isRest(n) ? [n.name.textContent, LABELS[s]] : [n.name.textContent, LABELS[s], modelFull, n.action.title]).concat("展开详情").filter(Boolean).join("，"));
		}
		function renderStats() {
			var active = 0, queued = 0;
			nodes.forEach(function (n) { if (isActive(n)) active++; });
			messages.forEach(function (m) { if (m.status === "QUEUED") queued++; });
			var key = (nodes.size + hiddenCount) + "/" + active + "/" + queued;
			if (key === statsKey || !main.statValues.length) return;
			statsKey = key;
			main.statValues[0].textContent = String(nodes.size + hiddenCount);
			main.statValues[1].textContent = String(active);
			main.statValues[2].textContent = String(queued);
		}
		function renderLeader() {
			main.name.textContent = "Leader"; main.role.textContent = "主会话 · 团队调度与回报";
			setModelMeta(main, connected ? leader.model : "", connected ? leader.thinking : "");
			var s = setBadge(main, connected ? leader.status : "UNKNOWN");
			setAction(main, !connected ? "连接中断，等待快照恢复" : s === "TOOL" ? "工具 · " + ((leader.tools || []).slice(0, 2).map(function (t) { return text(t, 30); }).join(" / ") || "执行中") : s === "RUNNING" ? "处理当前回合" : s === "IDLE" ? "等待下一步" : "暂无主会话状态");
			offline.textContent = !connected ? "断连 · 动效已停止" : "";
			renderStats();
		}
		function setBox(n, x, y, width, height) { n.box = { x: x, y: y, width: width, height: height }; var style = { left: x + "px", top: y + "px", width: width + "px", height: height + "px" }; Object.assign(n.element.style, style); Object.assign(n.back.style, style); }
		/* 内容高：scrollHeight 含内边距但不含边框，而 setBox 写的是 border-box 高，补回 2px；
		 * 量不到（未挂载、假 DOM）时退回给定高度，不会凭空长高。 */
		function contentHeight(element, fallback) {
			var value = Math.ceil(Number(element.scrollHeight) || 0);
			return value > 0 ? value + 2 : fallback;
		}
		/* 主卡内容（名字、副标题、动作、三项计数、模型）在窄画布里会换成多行：内容超过已有高度时
		 * 要重排一次把卡片长高，否则那几行只能靠压缩自己挤进固定高度。
		 * 固定高度下 flex 列的 scrollHeight 在部分浏览器会漏掉 bottom padding，临时放开 height 量 offsetHeight；
		 * 量不到（假 DOM）时退回 contentHeight。 */
		function naturalLeaderHeight() {
			var prev = main.element.style.height;
			main.element.style.height = "auto";
			var natural = Math.ceil(Number(main.element.offsetHeight) || 0);
			main.element.style.height = prev;
			return natural > 0 ? natural : contentHeight(main.element, LEADER_H);
		}
		function leaderOverflow() {
			return !!main.box && naturalLeaderHeight() > main.box.height + 0.5;
		}
		/* 成员卡也要按内容长高：模型名换行后内容会超过 CARD_H。
		 * 先统一放宽、再逐张读、最后还原，避免每张卡各冲刷一次布局。 */
		function naturalHeights() {
			var entries = [], heights = new Map();
			nodes.forEach(function (n, key) { entries.push([n, key, n.element.style.height]); n.element.style.height = "auto"; });
			entries.forEach(function (entry) {
				var natural = Math.ceil(Number(entry[0].element.offsetHeight) || 0);
				heights.set(entry[1], natural > 0 ? natural : contentHeight(entry[0].element, minHeight(entry[0])));
			});
			entries.forEach(function (entry) { entry[0].element.style.height = entry[2]; });
			return heights;
		}
		/* 命中缓存的补重排：内容长高（模型名换行）或长高后又变矮（换了短模型名）都要重排一次，
		 * 否则卡片要么盖住下一张，要么白留一块高出来的空白。 */
		function memberOverflow() {
			var heights = naturalHeights(), changed = false;
			nodes.forEach(function (n) {
				if (changed || !n.box) return;
				var natural = heights.get(n.key) || 0;
				if (natural > n.box.height + 0.5) changed = true;
				else if (n.box.height > minHeight(n) + 0.5 && natural < n.box.height - 0.5) changed = true;
			});
			return changed;
		}
		function minHeight(n) { return isRest(n) ? REST_H : CARD_H; }
		/* 量的是滚动区的内容宽：未挂载（宽 0）时回退到 root。 */
		function viewportWidth() { return scroll.clientWidth || root.clientWidth || 0; }
		/* 缩放只作用在同时装着节点与线条的 canvas 上（origin 左上），节点、线条、标签都还在
		 * 未缩放的坐标系里布点；transform 不改布局，所以 frame 要显式拿到缩放后的宽高。 */
		function applyFit() {
			if (!geometry) return;
			var scale = fitScale(viewportWidth(), geometry.width);
			var width = geometry.width * scale, height = geometry.height * scale;
			if (scale === fit.scale && width === fit.width && height === fit.height) return;
			fit = { scale: scale, width: width, height: height };
			canvas.style.transformOrigin = "0 0";
			canvas.style.transform = "scale(" + scale + ")";
			frame.style.width = width + "px";
			frame.style.height = height + "px";
			shell.dataset.scale = String(scale);
		}
		function layout(force) {
			/* 紧凑断点按图表容器本身判断：≤450px 才纵向单列；半屏桌面可缩放保留双列。 */
			var compact = (root.clientWidth || 1000) < COMPACT_BREAK;
			var width = canvasWidth(viewportWidth() || root.clientWidth, compact), box = graphMetrics(width, compact);
			/* 用 root 的高而不是滚动区的高：滚动区是「画布撑开」的，量它会形成自反馈；
			 * root 有 min-height 兜底，量它才能收敛到稳定值。量到的容器高也是密度阶梯的唯一依据，
			 * 进缓存键：只改窗口高、宽度不变时同样要重排一次。 */
			var measured = Math.ceil(Number(root.clientHeight) || 0);
			var minH = Math.max(440, measured);
			order = visualOrder();
			/* 图例在窄屏可能折行：它的高度决定底部留白，必须进缓存键，否则折行后不会重排。 */
			var key = (compact ? "s" + legend.offsetHeight : "l") + width + "@" + minH + order.map(function (k) { return k + (isRest(nodes.get(k)) ? "~" : ""); }).join("\u0001");
			/* 成员与画布宽都没变时 layoutKey 命中，只重算缩放，不重建节点与线条；
			 * 只有主卡或成员卡内容偷偷长高（计数换行、模型名换行）时补一次重排。 */
			if (!force && key === layoutKey && !leaderOverflow() && !memberOverflow()) { applyFit(); return; }
			layoutKey = key; stopBursts();
			headings.forEach(function (h) { h.remove(); }); headings = [];
			var memberX = box.memberX, memberW = box.memberW, groups = new Map();
			order.forEach(function (k) { var n = nodes.get(k), team = n.raw.team || "default"; if (!groups.has(team)) groups.set(team, []); groups.get(team).push(n); });
			/* 先给 Leader 与成员卡落定列宽，再一次性量各自自然高：
			 * 紧凑模式下 Leader 在最上、成员在下方，必须先拿到真实 leaderH 再算成员起点 cursor，
			 * 否则 Leader 内容折行增高时会盖住第一张成员卡。 */
			main.element.style.width = box.leaderW + "px";
			var leaderH = Math.max(LEADER_H, naturalLeaderHeight());
			nodes.forEach(function (n) { n.element.style.width = memberW + "px"; });
			var heights = naturalHeights();
			/* 纵向排布（紧凑模式里 Leader 在最上，成员依次往下）：先算相对位置，最后整体垂直居中。 */
			function buildSlots(gap) {
				var cursor = compact ? leaderH + STACK_GAP : 0, list = [];
				groups.forEach(function (members, team) {
					/* 只有多团队时才在成员列上方标团队名；单团队由画布左上角标题承担。 */
					if (groups.size > 1) {
						list.push({ heading: text(team, 100) + " · " + (members.length + (hiddenTeams.get(team) || 0)) + " 位成员", y: cursor });
						cursor += compact ? 28 : (gap <= 8 ? 16 : gap <= 16 ? 28 : 38);
					}
					var restCount = members.filter(isRest).length, liveCount = members.length - restCount, prevRest = false;
					members.forEach(function (n) {
						var rest = isRest(n);
						/* 活跃与退场之间插一条分组标签；全员都退场时不加，免得标签悬在 Leader 对面。 */
						if (rest && !prevRest && liveCount > 0) {
							cursor += 8 - gap + REST_GAP;
							list.push({ heading: "已完成 · 空闲 " + restCount, tier: true, y: cursor });
							cursor += compact ? 28 : TIER_LABEL_H - 8;
						}
						var h = Math.max(minHeight(n), heights.get(n.key) || 0);
						list.push({ node: n, y: cursor, h: h });
						cursor += h + (rest ? REST_GAP : gap);
						prevRest = rest;
					});
					if (prevRest) cursor += gap - REST_GAP;
					cursor += 8;
				});
				return { slots: list, contentH: Math.max(REST_H, cursor - gap - 8) };
			}
			/* 先按设计密度排；无论是宽屏 4+ 活跃成员还是紧凑模式被压成窄列，只要容器给出了硬高且一屏放不下，
			 * 就顺着对应密度阶梯逐档收紧间距与上下留白，让 Leader 与全部成员尽量同屏不滚。 */
			var ladder = compact ? COMPACT_DENSITY : WIDE_DENSITY;
			var density = 0, plan = buildSlots(ladder[0][0]);
			/* 紧凑时图例位于卡片列下方，需要真实留出图例带；宽屏图例在左下角，仅通过 Leader 上移避让，不挤成员列。 */
			var legendH = legend.offsetHeight > 0 ? legend.offsetHeight : LEGEND_FALLBACK_H;
			var legendPad = compact ? legendH + LEGEND_BOTTOM + LEGEND_CLEAR : 0;
			if (measured > 0) {
				while (density < ladder.length - 1 && plan.contentH + ladder[density][1] * 2 + legendPad > minH) {
					density++;
					plan = buildSlots(ladder[density][0]);
				}
			}
			/* 两张背卡上下各伸出约半个卡宽乘以 sin(角度)，按当前实际行距反推上限，保证倾角背板不碰邻卡。 */
			var activeGap = ladder[density][0];
			var tiltCap = compact ? 1 : 2.8;
			var tilt = Math.max(0.5, Math.min(tiltCap, (activeGap - 2) * 180 / (Math.PI * memberW)));
			main.back.style.transform = "rotate(" + tilt + "deg)";
			nodes.forEach(function (n) { n.back.style.transform = main.back.style.transform; });
			var slots = plan.slots, contentH = plan.contentH;
			/* 图例是绝对定位浮层、会吃点击：画布底部多留 legendPad，最后一张卡才不会被它盖住。 */
			var height = Math.max(minH, contentH + ladder[density][1] * 2 + legendPad);
			/* 居中要在「去掉图例带」的区域里算，否则卡片会整体压到底部、最后一张被图例咬住。 */
			var offsetY = Math.max(0, Math.round((height - legendPad - contentH) / 2));
			var firstY = null, lastY = null;
			slots.forEach(function (slot) {
				if (slot.heading != null) {
					var h = el("div", slot.tier ? "cg-tier" : "cg-team", slot.heading);
					var inset = slot.tier && compact ? 30 : 0;
					Object.assign(h.style, { left: memberX + inset + "px", top: offsetY + slot.y + "px", width: memberW - inset + "px" });
					canvas.appendChild(h); headings.push(h);
					return;
				}
				if (firstY == null) firstY = offsetY + slot.y;
				lastY = offsetY + slot.y + slot.h;
				setBox(slot.node, memberX, offsetY + slot.y, memberW, slot.h);
			});
			/* 宽屏：Leader 垂直居中于成员列；紧凑：Leader 在最上，成员在它下面。 */
			var leaderY = offsetY;
			if (!compact) {
				/* 宽屏：Leader 垂直居中于成员列（不位移，只对齐中线），并夹在画布内；
				 * 窄宽屏（Leader 左缘与左下角图例水平交叠）时再向上避开图例带，防止矮屏遮挡。 */
				var leaderBottomLimit = Math.max(0, height - leaderH - (box.leaderX < 380 ? legendH + LEGEND_BOTTOM + LEGEND_CLEAR : 0));
				var centered = firstY == null ? Math.round((height - leaderH) / 2) : Math.round((firstY + lastY) / 2 - leaderH / 2);
				leaderY = Math.max(0, Math.min(leaderBottomLimit, centered));
			}
			setBox(main, box.leaderX, leaderY, box.leaderW, leaderH);
			geometry = { width: width, height: height, compact: compact, memberX: memberX, memberRight: box.memberRight, leaderRight: box.leaderRight, trunk: box.trunk };
			canvas.style.width = geometry.width + "px"; canvas.style.height = height + "px";
			lines.setAttribute("width", String(geometry.width)); lines.setAttribute("height", String(height));
			lines.setAttribute("viewBox", "0 0 " + geometry.width + " " + height);
			glowFilter.setAttribute("x", "-24"); glowFilter.setAttribute("y", "-24");
			glowFilter.setAttribute("width", String(geometry.width + 48)); glowFilter.setAttribute("height", String(height + 48));
			Object.assign(empty.style, { left: memberX + "px", top: offsetY + 40 + "px" });
			clearGroup(gBases); clearGroup(gFlowGlows); clearGroup(gFlows); clearGroup(gFlowHeads);
			nodes.forEach(function (n) { n.bases = []; n.ports = []; n.flow = null; n.flowGlow = null; n.flowHead = null; });
			applyLanes();
			nodes.forEach(function (n, nodeKey) { buildNode(nodeKey, n); paintNode(nodeKey, n); });
			renderEdges(); syncFlows(); applySelection();
			applyFit();
		}
		/* 车道：活跃成员先占互不相同的车道，空闲成员回落到按名册序的稳定车道。 */
		function applyLanes() {
			var next = new Map(), actives = [], others = [];
			nodes.forEach(function (n, key) { (isActive(n) ? actives : others).push(key); });
			actives.forEach(function (key, i) { next.set(key, i % LANE_COUNT); });
			others.forEach(function (key, i) { next.set(key, (i + actives.length) % LANE_COUNT); });
			var sig = "";
			next.forEach(function (value, key) { sig += key + ":" + value + "|"; });
			if (sig === laneSig) return false;
			laneSig = sig; lanes = next; return true;
		}
		/* 主 Agent 卡右缘的锚点：按成员顺序均分卡高，并行成员各有自己的交点；
		 * 只有一名成员时仍取正中，避免单线看着偏斜。 */
		function leaderAnchor(key) {
			if (!main.box) return null;
			var keys = order.length ? order : Array.from(nodes.keys()), index = keys.indexOf(key), count = keys.length;
			if (index < 0) return null;
			var pad = 24, span = main.box.height - pad * 2;
			return main.box.y + pad + (count <= 1 ? span / 2 : (span * index) / (count - 1));
		}
		function laneShift(key) {
			var index = lanes.get(key);
			return ((index == null ? 2 : index) - 2) * LANE_GAP;
		}
		/* 小落差曲线的拱弧方向：按成员与主卡相对位置决定，靠上成员向上拱、靠下成员向下拱；
		 * 仅 1 名成员或恰好居中时（dy ≈ 0）柔和向上拱，避免与下方成员线碰撞。 */
		function bowSignFor(key) {
			var keys = order.length ? order : Array.from(nodes.keys()), index = keys.indexOf(key), count = keys.length;
			if (count <= 1) return -1;
			return index <= (count - 1) / 2 ? -1 : 1;
		}
		function buildNode(key, n) {
			if (n.flow) return;
			n.base = svg("path", "cg-ribbon"); n.base.dataset.key = key;
			n.portStart = svg("circle", "cg-port"); n.portStart.setAttribute("r", "2.2"); n.portStart.dataset.key = key;
			n.portEnd = svg("circle", "cg-port"); n.portEnd.setAttribute("r", "2.2"); n.portEnd.dataset.key = key;
			n.bases = [n.base];
			n.ports = [n.portStart, n.portEnd];
			n.flowGlow = svg("path", "cg-flow-glow"); n.flowGlow.dataset.key = key;
			n.flow = svg("path", "cg-flow"); n.flow.dataset.key = key;
			n.flowHead = svg("path", "cg-flow-head"); n.flowHead.dataset.key = key;
			gBases.appendChild(n.base); gBases.appendChild(n.portStart); gBases.appendChild(n.portEnd);
			gFlowGlows.appendChild(n.flowGlow); gFlows.appendChild(n.flow); gFlowHeads.appendChild(n.flowHead);
		}
		function paintNode(key, n) {
			if (!n.flow || !geometry) return;
			var points = route("@leader", key, 0);
			if (!points) return;
			var a = points[0], b = points[points.length - 1], trunkX = points[1][0], bowSign = bowSignFor(key), vertical = geometry.compact;
			var d = vertical ? elbowData(points, 12) : ribbonData(a, b, trunkX, bowSign);
			n.base.setAttribute("d", d);
			applyTaper(n.base, a, b);
			n.flowGlow.setAttribute("d", d);
			n.flow.setAttribute("d", d);
			n.flowHead.setAttribute("d", d);
			n.portStart.setAttribute("cx", String(a[0])); n.portStart.setAttribute("cy", String(a[1]));
			n.portEnd.setAttribute("cx", String(b[0])); n.portEnd.setAttribute("cy", String(b[1]));
		}
		function route(from, to, lane) {
			var a = from === "@leader" ? main : nodes.get(from), b = to === "@leader" ? main : nodes.get(to);
			if (!a || !b || !a.box || !b.box) return null;
			var ab = a.box, bb = b.box, ay = ab.y + ab.height / 2, by = bb.y + bb.height / 2;
			/* 紧凑：Leader 在上、成员在下的单列，线从下缘落到上缘（4 点形状与宽屏保持一致）。 */
			if (geometry && geometry.compact && (from === "@leader" || to === "@leader")) {
				var top = from === "@leader" ? ab : bb, bottom = from === "@leader" ? bb : ab;
				/* 走廊走线：从卡下缘靠左穿出 → 拐进左侧走廊 → 沿走廊直落 → 从目标卡左缘进入。
				 * 车道在走廊内各错 4px，几条线平行下落不交叉，也不会穿过中间的卡片。 */
				var lane = lanes.get(from === "@leader" ? to : from), gx = (geometry.gutter || 0) + ((lane == null ? 2 : lane) - 2) * COMPACT_LANE_GAP;
				var sy = top.y + top.height, ey = bottom.y, sx = top.x + 24;
				/* 相邻两卡之间只有 24px 空档：直接在这条空档里竖直连过去，
				 * 横向折返会被折角吃光、看起来像没画线。 */
				if (ey - sy < 96) return from === "@leader" ? [[sx, sy], [sx, ey]] : [[sx, ey], [sx, sy]];
				/* 跨过中间卡片时才绕左侧走廊：卡底 → 拐进走廊 → 直落 → 从目标卡上方拐回。
				 * 横段必须落在卡与卡之间的空档正中：空档随密度收紧可能只剩 8px，固定偏移会压到邻卡边上。 */
				var boxes = [main.box]; nodes.forEach(function (n) { if (n.box) boxes.push(n.box); });
				var gapBelow = Infinity, gapAbove = Infinity;
				boxes.forEach(function (box) {
					if (box.y >= sy) gapBelow = Math.min(gapBelow, box.y - sy);
					var bottomEdge = box.y + box.height;
					if (bottomEdge <= ey) gapAbove = Math.min(gapAbove, ey - bottomEdge);
				});
				var lipOut = Math.min(10, gapBelow / 2), lipIn = Math.min(10, gapAbove / 2);
				return from === "@leader"
					? [[sx, sy], [sx, sy + lipOut], [gx, sy + lipOut], [gx, ey - lipIn], [sx, ey - lipIn], [sx, ey]]
					: [[sx, ey], [sx, ey - lipIn], [gx, ey - lipIn], [gx, sy + lipOut], [sx, sy + lipOut], [sx, sy]];
			}
			/* 主从返回 4 点走廊路径：[起点, 走廊入点, 走廊出点, 终点]，trunkX 携带各成员 laneShift。
			 * 往返通信时，反向（成员→主卡）与正向共享同一 trunkX，仅由 renderEdges 做 ±5px 平行分轨。 */
			if (from === "@leader") { var x = geometry.trunk + laneShift(to), sy2 = leaderAnchor(to) ?? ay; return [[ab.x + ab.width, sy2], [x, sy2], [x, by], [bb.x, by]]; }
			if (to === "@leader") { var rx = geometry.trunk + laneShift(from), ty = leaderAnchor(from) ?? by; return [[ab.x, ay], [rx, ay], [rx, ty], [bb.x + bb.width, ty]]; }
			/* 同伴：只给两端卡片右缘，曲率由 bulgeData 向外撑开。 */
			return [[ab.x + ab.width, ay + 12], [bb.x + bb.width, by - 12]];
		}
		/* 同伴车道按无序对哈希固定，不受消息顺序/过期影响。 */
		function pairLane(from, to) {
			var pair = from < to ? from + "|" + to : to + "|" + from, hash = 0;
			for (var i = 0; i < pair.length; i++) hash = (hash * 31 + pair.charCodeAt(i)) % 9973;
			return hash % 5;
		}
		function normalizeMessage(raw) {
			if (!raw || !raw.id || !raw.from || !raw.to) return null;
			if (raw.from !== "@leader" && !nodes.has(raw.from)) return null;
			if (raw.to !== "@leader" && !nodes.has(raw.to)) return null;
			if (raw.from === raw.to) return null;
			if (raw.from !== "@leader" && raw.to !== "@leader" && nodes.get(raw.from).raw.team !== nodes.get(raw.to).raw.team) return null;
			return { id: text(raw.id, 256), from: raw.from, to: raw.to, kind: KINDS[raw.kind] ? raw.kind : "message", status: DELIVERY[raw.status] ? raw.status : "QUEUED", at: Number(raw.at) || now(), replyTo: text(raw.replyTo, 256), reason: raw.reason === "answer" ? "回答失败" : "投递失败" };
		}
		/* 方向感知：提问与回答、派发与回报各自一条边，箭头方向不再被另一种方向顶掉。 */
		function relationKey(m) { return m.from + "\u2192" + m.to; }
		function trimMessages() { while (messages.size > MAX_MESSAGES) messages.delete(messages.keys().next().value); while (seen.size > MAX_MESSAGES * 2) seen.delete(seen.values().next().value); }
		function putMessage(raw) { var m = normalizeMessage(raw); if (!m) return null; messages.delete(m.id); messages.set(m.id, m); trimMessages(); return m; }
	/* 标签避让：紧凑单列先避开所有卡面，再避开已放置标签；宽屏只处理标签彼此重叠。 */
		function placeLabels() {
			var placed = [];
			edges.forEach(function (e) {
				if (!e.labelPos) return;
				var width = e.label.offsetWidth || 96, height = e.label.offsetHeight || 22;
				var centerX = !!e.labelPos.centerX;
				/* 标签不能跑出画布：居中标签按 [x - width/2, x + width/2] 算碰撞与安全边距。 */
				var minLeft = 4, maxLeft = Math.max(4, geometry.width - width - 4), maxY = Math.max(4, geometry.height - height - 4);
				var rawLeft = centerX ? e.labelPos.x - width / 2 : e.labelPos.x;
				var clampedLeft = Math.min(maxLeft, Math.max(minLeft, rawLeft));
				placed.push({ e: e, width: width, height: height, maxY: maxY, x: clampedLeft, y: Math.min(maxY, Math.max(4, e.labelPos.y)), center: e.labelPos.center, centerX: centerX });
			});
			placed.sort(function (a, b) { return a.y - b.y; });
			var settled = [];
			placed.forEach(function (item) {
				function overlaps(other) {
					return item.y - item.height / 2 < other.y + other.height / 2 + 4 && other.y - other.height / 2 < item.y + item.height / 2 + 4 && item.x < other.x + other.width + 4 && other.x < item.x + item.width + 4;
				}
				if (geometry.compact) {
					var baseY = item.y, bestY = baseY, bestDistance = Infinity;
					for (var candidate = 4 + item.height / 2; candidate <= item.maxY + item.height / 2; candidate += item.height + 5) {
						item.y = candidate;
						var cardHit = false;
						var cardBoxes = [main.box];
						nodes.forEach(function (n) { if (n.box) cardBoxes.push(n.box); });
						cardBoxes.forEach(function (box) {
							if (item.y - item.height / 2 < box.y + box.height && box.y < item.y + item.height / 2 && item.x < box.x + box.width && box.x < item.x + item.width) cardHit = true;
						});
						if (cardHit || settled.some(overlaps)) continue;
						var distance = Math.abs(candidate - baseY);
						if (distance < bestDistance) { bestDistance = distance; bestY = candidate; }
					}
					item.y = bestY;
				} else {
					var guard = 0;
					while (guard++ < 12 && settled.some(overlaps)) item.y += item.height + 5;
				}
				settled.push(item);
				Object.assign(item.e.label.style, {
					left: (item.centerX ? item.x + item.width / 2 : item.x) + "px",
					top: Math.min(item.maxY, item.y) + "px",
					transform: item.centerX ? "translate(-50%, -50%)" : (item.center ? "translateY(-50%)" : ""),
				});
			});
		}
		function applySelection() {
			function weigh(parts, outside, live) {
				parts.forEach(function (part) {
					if (outside && !live) part.dataset.muted = "true"; else delete part.dataset.muted;
					if (outside && live) part.dataset.secondary = "true"; else delete part.dataset.secondary;
				});
			}
			nodes.forEach(function (n, key) {
				n.element.setAttribute("aria-pressed", String(selected === key));
				weigh((n.bases || []).concat(n.ports || [], n.flow || [], n.flowGlow || [], n.flowHead || []), selected && selected !== key, isActive(n));
				/* 详情打开时：被选卡描边加亮，其余成员卡退到 55%。 */
				if (selected && selected !== key) n.element.dataset.dim = "true"; else delete n.element.dataset.dim;
			});
			edges.forEach(function (e) {
				var from = nodes.get(e.message.from), to = nodes.get(e.message.to);
				weigh([e.path, e.flow, e.flowGlow, e.flowHead, e.arrow, e.label], selected && selected !== e.message.from && selected !== e.message.to,
					(from && isActive(from)) || (to && isActive(to)));
			});
			shell.dataset.legend = selected ? "off" : "on";
		}
		function setSelected(key) { if (destroyed) return; selected = nodes.has(key) ? key : null; applySelection(); }
		function syncFlows() {
			/* 同一路径上已有排队/失败关系时，不再叠常驻涌动：那一段由关系线自己的虚线/颜色表达。 */
			var blocked = new Set();
			messages.forEach(function (m) {
				if (m.status !== "QUEUED" && m.status !== "FAILED") return;
				if (m.from === "@leader") blocked.add(m.to);
				else if (m.to === "@leader") blocked.add(m.from);
			});
			if (applyLanes()) {
				nodes.forEach(function (n, key) { paintNode(key, n); });
				renderEdges();
			}
			nodes.forEach(function (n, key) {
				/* 涌动只跟成员是否在跑：并发成员哪怕还带着排队/失败的关系线，也照样亮着，
				 * 否则「几个成员在并行」这件事在图上看不出来。关系线接管路径时只让归属丝带让位。 */
				var live = isActive(n);
				(n.bases || []).concat(n.ports || []).forEach(function (part) {
					/* 只有「没在跑」的成员才把丝带让给关系线；在跑的成员两样都保留，
					 * 否则并发成员的忙态会被排队色盖掉，看起来像没在动。 */
					part.dataset.hidden = String(blocked.has(key) && !live);
					if (live) part.dataset.live = "true"; else delete part.dataset.live;
				});
				setFlowActive(n, live);
			});
		}
		/* 相位对齐：新变活跃的线用全局时钟取负 delay，和其他活跃线同一步调；主尾流与柔光/头脉冲同频同相。 */
		function setFlowActive(n, on) {
			var layers = [n.flow, n.flowGlow, n.flowHead].filter(Boolean);
			if (!layers.length) return;
			if (on) {
				var phase = "-" + (now() % FLOW_MS) + "ms";
				layers.forEach(function (layer) {
					if (layer.dataset.active === "true") return;
					layer.style.animationDelay = phase;
					layer.dataset.active = "true";
				});
			} else {
				layers.forEach(function (layer) {
					if (!layer.dataset.active) return;
					delete layer.dataset.active;
					layer.style.animationDelay = "";
				});
			}
		}
		function renderEdges() {
			if (!geometry || destroyed) return;
			var relations = new Map(), failures = new Map(), t = now(), nextExpiry = null;
			messages.forEach(function (m) {
				if (!normalizeMessage(m)) return;
				var durable = m.status === "QUEUED" || m.status === "FAILED";
				if (!durable && t - m.at >= RECENT_MS) return;
				var k = relationKey(m), prior = relations.get(k);
				// 未解决失败/排队不可被同关系的新成功遮盖；合并线仍明确标出失败数。
				if (m.status === "FAILED") failures.set(k, (failures.get(k) || 0) + 1);
				var priority = function (entry) { return entry.status === "QUEUED" ? 3 : entry.status === "FAILED" ? 2 : 1; };
				if (!prior || priority(m) > priority(prior) || (priority(m) === priority(prior) && m.at >= prior.at)) relations.set(k, m);
				if (!durable) nextExpiry = nextExpiry == null ? m.at + RECENT_MS : Math.min(nextExpiry, m.at + RECENT_MS);
			});
			edges.forEach(function (e, key) { if (!relations.has(key)) { e.path.remove(); e.flow.remove(); e.flowGlow.remove(); e.flowHead.remove(); e.arrow.remove(); e.label.remove(); edges.delete(key); } });
			relations.forEach(function (m, key) {
				var peer = m.from !== "@leader" && m.to !== "@leader";
				var points = route(m.from, m.to, peer ? pairLane(m.from, m.to) : 0); if (!points) return;
				var e = edges.get(key);
				if (!e) {
					e = { path: svg("path", "cg-edge"), flowGlow: svg("path", "cg-flow-glow"), flow: svg("path", "cg-flow"), flowHead: svg("path", "cg-flow-head"), arrow: svg("polygon", "cg-arrow"), label: el("div", "cg-edge-label") };
					gEdges.appendChild(e.path); gBurstGlows.appendChild(e.flowGlow); gBursts.appendChild(e.flow); gBurstHeads.appendChild(e.flowHead); gHeads.appendChild(e.arrow); canvas.appendChild(e.label);
					edges.set(key, e);
				}
				e.message = m; e.points = points;
				var vertical = geometry.compact && !peer;
				var a, b, d, near, labelX, labelY;
				if (peer) {
					/* 同伴：从卡片右缘向外拱开；同一对的两个方向半径不同，问与答各占一条弧。 */
					var bulge = 22 + pairLane(m.from, m.to) * 12 + (m.from < m.to ? 0 : 12);
					a = points[0]; b = points[1];
					d = bulgeData(a, b, bulge);
					near = bulgeAt(a, b, bulge, 0.93);
					labelX = b[0] + bulge * 0.72 + 6;
					/* 紧凑单列时右侧没有多余画布，标签水平会被夹回卡内；把 y 落在两张卡之间的空档里，避免盖住卡片右上角的状态字。 */
					if (geometry.compact) {
						var fromBox = nodes.get(m.from) && nodes.get(m.from).box;
						var toBox = nodes.get(m.to) && nodes.get(m.to).box;
						if (fromBox && toBox) {
							var upper = fromBox.y <= toBox.y ? fromBox : toBox;
							var lower = fromBox.y <= toBox.y ? toBox : fromBox;
							labelY = Math.round((upper.y + upper.height + lower.y) / 2);
						} else {
							labelY = (a[1] + b[1]) / 2;
						}
					} else {
						labelY = (a[1] + b[1]) / 2;
					}
				} else {
					/* 主 Agent 连线：单向关系与归属底轨/流光完全同轴（经同一 trunkX 走廊与拱向）；
					 * 仅当同一成员同时存在往返两条边时做 ±5px 平行分轨。 */
					var memberKey = m.from === "@leader" ? m.to : m.from;
					var hasReverse = relations.has(m.to + "\u2192" + m.from);
					var railOffset = hasReverse ? (m.from === "@leader" ? -5 : 5) : 0;
					var trunkX = points[1][0];
					var bowSign = bowSignFor(memberKey);
					if (vertical) {
						/* 紧凑：通信线与归属底轨同一条折线（相邻直连／跨卡绕走廊），往返时横向错开 5px。
						 * 跨卡（6 点折线）的标签落在目标卡上方的空档（倒数第二点的 y），不压住中间卡片的头像与文字。 */
						var rail = points.map(function (p) { return [p[0] + railOffset, p[1]]; });
						a = rail[0]; b = rail[rail.length - 1];
						d = elbowData(rail, 12);
						near = rail[rail.length - 2];
						if (rail.length > 2) {
							var targetNode = m.from === "@leader" ? nodes.get(m.to) : nodes.get(m.from);
							var entryY = m.from === "@leader" ? rail[rail.length - 2][1] : rail[1][1];
							labelX = (targetNode && targetNode.box ? targetNode.box.x : geometry.memberX) + 52;
							labelY = entryY;
						} else {
							var mid = polyMid(rail);
							labelX = mid[0] + 14;
							labelY = mid[1];
						}
					} else {
						a = [points[0][0], points[0][1] + railOffset];
						b = [points[points.length - 1][0], points[points.length - 1][1] + railOffset];
						d = curveData(a, b, trunkX, bowSign);
						near = cubicAt(a, b, 0.93, trunkX, bowSign);
						var middle = cubicAt(a, b, 0.5, trunkX, bowSign);
						labelX = middle[0];
						labelY = middle[1] + (hasReverse ? (m.from === "@leader" ? -16 : 16) : 0);
					}
				}
				e.path.setAttribute("d", d); e.flow.setAttribute("d", d); e.flowGlow.setAttribute("d", d); e.flowHead.setAttribute("d", d);
				applyTaper(e.path, a, b);
				e.arrow.setAttribute("points", arrowMarks(b, near));
				e.path.dataset.status = m.status; e.arrow.dataset.status = m.status; e.label.dataset.status = m.status;
				e.label.textContent = KINDS[m.kind] + " · " + (m.status === "FAILED" ? m.kind === "report" ? "失败" : m.reason : DELIVERY[m.status]) + (m.status !== "FAILED" && failures.has(key) ? " · " + failures.get(key) + "失败" : "");
				e.labelPos = peer ? { x: labelX, y: labelY, center: true, centerX: false } : { x: labelX, y: labelY, center: true, centerX: true };
			});
			placeLabels();
			applySelection(); syncFlows();
			if (expiry != null) cancelTimeout(expiry); expiry = null;
			if (nextExpiry != null && visible && connected) expiry = timeout(function () { expiry = null; renderEdges(); renderStats(); }, Math.max(20, nextExpiry - now() + 20));
		}
		function stopBursts() {
			bursts.forEach(function (entry) { cancelTimeout(entry.timer); entry.elements.forEach(function (element) { delete element.dataset.burst; }); });
			bursts.clear();
		}
		function burst(m, e) {
			if (bursts.has(m.id) || bursts.size >= MAX_BURSTS) return;
			var els = [e.flow, e.flowGlow, e.flowHead];
			var entry = { elements: els, timer: null };
			entry.timer = timeout(function () { bursts.delete(m.id); els.forEach(function (element) { delete element.dataset.burst; }); }, BURST_MS);
			bursts.set(m.id, entry);
			els.forEach(function (element) { element.dataset.burst = "true"; });
		}
		function communication(raw, animate) {
			if (destroyed) return;
			var m = putMessage(raw); if (!m) return;
			renderEdges(); syncFlows(); renderStats();
			if (!SENT[m.status]) return;
			if (seen.has(m.id)) return;
			seen.add(m.id); trimMessages();
			if (animate === false || !visible || !connected || !motion) return;
			var e = edges.get(relationKey(m)); if (e) burst(m, e);
		}
		function restoreCommunications(list) { if (destroyed) return; stopBursts(); messages.clear(); (Array.isArray(list) ? list : []).slice(-MAX_MESSAGES).forEach(function (raw) { var m = putMessage(raw); if (m && SENT[m.status]) seen.add(m.id); }); trimMessages(); renderEdges(); renderStats(); }
		function removeCommunications(ids) { if (destroyed) return; (Array.isArray(ids) ? ids : []).forEach(function (id) { messages.delete(id); }); renderEdges(); renderStats(); }
		function removeNode(key) {
			var n = nodes.get(key);
			if (!n) return;
			[n.element, n.back, n.base, n.portStart, n.portEnd, n.flow, n.flowGlow, n.flowHead].forEach(function (element) { if (element) element.remove(); });
			nodes.delete(key);
		}
		function update(list, selectedKey) {
			if (destroyed) return;
			var keys = new Set();
			hiddenCount = 0;
			hiddenTeams = new Map();
			(Array.isArray(list) ? list : []).forEach(function (raw) {
				if (!raw || !raw.id) return;
				var key = raw.key || (String(raw.team || "default") + "\u0000" + String(raw.id));
				if (keys.has(key)) return;
				keys.add(key);
				if (HIDDEN[status(raw.status || (raw.state && raw.state.status) || raw.communication && raw.communication.status)] === 1 && !(raw.communication && raw.communication.active)) {
					hiddenCount++;
					var teamKey = String(raw.team || "default");
					hiddenTeams.set(teamKey, (hiddenTeams.get(teamKey) || 0) + 1);
					removeNode(key);
					return;
				}
				var n = nodes.get(key);
				if (!n) { n = makeNode(key, false); nodes.set(key, n); }
				updateNode(n, raw);
			});
			nodes.forEach(function (n, key) { if (!keys.has(key)) removeNode(key); });
			if (arguments.length > 1) selected = nodes.has(selectedKey) ? selectedKey : null;
			else if (!nodes.has(selected)) selected = null;
			empty.hidden = nodes.size > 0 || hiddenCount > 0;
			hiddenNote.textContent = hiddenCount ? "已隐藏 " + hiddenCount + " 位已停止成员" : "";
			layout(false); syncFlows(); applySelection(); renderStats();
		}
		function setLeaderState(value) { if (destroyed) return; leader = value && typeof value === "object" ? value : { status: "UNKNOWN", tools: [] }; renderLeader(); layout(false); }
		function applyMotion() { shell.dataset.motion = visible && connected && motion ? "on" : "off"; }
		function setVisible(value) { if (destroyed) return; visible = value !== false; applyMotion(); if (!visible) { stopBursts(); if (expiry != null) cancelTimeout(expiry); expiry = null; } else renderEdges(); }
		function setConnected(value) { if (destroyed) return; connected = value !== false; applyMotion(); if (!connected) { stopBursts(); if (expiry != null) cancelTimeout(expiry); expiry = null; } else renderEdges(); renderLeader(); layout(false); }
		function setReducedMotion(value) { motion = !value; applyMotion(); if (!motion) stopBursts(); }
		function onMotion(event) { if (opts.reducedMotion === undefined) setReducedMotion(event.matches); }
		if (mql && mql.addEventListener) mql.addEventListener("change", onMotion);
		var observer = typeof global.ResizeObserver === "function" ? new global.ResizeObserver(function () { layout(false); applyFit(); syncFlows(); }) : null;
		if (observer) observer.observe(root);
		function destroy() { if (destroyed) return; destroyed = true; stopBursts(); if (expiry != null) cancelTimeout(expiry); if (observer) observer.disconnect(); if (mql && mql.removeEventListener) mql.removeEventListener("change", onMotion); nodes.clear(); messages.clear(); edges.clear(); seen.clear(); shell.remove(); }
		applyMotion(); renderLeader(); layout(true);
		return { update: update, setLeaderState: setLeaderState, communication: communication, restoreCommunications: restoreCommunications, removeCommunications: removeCommunications, setSelected: setSelected, setVisible: setVisible, setConnected: setConnected, setReducedMotion: setReducedMotion, destroy: destroy };
	}
	global.CollaborationGraph = { create: create, fitScale: fitScale, canvasWidth: canvasWidth, graphMetrics: graphMetrics };
})(typeof window !== "undefined" ? window : globalThis);
