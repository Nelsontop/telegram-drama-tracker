/**
 * Presentation helpers for dev-task logs rendered as a terminal.
 *
 * The server already redacts secrets and caps the payload; this module only
 * turns text into safe React segments. ANSI colours are parsed into plain style
 * objects — raw escape sequences are never rendered, and no HTML is produced.
 */

export interface LogStyle {
  color?: string;
  background?: string;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
  inverse?: boolean;
}

export interface LogSegment {
  text: string;
  style: LogStyle;
}

/** Palette tuned for a dark terminal background. */
const ANSI_PALETTE = [
  '#7f8792',
  '#ff6b6b',
  '#69db7c',
  '#ffd43b',
  '#74c0fc',
  '#da77f2',
  '#66d9e8',
  '#e9ecef',
  '#a6adb8',
  '#ff8787',
  '#8ce99a',
  '#ffe066',
  '#a5d8ff',
  '#e599f7',
  '#99e9f2',
  '#ffffff',
] as const;

const CUBE_LEVELS = [0, 95, 135, 175, 215, 255] as const;

function color256(index: number): string {
  const value = Math.max(0, Math.min(255, Math.trunc(index)));
  if (value < 16) return ANSI_PALETTE[value] ?? ANSI_PALETTE[7];
  if (value < 232) {
    const offset = value - 16;
    const red = CUBE_LEVELS[Math.floor(offset / 36)] ?? 0;
    const green = CUBE_LEVELS[Math.floor((offset % 36) / 6)] ?? 0;
    const blue = CUBE_LEVELS[offset % 6] ?? 0;
    return `rgb(${red}, ${green}, ${blue})`;
  }
  const gray = 8 + (value - 232) * 10;
  return `rgb(${gray}, ${gray}, ${gray})`;
}

function trueColor(red: number, green: number, blue: number): string {
  const clamp = (value: number) => Math.max(0, Math.min(255, Math.trunc(value)));
  return `rgb(${clamp(red)}, ${clamp(green)}, ${clamp(blue)})`;
}

function parseParams(raw: string): number[] | null {
  if (raw === '') return [0];
  if (!/^[0-9;:]*$/.test(raw)) return null;
  return raw.split(/[;:]/).map((part) => {
    if (part === '') return 0;
    const value = Number.parseInt(part, 10);
    return Number.isFinite(value) ? value : 0;
  });
}

function applySgr(previous: LogStyle, params: number[]): LogStyle {
  let next: LogStyle = { ...previous };
  const codes = params.length === 0 ? [0] : params;
  for (let index = 0; index < codes.length; index += 1) {
    const code = codes[index] ?? 0;
    if (code === 0) {
      next = {};
    } else if (code === 1) {
      next.bold = true;
    } else if (code === 2) {
      next.dim = true;
    } else if (code === 3) {
      next.italic = true;
    } else if (code === 4) {
      next.underline = true;
    } else if (code === 7) {
      next.inverse = true;
    } else if (code === 22) {
      delete next.bold;
      delete next.dim;
    } else if (code === 23) {
      delete next.italic;
    } else if (code === 24) {
      delete next.underline;
    } else if (code === 27) {
      delete next.inverse;
    } else if (code >= 30 && code <= 37) {
      next.color = ANSI_PALETTE[code - 30];
    } else if (code >= 90 && code <= 97) {
      next.color = ANSI_PALETTE[code - 90 + 8];
    } else if (code === 39) {
      delete next.color;
    } else if (code >= 40 && code <= 47) {
      next.background = ANSI_PALETTE[code - 40];
    } else if (code >= 100 && code <= 107) {
      next.background = ANSI_PALETTE[code - 100 + 8];
    } else if (code === 49) {
      delete next.background;
    } else if (code === 38 || code === 48) {
      const key = code === 38 ? 'color' : 'background';
      const mode = codes[index + 1];
      if (mode === 5) {
        const swatch = codes[index + 2];
        if (typeof swatch === 'number') next[key] = color256(swatch);
        index += 2;
      } else if (mode === 2) {
        const red = codes[index + 2];
        const green = codes[index + 3];
        const blue = codes[index + 4];
        if (typeof red === 'number' && typeof green === 'number' && typeof blue === 'number') {
          next[key] = trueColor(red, green, blue);
        }
        index += 4;
      } else {
        index += 1;
      }
    }
  }
  return next;
}

interface EscapeSequence {
  kind: 'sgr' | 'other';
  params: number[];
  end: number;
}

/** Reads one escape sequence starting at `start` (which points at ESC). */
function readEscape(input: string, start: number): EscapeSequence | null {
  const marker = input[start + 1];
  if (marker === undefined) return null;
  if (marker === '[') {
    let cursor = start + 2;
    const paramStart = cursor;
    while (cursor < input.length) {
      const code = input.charCodeAt(cursor);
      if (code >= 0x30 && code <= 0x3f) {
        cursor += 1;
        continue;
      }
      if (code >= 0x20 && code <= 0x2f) {
        cursor += 1;
        continue;
      }
      if (code >= 0x40 && code <= 0x7e) {
        if (input[cursor] === 'm') {
          const params = parseParams(input.slice(paramStart, cursor));
          if (params) return { kind: 'sgr', params, end: cursor + 1 };
        }
        return { kind: 'other', params: [], end: cursor + 1 };
      }
      return { kind: 'other', params: [], end: cursor };
    }
    return { kind: 'other', params: [], end: input.length };
  }
  if (marker === ']') {
    // OSC: consumed until BEL or ST, never displayed.
    let cursor = start + 2;
    while (cursor < input.length) {
      if (input[cursor] === '\x07') return { kind: 'other', params: [], end: cursor + 1 };
      if (input[cursor] === '\x1b' && input[cursor + 1] === '\\') {
        return { kind: 'other', params: [], end: cursor + 2 };
      }
      cursor += 1;
    }
    return { kind: 'other', params: [], end: input.length };
  }
  // Two-character ESC sequence (charset switches, keypad modes, ...).
  return { kind: 'other', params: [], end: start + 2 };
}

/**
 * Converts one log line into styled segments. Every non-SGR escape sequence and
 * every remaining C0/C1 control character is dropped, so the output is safe to
 * render as React text nodes.
 */
export function parseAnsiLine(line: string): LogSegment[] {
  const segments: LogSegment[] = [];
  let style: LogStyle = {};
  let buffer = '';

  const flush = () => {
    if (buffer === '') return;
    segments.push({ text: buffer, style });
    buffer = '';
  };

  let cursor = 0;
  while (cursor < line.length) {
    const char = line[cursor] ?? '';
    if (char === '\x1b') {
      flush();
      const sequence = readEscape(line, cursor);
      if (!sequence) {
        cursor += 1;
        continue;
      }
      if (sequence.kind === 'sgr') style = applySgr(style, sequence.params);
      cursor = sequence.end;
      continue;
    }
    const code = line.charCodeAt(cursor);
    if (code === 0x09) {
      buffer += '  ';
      cursor += 1;
      continue;
    }
    if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      cursor += 1;
      continue;
    }
    buffer += char;
    cursor += 1;
  }
  flush();
  if (segments.length === 0) segments.push({ text: '', style: {} });
  return segments;
}

/** Splits log text into lines, keeping interior blank lines and dropping one
 * trailing newline (a file terminator, not an extra visible row). */
export function splitLogLines(text: string): string[] {
  if (text === '') return [];
  const normalized = text.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}
