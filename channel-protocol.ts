/**
 * 团队共享聊天板（群聊）协议常量：父进程（runtime / channel-bridge / compat）与成员
 * child 扩展（member-chat.ts）共用。这里只有常量，没有实现，也不依赖任何模块，
 * 因此 child 侧加载它不会带上 runtime 或 HTTP 服务代码。
 */

/** 成员 child 侧读取的本机入口地址（含路径）。 */
export const CHANNEL_URL_ENV = "PI_AGENT_TEAM_CHANNEL_URL";
/** 每个 child 独立的临时令牌：服务端据此绑定 team/member，发言者不能自填身份。 */
export const CHANNEL_TOKEN_ENV = "PI_AGENT_TEAM_CHANNEL_TOKEN";
/** 只读回合标记：出现在提示首行时，child 侧锁死写工具（只有 Leader 咨询回合会用它）。 */
export const CHANNEL_MARKER_ENV = "PI_AGENT_TEAM_CHANNEL_MARKER";
/** 测试/打包用：覆盖成员扩展路径解析。 */
export const CHANNEL_EXTENSION_ENV = "PI_AGENT_TEAM_CHANNEL_EXTENSION";

export const CHANNEL_TOOL_NAME = "team_chat";
export const CHANNEL_PATH = "/channel";
export const CHANNEL_TOKEN_HEADER = "x-agent-team-token";
export const READONLY_MARKER = "[readonly-turn]";
/** 只读咨询回合首行里跟在标记后的那句说明：harness 拼它，成员侧重认它。 */
export const CONSULT_TURN_NOTICE = "本轮是只读的 Leader 咨询回合";

/** 单条发言上限：够把一处契约变更说清楚，又不至于把共享板写成流水账。 */
export const MAX_POST_TEXT_CHARS = 2000;
/** 一次读板最多取回的帖子数；缺省取最近的 DEFAULT_READ_POSTS 条。 */
export const MAX_READ_POSTS = 40;
export const DEFAULT_READ_POSTS = 20;
export const MAX_CHANNEL_BODY_BYTES = 16 * 1024;
export const CHANNEL_REQUEST_TIMEOUT_MS = 10_000;
/** 同一 attempt 内每个成员最多发出的帖子数：@ 唤醒也走这份预算。 */
export const MAX_POSTS_PER_TURN = 5;
