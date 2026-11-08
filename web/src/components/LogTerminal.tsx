import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { parseAnsiLine, splitLogLines, type LogStyle } from '../log-terminal.ts';
import { Button } from './Ui.tsx';

const TERMINAL_BG = '#0b0e14';
const TERMINAL_FG = '#d7dae0';

function toCss(style: LogStyle): CSSProperties | undefined {
  const css: CSSProperties = {};
  if (style.inverse) {
    css.color = style.background ?? TERMINAL_BG;
    css.background = style.color ?? TERMINAL_FG;
  } else {
    if (style.color) css.color = style.color;
    if (style.background) css.background = style.background;
  }
  if (style.bold) css.fontWeight = 700;
  if (style.dim) css.opacity = 0.72;
  if (style.italic) css.fontStyle = 'italic';
  if (style.underline) css.textDecoration = 'underline';
  return Object.keys(css).length > 0 ? css : undefined;
}

export function LogTerminal({ text }: { text: string }) {
  const lines = useMemo(() => splitLogLines(text).map(parseAnsiLine), [text]);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const atBottomRef = useRef(true);
  const renderedTextRef = useRef<string | null>(null);
  const [atBottom, setAtBottom] = useState(true);

  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const firstRender = renderedTextRef.current === null;
    renderedTextRef.current = text;
    if (firstRender || atBottomRef.current) {
      element.scrollTop = element.scrollHeight;
      atBottomRef.current = true;
      setAtBottom(true);
    }
  }, [text]);

  const handleScroll = () => {
    const element = scrollRef.current;
    if (!element) return;
    const bottom = element.scrollHeight - element.scrollTop - element.clientHeight <= 24;
    if (bottom !== atBottomRef.current) {
      atBottomRef.current = bottom;
      setAtBottom(bottom);
    }
  };

  const jumpToLatest = () => {
    const element = scrollRef.current;
    if (!element) return;
    element.scrollTop = element.scrollHeight;
    atBottomRef.current = true;
    setAtBottom(true);
  };

  return (
    <div className="log-terminal-wrap">
      <div
        className="log-terminal"
        ref={scrollRef}
        onScroll={handleScroll}
        role="log"
        aria-label="任务日志"
        tabIndex={0}
      >
        {lines.map((segments, lineIndex) => (
          <div className="log-line" key={lineIndex}>
            <span className="log-gutter" aria-hidden="true">
              {lineIndex + 1}
            </span>
            <span className="log-text">
              {segments.map((segment, segmentIndex) => (
                <span key={segmentIndex} style={toCss(segment.style)}>
                  {segment.text}
                </span>
              ))}
            </span>
          </div>
        ))}
      </div>
      {atBottom ? null : (
        <Button size="sm" variant="secondary" className="log-jump" onClick={jumpToLatest}>
          跳到最新
        </Button>
      )}
    </div>
  );
}
