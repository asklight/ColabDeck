export interface CleanTerminalOptions {
  stripAnsi?: boolean;
  collapseCarriageReturns?: boolean;
  tailLines?: number;
}

const OSC_REGEX = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const CSI_OTHER_REGEX = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const ESC_TWO_BYTE_REGEX = /\x1b[@-Z\\-_]/g;
const CONTROL_BELL_NULL_REGEX = /[\x00\x07]/g;

const ERASE_TO_EOL_TOKEN = '\uE000';
const ERASE_WHOLE_LINE_TOKEN = '\uE001';

export function stripAnsiSequences(raw: string): string {
  return raw
    .replace(OSC_REGEX, '')
    .replace(CSI_OTHER_REGEX, '')
    .replace(ESC_TWO_BYTE_REGEX, '')
    .replace(CONTROL_BELL_NULL_REGEX, '');
}

function simulateLineOverwrites(line: string): string {
  if (
    !line.includes('\r') &&
    !line.includes('\b') &&
    !line.includes(ERASE_TO_EOL_TOKEN) &&
    !line.includes(ERASE_WHOLE_LINE_TOKEN)
  ) {
    return line;
  }

  const chars: string[] = [];
  let cursor = 0;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '\r') {
      cursor = 0;
      continue;
    }
    if (ch === '\b') {
      if (cursor > 0) {
        cursor -= 1;
      }
      continue;
    }
    if (ch === ERASE_TO_EOL_TOKEN) {
      chars.length = cursor;
      continue;
    }
    if (ch === ERASE_WHOLE_LINE_TOKEN) {
      chars.length = 0;
      cursor = 0;
      continue;
    }
    chars[cursor] = ch;
    cursor += 1;
  }

  return chars.join('');
}

export function cleanTerminalOutput(raw: string, options: CleanTerminalOptions = {}): string {
  const stripAnsi = options.stripAnsi ?? true;
  const collapseCr = options.collapseCarriageReturns ?? true;

  let text = raw;
  if (collapseCr) {
    text = text
      .replace(/\r\n/g, '\n')
      .replace(/\x1b\[(?:0)?K/g, ERASE_TO_EOL_TOKEN)
      .replace(/\x1b\[2K/g, ERASE_WHOLE_LINE_TOKEN);
  }

  if (stripAnsi) {
    text = stripAnsiSequences(text);
  }

  if (collapseCr) {
    const lines = text.split('\n');
    text = lines.map((line) => simulateLineOverwrites(line)).join('\n');
  } else {
    text = text
      .replace(new RegExp(ERASE_TO_EOL_TOKEN, 'g'), '')
      .replace(new RegExp(ERASE_WHOLE_LINE_TOKEN, 'g'), '');
  }

  if (options.tailLines && options.tailLines > 0) {
    const lines = text.split('\n');
    if (lines.length > options.tailLines) {
      text = lines.slice(-options.tailLines).join('\n');
    }
  }

  return text;
}

export function extractTrainingMetrics(cleanedText: string): Record<string, number | string> {
  const metrics: Record<string, number | string> = {};
  const lines = cleanedText
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(-120);

  const assignNumericOrString = (key: string, rawVal: string | undefined) => {
    if (!rawVal) return;
    const trimmed = rawVal.trim();
    if (/^[-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed)) {
        metrics[key] = parsed;
        return;
      }
    }
    metrics[key] = trimmed;
  };

  for (const line of lines) {
    const epochMatch = line.match(/\bepoch\s*[:=\[]?\s*(\d+(?:\s*\/\s*\d+)?)/i);
    if (epochMatch?.[1]) {
      metrics.epoch = epochMatch[1].replace(/\s+/g, '');
    }

    const stepMatch = line.match(/\b(?:global_)?(?:step|iter(?:ation)?)\s*[:=\[]?\s*(\d+(?:\s*\/\s*\d+)?)/i);
    if (stepMatch?.[1]) {
      metrics.step = stepMatch[1].replace(/\s+/g, '');
    }

    const lossMatch = line.match(/\b(?:train_)?loss\s*[:=]\s*([-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?|nan|inf|-inf)/i);
    if (lossMatch?.[1]) {
      assignNumericOrString('loss', lossMatch[1]);
    }

    const valLossMatch = line.match(/\b(?:val_loss|eval_loss|val\/loss)\s*[:=]\s*([-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?|nan|inf|-inf)/i);
    if (valLossMatch?.[1]) {
      assignNumericOrString('val_loss', valLossMatch[1]);
    }

    const lrMatch = line.match(/\blr\s*[:=]\s*([-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)/i);
    if (lrMatch?.[1]) {
      assignNumericOrString('lr', lrMatch[1]);
    }

    const accMatch = line.match(/\b(?:val_)?acc(?:uracy)?\s*[:=]\s*([-+]?\d+(?:\.\d+)?%?)/i);
    if (accMatch?.[1]) {
      assignNumericOrString('acc', accMatch[1]);
    }

    const pctMatch = line.match(/(\d{1,3})%\|/);
    if (pctMatch?.[1]) {
      const pct = Number(pctMatch[1]);
      if (Number.isFinite(pct) && pct >= 0 && pct <= 100) {
        metrics.progress = `${pct}%`;
      }
    }
  }

  return metrics;
}
