// The words a shell makes of a command: quotes and backslashes resolved, operators (| ; & ( ) < >) as words of their own
// (marked, so a quoted "|" stays a plain word); undefined for an unclosed quote.
const OP = "\u0000";
export const shellWords = (text: string): string[] | undefined => {
  const out: string[] = [];
  let cur = "";
  let has = false;
  const push = () => {
    if (has) out.push(cur);
    cur = "";
    has = false;
  };
  for (let i = 0; i < text.length; ) {
    const c = text[i] ?? "";
    if (c === "'") {
      const end = text.indexOf("'", i + 1);
      if (end < 0) return undefined;
      cur += text.slice(i + 1, end);
      has = true;
      i = end + 1;
    } else if (c === '"') {
      has = true;
      for (i++; ; ) {
        if (i >= text.length) return undefined;
        const d = text[i] ?? "";
        if (d === '"') break;
        // inside double quotes a backslash escapes only $ ` " \ and a newline
        if (d === "\\" && '$`"\\\n'.includes(text[i + 1] ?? "x")) {
          if (text[i + 1] !== "\n") cur += text[i + 1];
          i += 2;
        } else {
          cur += d;
          i++;
        }
      }
      i++;
    } else if (c === "\\") {
      if (text[i + 1] !== undefined && text[i + 1] !== "\n") {
        cur += text[i + 1];
        has = true;
      }
      i += 2;
    } else if (/\s/.test(c)) {
      push();
      i++;
    } else if ("|&;()<>".includes(c)) {
      push();
      const op = /^(?:\|\||&&|;;|>>|<<|\d?>&|[|&;()<>])/.exec(text.slice(i))?.[0] ?? c;
      out.push(OP + op);
      i += op.length;
    } else {
      cur += c;
      has = true;
      i++;
    }
  }
  push();
  return out;
};
