# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users
AI Agent 编排者与观察者（作者/演示者在暗色终端与深夜编码环境下打开，旁观多个 AI 协作体自主运行、派发、互传消息与产出）。

## Product Purpose
为运行中的 Agent Team 提供实时只读可视化观测台（协作拓扑图 + 成员详情与 Markdown 输出工作面板），并附带受控停/续与模型/思考切换入口，使多 Agent 运行态、通信流向与成员产出无需翻终端日志即可一目了然。

## Positioning
区别于通用后台报表，它是直接挂载在 Pi Agent Team 运行时上的零外部依赖单文件 SSE 实时观测台：由原生协作图（Leader 卡 + 收边成员卡 + 方向丝带与同钟涌动脉冲）与双页签详情抽屉共同承载「AI 操控 AI」的实时动态现场。

## Operating Context
- 暗色终端/深夜编码环境，桌面端为主并兼容窄屏（<60rem 覆层抽屉）。
- 单本地 HTTP 服务提供 `web-dashboard.html` 与 `collaboration-graph.js`，通过 SSE (`/events`) 推送 bootstrap、members、leader_state、communications、communication_phase、event 等实时事件。
- 目标更偏演示与即时可视化呈现：一眼能看清谁在运行、谁在向谁派发/通信、上下文占用与最新产出，无需用户频繁手工操作。

## Capabilities and Constraints
- 严守 CSP nonce（`style-src 'nonce-...'`、`script-src 'nonce-...'`），全自包含，禁止外部 CDN 字体/脚本/样式，禁止 `innerHTML` / `document.write` / `text-shadow` / `transition: all` / `100vw`。
- 保留既有 DOM ID、ARIA 角色/状态、`textContent` 安全写入、`collaboration-graph.js` 布局/碰撞避免/同钟 240px 空间周期涌动算法、以及全部控制/SSE 契约。
- 本轮改造范围：彻底替换现有绿蓝毛玻璃视觉世界，并清理 `impeccable detect` 指出的过小字号（<11px）、嵌套卡片、对比度与边距问题，不改变业务功能与信息架构逻辑。

## Product Principles
1. **运行时先于装饰**：状态辨识（启动/运行/工具/等待/错误/完成）与通信流向（派发/引导/回报/排队/脉冲）永远是第一视觉信号。
2. **暗境高可读与克制色域**：深暗环境底色护眼，语义色只在承载状态与关键数据时点亮，避免泛滥发光或赛博霓虹堆砌。
3. **单一世界贯彻到底**：从顶栏、摘要条、协作图节点、连线丝带、详情抽屉到 Markdown 代码块与滚动条/选区，全部服从同一套物理材质与排版语法。
4. **结构洁净**：拒绝卡片套卡片与 <11px 不可读微字，用清晰的排印级差、细线分割与留白建立层次。

## Brand Commitments

- **Direction（已选定）**：玄银 · 白瓷核心。暗场无彩底板，全页只留一处亮源——主 Agent 是纯白瓷实心面配深色文字；其余表面一律暗玻璃。强调色只保留暖琥珀一处（标题短条、行内重点、任务键），守 70/20/10 权重。
- **形态语汇**：20–30px 大圆角按元素尺寸分档（控件 12 / 卡片 18 / 抽屉 28 / 主卡 22），层次靠 1.5px 内高光与远近两层柔影建立，不用描边堆叠，不做卡片套卡片。
- **字阶下限**：正文与标签不小于 11px；面板正文 15px、行高 1.8。
- **状态色**：全部上移到暗底可读区间，且不只靠色相——同时用左侧竖条宽度、徽章字形与文案区分。
- **禁止**：彩色渐变底、发光霓虹、`text-shadow`、`transition: all`、10px 以下的微字。
