import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CodexIntegrationStatus } from '@colab-deck/shared';
import type { ServerConfig } from '../config.js';
import type { EventBus } from './event-bus.js';

export interface CodexIntegrationOptions {
  config: ServerConfig;
  eventBus?: EventBus;
  codexHome?: string;
  defaultExePath?: string;
  defaultBridgePath?: string;
  defaultNodeCommand?: string;
}

const SECTION_MAIN = 'mcp_servers.colab-deck';
const SECTION_ENV = 'mcp_servers.colab-deck.env';

function formatTomlString(value: string): string {
  if (!value.includes("'")) {
    return `'${value}'`;
  }
  const escaped = value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `"${escaped}"`;
}

function unquoteTomlValue(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1);
  }
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed
      .slice(1, -1)
      .replace(/\\\\/g, '\\')
      .replace(/\\"/g, '"');
  }
  return trimmed;
}

interface TomlSectionBlock {
  headerName: string;
  lines: string[];
}

function parseTomlBlocks(content: string): {
  preamble: string[];
  sections: TomlSectionBlock[];
  eol: string;
} {
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const rawLines = content.split(/\r?\n/);
  const preamble: string[] = [];
  const sections: TomlSectionBlock[] = [];
  let current: TomlSectionBlock | null = null;
  let multilineDelim: "'''" | '"""' | null = null;

  for (const line of rawLines) {
    if (multilineDelim) {
      if (line.includes(multilineDelim)) {
        multilineDelim = null;
      }
      if (current) current.lines.push(line);
      else preamble.push(line);
      continue;
    }

    const headerMatch = line.match(/^\s*\[([^\[\]]+)\]\s*(?:#.*)?$/);
    if (headerMatch) {
      current = {
        headerName: headerMatch[1].trim(),
        lines: [line],
      };
      sections.push(current);
      continue;
    }

    if (line.includes("'''") && (line.match(/'''/g)?.length ?? 0) % 2 === 1) {
      multilineDelim = "'''";
    } else if (line.includes('"""') && (line.match(/"""/g)?.length ?? 0) % 2 === 1) {
      multilineDelim = '"""';
    }

    if (current) current.lines.push(line);
    else preamble.push(line);
  }

  return { preamble, sections, eol };
}

export function upsertTomlSections(
  existingContent: string,
  updates: Array<{ headerName: string; lines: string[] }>,
): string {
  const trimmedExisting = existingContent.trimEnd();
  if (!trimmedExisting) {
    return updates.map((u) => u.lines.join('\n')).join('\n\n') + '\n';
  }

  const { preamble, sections, eol } = parseTomlBlocks(existingContent);
  const updateMap = new Map(updates.map((u) => [u.headerName, u.lines]));
  const replacedHeaders = new Set<string>();

  const nextSections = sections.map((sec) => {
    const replacement = updateMap.get(sec.headerName);
    if (!replacement) {
      return sec.lines;
    }
    replacedHeaders.add(sec.headerName);
    const hadTrailingBlank =
      sec.lines.length > 1 && sec.lines[sec.lines.length - 1].trim() === '';
    return hadTrailingBlank ? [...replacement, ''] : [...replacement];
  });

  const outLines: string[] = [...preamble];
  for (const secLines of nextSections) {
    outLines.push(...secLines);
  }

  for (const upd of updates) {
    if (!replacedHeaders.has(upd.headerName)) {
      if (outLines.length > 0 && outLines[outLines.length - 1].trim() !== '') {
        outLines.push('');
      }
      outLines.push(...upd.lines);
    }
  }

  while (outLines.length > 0 && outLines[outLines.length - 1] === '') {
    outLines.pop();
  }
  return outLines.join(eol) + eol;
}

const COLABDECK_SKILL_MD = `---
name: colab-deck
description: 通过本机 ColabDeck 桌面端自动化操控 Google Colab GPU/TPU 算力卡：查看账号 CCU 余额、开/关算力卡、上传本地项目代码、在桌面端实时同屏终端中执行训练命令、主动值守监控训练输出与显存状态、捕捉 OOM/报错/完成事件、以及将权重和日志下载回本机或挂载 Google Drive。当用户提到 Colab、GPU 训练、A100/L4/T4、在远端跑实验、监控训练进度或同步权重数据时自动使用。
---

# ColabDeck 自动化训练操控指南

你可以通过 \`colab-deck\` MCP 工具直接操控本机运行的 ColabDeck 桌面端（若软件尚未启动，首次调用工具会自动在系统托盘静默拉起）。

## 核心工作原则

1. **先摸清全局再动手**：涉及 Colab 操作时，优先调用 \`get_workbench_status\` 查看当前已连接算力卡、账号 CCU 余额、挂载状态与活动传输。若已有健康可用的 GPU 实例且符合需求，优先复用，不要重复开机浪费 CCU。
2. **智能同步本地代码**：需要把本地项目传到远端训练时，优先调用 \`upload_local_path\`（默认自动跳过 \`.git\`、\`node_modules\`、\`__pycache__\`、\`.venv\` 等冗余目录并打包秒传到 \`/content/workspace/<项目名>\`）。
3. **实时同屏终端跑训练**：
   - 使用 \`terminal_send\` 向桌面端共享实时终端输入训练命令。用户在 ColabDeck 窗口里能看到与你完全同步的滚动终端输出，并可随时人工接管。
   - **长耗时训练值守**：启动训练后，循环调用 \`watch_training\`（每次可等待 20~60 秒，传入上次返回的 \`sinceSeq\` 避免重复读旧日志）。该工具会自动折叠 \`tqdm\` 进度条刷屏并剥离 ANSI 颜色码，捕获到异常（CUDA OOM / Traceback / NaN）、实例被抢占或训练完成时会立刻唤醒返回并触发桌面系统通知。
   - **旁路诊断不打断前台**：训练在前台终端跑着时，如需查目录、读完整日志、看进程或修改小脚本，请使用 \`exec_background\` 在后台辅助通道执行，不要往正在跑训练的前台终端硬塞命令。
4. **Google Drive 挂载授权**：调用 \`mount_drive\` 若返回需要授权（\`auth_required\`），桌面端会自动弹出系统浏览器授权页。提示用户点击“允许”后，调用 \`continue_drive_auth\` 完成挂载。
5. **异常与算力释放策略**：
   - **训练报错时保留算力卡**，第一时间读取堆栈诊断原因、修改代码或调整参数后重跑。
   - **训练正常完成时默认保留算力卡**，并按需用 \`download_to_local_path\` 将模型权重、图表或日志下载回本机。仅在用户明确交代“跑完关机 / 释放算力”时，才调用 \`disconnect_runtime\` 释放实例。
`;

const COLABDECK_OPENAI_YAML = `interface:
  display_name: "ColabDeck"
  short_description: "操控本机 ColabDeck 桌面端管理 Colab 算力卡、同屏终端与训练值守"
dependencies:
  tools:
    - type: "mcp"
      value: "colab-deck"
      description: "Local ColabDeck Desktop GPU & Training Control MCP"
policy:
  allow_implicit_invocation: true
`;

export class CodexIntegrationService {
  private readonly config: ServerConfig;
  private readonly eventBus?: EventBus;
  private readonly codexHome: string;
  private readonly configTomlPath: string;
  private readonly skillDir: string;
  private defaultExePath: string;
  private defaultBridgePath: string;
  private defaultNodeCommand: string;
  private lastMcpCallAt: string | null = null;
  private lastMcpTool: string | null = null;

  constructor(options: CodexIntegrationOptions) {
    this.config = options.config;
    this.eventBus = options.eventBus;
    this.codexHome =
      options.codexHome ??
      process.env.COLAB_DECK_CODEX_HOME ??
      path.join(os.homedir(), '.codex');
    this.configTomlPath = path.join(this.codexHome, 'config.toml');
    this.skillDir = path.join(this.codexHome, 'skills', 'colab-deck');
    this.defaultExePath = options.defaultExePath ?? process.execPath;
    this.defaultBridgePath = options.defaultBridgePath ?? '';
    this.defaultNodeCommand = options.defaultNodeCommand ?? process.execPath;
  }

  setDefaults(defaults: {
    exePath?: string;
    bridgePath?: string;
    nodeCommand?: string;
  }): void {
    if (defaults.exePath) this.defaultExePath = defaults.exePath;
    if (defaults.bridgePath) this.defaultBridgePath = defaults.bridgePath;
    if (defaults.nodeCommand) this.defaultNodeCommand = defaults.nodeCommand;
  }

  recordMcpActivity(toolName: string): void {
    const timestamp = new Date().toISOString();
    this.lastMcpCallAt = timestamp;
    this.lastMcpTool = toolName;
    this.eventBus?.emit({
      type: 'codex.activity',
      timestamp,
      toolName,
    });
  }

  getStatus(): CodexIntegrationStatus {
    const skillMdPath = path.join(this.skillDir, 'SKILL.md');
    const openaiYamlPath = path.join(this.skillDir, 'agents', 'openai.yaml');
    const skillInstalled = fs.existsSync(skillMdPath) && fs.existsSync(openaiYamlPath);

    let configured = false;
    let command = '';
    let bridgePath = this.defaultBridgePath;
    let exePath = this.defaultExePath;

    if (fs.existsSync(this.configTomlPath)) {
      const raw = fs.readFileSync(this.configTomlPath, 'utf8');
      const { sections } = parseTomlBlocks(raw);
      const mainSec = sections.find((s) => s.headerName === SECTION_MAIN);
      const envSec = sections.find((s) => s.headerName === SECTION_ENV);

      if (mainSec) {
        configured = true;
        for (const line of mainSec.lines) {
          const cmdMatch = line.match(/^\s*command\s*=\s*(.+)$/);
          if (cmdMatch?.[1]) {
            command = unquoteTomlValue(cmdMatch[1]);
          }
          const argsMatch = line.match(/^\s*args\s*=\s*\[(.*)\]/);
          if (argsMatch?.[1]) {
            const firstArg = argsMatch[1].split(',')[0];
            if (firstArg) {
              bridgePath = unquoteTomlValue(firstArg);
            }
          }
        }
      }

      if (envSec) {
        for (const line of envSec.lines) {
          const exeMatch = line.match(/^\s*COLAB_DECK_EXE_PATH\s*=\s*(.+)$/);
          if (exeMatch?.[1]) {
            exePath = unquoteTomlValue(exeMatch[1]);
          }
        }
      }
    }

    const commandExists = Boolean(command) && fs.existsSync(command);
    const bridgeExists = Boolean(bridgePath) && fs.existsSync(bridgePath);
    const exeExists = Boolean(exePath) && fs.existsSync(exePath);
    const pathValid = configured && commandExists && bridgeExists && exeExists;

    return {
      configured,
      configPath: this.configTomlPath,
      skillPath: this.skillDir,
      exePath,
      bridgePath,
      pathValid,
      skillInstalled,
      lastMcpCallAt: this.lastMcpCallAt,
      lastMcpTool: this.lastMcpTool,
    };
  }

  syncConfig(overrides?: {
    exePath?: string;
    bridgePath?: string;
    nodeCommand?: string;
  }): CodexIntegrationStatus {
    const exePath = overrides?.exePath || this.defaultExePath;
    const bridgePath = overrides?.bridgePath || this.defaultBridgePath;
    const nodeCommand = overrides?.nodeCommand || this.defaultNodeCommand || exePath;

    if (!bridgePath) {
      throw new Error('Cannot sync Codex MCP config without a valid mcp-bridge path');
    }

    fs.mkdirSync(this.codexHome, { recursive: true });
    fs.mkdirSync(path.join(this.skillDir, 'agents'), { recursive: true });

    const mainLines = [
      `[${SECTION_MAIN}]`,
      'startup_timeout_sec = 60',
      'tool_timeout_sec = 600',
      `command = ${formatTomlString(nodeCommand)}`,
      `args = [${formatTomlString(bridgePath)}]`,
    ];

    const envLines = [
      `[${SECTION_ENV}]`,
      'ELECTRON_RUN_AS_NODE = "1"',
      `COLAB_DECK_EXE_PATH = ${formatTomlString(exePath)}`,
      `COLAB_DECK_DATA_DIR = ${formatTomlString(this.config.dataDir)}`,
    ];

    let existingToml = '';
    if (fs.existsSync(this.configTomlPath)) {
      existingToml = fs.readFileSync(this.configTomlPath, 'utf8');
      const bakPath = `${this.configTomlPath}.colabdeck.bak`;
      if (!fs.existsSync(bakPath)) {
        fs.writeFileSync(bakPath, existingToml, 'utf8');
      }
    }

    const nextToml = upsertTomlSections(existingToml, [
      { headerName: SECTION_MAIN, lines: mainLines },
      { headerName: SECTION_ENV, lines: envLines },
    ]);

    const tmpTomlPath = `${this.configTomlPath}.colabdeck.tmp`;
    fs.writeFileSync(tmpTomlPath, nextToml, 'utf8');
    fs.renameSync(tmpTomlPath, this.configTomlPath);

    fs.writeFileSync(path.join(this.skillDir, 'SKILL.md'), COLABDECK_SKILL_MD, 'utf8');
    fs.writeFileSync(
      path.join(this.skillDir, 'agents', 'openai.yaml'),
      COLABDECK_OPENAI_YAML,
      'utf8',
    );

    this.setDefaults({ exePath, bridgePath, nodeCommand });
    return this.getStatus();
  }
}
