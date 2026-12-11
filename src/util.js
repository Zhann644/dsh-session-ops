/** Formatting and small pure helpers for dsh-session-ops. */

export function clamp(value, min, max) {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

export function pad2(value) {
  return String(value).padStart(2, '0');
}

export function fmtTime(ms) {
  if (!Number.isFinite(ms)) return '?';
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function fmtDateTime(ms) {
  if (!Number.isFinite(ms)) return '?';
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function fmtShortDateTime(ms) {
  if (!Number.isFinite(ms)) return '?';
  const d = new Date(ms);
  const n = new Date();
  if (d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate()) {
    return fmtTime(ms);
  }
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${fmtTime(ms)}`;
}

export function fmtDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '?';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds % 60);
  return `${minutes}m${rest}s`;
}

export function fmtChars(n) {
  if (!Number.isFinite(n) || n <= 0) return '0 chars';
  if (n < 1000) return `${n} chars`;
  return `${(n / 1000).toFixed(1)}k chars`;
}

export function collapse(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

export function clip(text, max) {
  const value = collapse(text);
  if (value.length <= max) return value;
  return `${value.slice(0, Math.max(0, max - 1))}…`;
}

export function blockText(block, options = {}) {
  switch (block?.type) {
    case 'text':
      return String(block.text ?? '');
    case 'reasoning':
      return options.includeReasoning ? String(block.text ?? '') : '';
    case 'image':
      return '[image]';
    case 'file':
      return `[file: ${block.attachment?.name ?? 'attachment'}]`;
    default:
      return '';
  }
}

export function contentText(content, options = {}) {
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => blockText(block, options))
    .filter(Boolean)
    .join('\n')
    .trim();
}

export function reasoningText(content) {
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block?.type === 'reasoning')
    .map((block) => String(block.text ?? ''))
    .join('\n')
    .trim();
}

export function reasonChars(content) {
  if (!Array.isArray(content)) return 0;
  return content
    .filter((block) => block?.type === 'reasoning')
    .reduce((total, block) => total + String(block.text ?? '').length, 0);
}

export function charCount(text) {
  return String(text ?? '').length;
}

export function lineCount(text) {
  const value = String(text ?? '');
  return value.length === 0 ? 0 : value.split('\n').length;
}

export function parseJson(text) {
  if (typeof text !== 'string') return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function humanReason(reason) {
  if (!reason || typeof reason !== 'object') return 'completed';
  switch (reason.kind) {
    case 'completed':
      return 'completed';
    case 'aborted': {
      const cause = reason.reason?.kind;
      return cause ? `aborted (${cause})` : 'aborted';
    }
    case 'blocked':
      return 'blocked';
    case 'error':
      return `error: ${clip(reason.error?.message ?? 'unknown error', 120)}`;
    case 'max-tokens':
      return 'max-tokens';
    case 'interrupted':
      return 'interrupted';
    case 'forked':
      return 'forked';
    default:
      return String(reason.kind ?? 'completed');
  }
}

export function errorSummary(error) {
  if (!error) return 'unknown error';
  if (typeof error === 'string') return error;
  const code = error.code;
  const message = error.message ?? String(error);
  if (code) return `${code}: ${message}`;
  if (error.name && error.name !== 'Error') return `${error.name}: ${message}`;
  return message;
}

export function finalizeText(text, maxChars, hint) {
  const value = String(text ?? '');
  if (value.length <= maxChars) return value;
  const budget = Math.max(0, maxChars - 120);
  let cut = value.lastIndexOf('\n', budget);
  if (cut < budget * 0.5) cut = budget;
  const suffix = `\n_[output truncated at ${maxChars} chars${hint ? `; ${hint}` : ''}]_`;
  return value.slice(0, cut) + suffix;
}

export function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(resolve, Math.max(0, ms));
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}
