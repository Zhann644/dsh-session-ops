/** One-shot event subscriptions, pending question/approval capture, and wake delivery. */

import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  assistantTextFromEvent,
  findCorrelatedEvent,
  lastAssistantTextInTurn,
  resolveRequestTurn,
  toolErrorOf,
} from './render.js';
import { clip, errorSummary, fmtDuration, humanReason, parseJson } from './util.js';

export const EVENT_KINDS = ['turn_end', 'assistant_message', 'tool_error', 'question', 'approval'];
const TURN_KINDS = ['turn_end', 'assistant_message', 'tool_error'];
const PENDING_TTL_MS = 30 * 60 * 1000;
const LOST_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_PENDING = 64;

function questionDetailFromCall(event) {
  if (event?.type !== 'tool/call' || event.data?.name !== 'ask_user_question') return null;
  const args = parseJson(event.data?.arguments);
  if (!Array.isArray(args?.questions)) return null;
  return {
    questions: args.questions,
    callId: event.data?.callId,
    turn: event.data?.turn,
  };
}

function questionDetailFromEvents(events) {
  if (!Array.isArray(events)) return null;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const detail = questionDetailFromCall(events[index]);
    if (detail) return detail;
  }
  return null;
}

export class WatchRuntime {
  constructor(ctx, cfg) {
    this.ctx = ctx;
    this.cfg = cfg;
    this.subs = new Map();
    this.byAgent = new Map();
    this.bySession = new Map();
    this.pending = new Map();
    this.approvals = new Map();
    this.questions = new Map();
    this.lastTurn = new Map();
    this.timers = new Set();
    this.counter = 0;
    this.disposed = false;
  }

  install() {
    const disposers = [
      this.ctx.on('session/event', (session, event) => this.onSessionEvent(session, event)),
      this.ctx.on('user-questions/request', (request, next) => this.onQuestion(request, next), {
        global: true,
      }),
      this.ctx.on('approval/request', (request, next) => this.onApproval(request, next), {
        global: true,
      }),
      this.ctx.on('agent/disposed', (payload) => this.dropAgent(payload?.agent?.id)),
    ];
    this.flushLost();
    return () => {
      this.notifyLost();
      this.disposed = true;
      for (const timer of this.timers) clearTimeout(timer);
      this.timers.clear();
      for (const sub of [...this.subs.values()]) this.remove(sub.id);
      for (const entry of this.approvals.values()) {
        try {
          entry.resolve('cancelled');
        } catch {
          // The approval already settled.
        }
      }
      this.approvals.clear();
      for (const entry of this.questions.values()) {
        try {
          entry.reject(new Error('dsh-session-ops unloaded before the question was answered'));
        } catch {
          // The question already settled.
        }
      }
      this.questions.clear();
      this.pending.clear();
      this.lastTurn.clear();
      for (const dispose of disposers) {
        try {
          dispose?.();
        } catch {
          // Teardown is best effort.
        }
      }
    };
  }

  warn(error) {
    try {
      this.ctx.logger?.warn?.(`dsh-session-ops: ${errorSummary(error)}`);
    } catch {
      // Logging must never break event dispatch.
    }
  }

  lostFile() {
    const home = process.env.DSH_HOME || join(homedir(), '.dsh');
    return join(home, 'dsh-session-ops-lost-subscriptions.json');
  }

  readLost() {
    try {
      const parsed = JSON.parse(readFileSync(this.lostFile(), 'utf8'));
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  writeLost(entries) {
    try {
      const file = this.lostFile();
      mkdirSync(dirname(file), { recursive: true });
      const tmp = `${file}.tmp`;
      writeFileSync(tmp, JSON.stringify(entries));
      renameSync(tmp, file);
    } catch (error) {
      this.warn(error);
    }
  }

  deliverTo(agent, wake, text) {
    if (!agent) return false;
    try {
      const message = {
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text }],
        source: { kind: 'dsh-ops-subscription' },
      };
      if (wake) agent.followup(message);
      else agent.inject(message);
      return true;
    } catch (error) {
      this.warn(error);
      return false;
    }
  }

  notifyLost() {
    const lost = this.readLost();
    for (const sub of [...this.subs.values()]) {
      if (sub.dead) continue;
      const turn = sub.turnNumber != null ? ` · last turn ${sub.turnNumber}` : '';
      const text = [
        `[dsh subscription ${sub.id} lost after plugin reload] ${sub.sessionId} · events: ${[...sub.kinds].join(', ')}${turn}`,
        'The plugin was hot-reloaded and its in-memory subscription state was cleared. Re-subscribe:',
        `dsh_session_subscribe session_id=${sub.sessionId} events=[...]${sub.requestId ? ` request_id=${sub.requestId}` : ''} timeout_ms=...`,
        `Read: dsh_session_read session_id=${sub.sessionId} view=outline`,
      ].join('\n');
      const agent = this.ctx.agents.get(sub.agentId);
      if (!this.deliverTo(agent, sub.wake, text)) {
        lost.push({ agentId: sub.agentId, wake: sub.wake, text, at: Date.now() });
      }
    }
    this.writeLost(lost);
  }

  flushLost() {
    const lost = this.readLost();
    if (lost.length === 0) return;
    const remaining = [];
    for (const entry of lost) {
      if (!entry || typeof entry.agentId !== 'string' || typeof entry.text !== 'string') continue;
      if (Date.now() - Number(entry.at) > LOST_TTL_MS) continue;
      const agent = this.ctx.agents.get(entry.agentId);
      if (!this.deliverTo(agent, entry.wake === true, entry.text)) remaining.push(entry);
    }
    this.writeLost(remaining);
  }

  later(callback, delay = 0) {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (this.disposed) return;
      try {
        callback();
      } catch (error) {
        this.warn(error);
      }
    }, delay);
    this.timers.add(timer);
    return timer;
  }

  onSessionEvent(session, event) {
    if (this.disposed || !session?.id || !event) return;
    try {
      if (event.type === 'turn/start') {
        this.lastTurn.set(session.id, { turn: event.data?.turn, startTime: event.time });
        if (this.lastTurn.size > 500) {
          const oldest = this.lastTurn.keys().next().value;
          if (oldest !== undefined) this.lastTurn.delete(oldest);
        }
      }
      const subs = this.bySession.get(session.id);
      if (event.type === 'tool/call') {
        if (event.data?.name === 'ask_user_question') {
          this.captureQuestionCall(session.id, event);
        } else if (this.hasSubs(session.id, 'approval')) {
          this.probeApproval(session.id);
        }
      }
      if (subs) {
        for (const sub of [...subs]) this.consumeEvent(sub, event);
      }
      this.prunePending();
    } catch (error) {
      this.warn(error);
    }
  }

  consumeEvent(sub, event) {
    if (sub.dead) return;
    if (sub.state === 'starting') {
      if (sub.buffer.length < 500) sub.buffer.push(event);
      return;
    }
    if (sub.seen.has(event.seq)) return;
    sub.seen.add(event.seq);
    if (sub.seen.size > 2000) sub.seen.clear();
    if (event.type === 'tool/call') {
      sub.callNames.set(event.data?.callId, event.data?.name ?? 'tool');
      if (sub.callNames.size > 200) {
        const oldest = sub.callNames.keys().next().value;
        if (oldest !== undefined) sub.callNames.delete(oldest);
      }
    }
    if (sub.requestId && event.type === 'user/message' && event.data?.source?.rpcId === sub.requestId) {
      if (sub.turnNumber == null) {
        const last = this.lastTurn.get(sub.sessionId);
        if (last) {
          sub.turnNumber = last.turn;
          sub.turnStartAt = last.startTime;
        }
        sub.userSeq = event.seq;
      }
      return;
    }
    if (sub.requestId && sub.turnNumber == null) return;
    if (!sub.requestId && sub.afterSeq != null && event.seq <= sub.afterSeq) return;
    if (
      sub.requestId &&
      sub.userSeq != null &&
      (event.type === 'assistant/message' || event.type === 'tool/result') &&
      event.seq <= sub.userSeq
    ) {
      return;
    }
    if (!this.turnMatches(sub, event)) return;

    switch (event.type) {
      case 'assistant/message': {
        const text = assistantTextFromEvent(event);
        if (text) sub.lastAssistantText = text;
        if (sub.kinds.has('assistant_message')) {
          void this.handleMatch(sub, 'assistant_message', event, this.notifyAssistant(sub, event, text));
        }
        break;
      }
      case 'tool/result': {
        const error = toolErrorOf(event);
        if (error && sub.kinds.has('tool_error')) {
          void this.handleMatch(sub, 'tool_error', event, this.notifyToolError(sub, event, error));
        }
        break;
      }
      case 'turn/end': {
        if (sub.kinds.has('turn_end')) {
          void this.handleMatch(sub, 'turn_end', event, this.notifyTurnEnd(sub, event));
        }
        break;
      }
      case 'turn/start': {
        if (!sub.requestId) sub.turnStartAt = event.time;
        break;
      }
      default:
        break;
    }
  }

  turnMatches(sub, event) {
    if (!sub.requestId) return true;
    return sub.turnNumber != null && event.data?.turn === sub.turnNumber;
  }

  hasSubs(sessionId, kind) {
    const subs = this.bySession.get(sessionId);
    if (!subs) return false;
    for (const sub of subs) if (!sub.dead && sub.kinds.has(kind)) return true;
    return false;
  }

  captureQuestionCall(sessionId, event) {
    const detail = questionDetailFromCall(event);
    if (!detail) return;
    const entry = {
      kind: 'question',
      at: Date.now(),
      turn: detail.turn,
      detail: { questions: detail.questions, callId: detail.callId },
    };
    this.setPending(sessionId, 'question', entry);
    if (this.hasSubs(sessionId, 'question')) this.confirmThenFire(sessionId, 'question', entry);
  }

  probeApproval(sessionId) {
    // 不在 tool/call 时提前判断 pendingDetails：approval 帧可能晚于 tool/call
    // 出现。confirmThenFire 会在 30/250ms 后重新读取 pendingDetails，只有真正
    // 存在 approval/request 帧时才通知；没有帧的 pendingInput 不再产生通用通知。
    this.confirmThenFire(sessionId, 'approval', {
      kind: 'approval',
      at: Date.now(),
      detail: {},
    });
  }

  notifyTurnEnd(sub, event) {
    const turn = event.data?.turn;
    const last = this.lastTurn.get(sub.sessionId);
    const start =
      sub.turnStartAt ?? (last && last.turn === turn ? last.startTime : null);
    const duration = start != null ? ` · ${fmtDuration(event.time - start)}` : '';
    const reason = humanReason(event.data?.reason);
    const preview = sub.lastAssistantText
      ? `\nReply: "${clip(sub.lastAssistantText, 200)}"`
      : '';
    return [
      `[dsh subscription ${sub.id} fired] ${sub.sessionId} · turn_end · turn ${turn} ${reason}${duration}${preview}`,
      `Next: dsh_session_read session_id=${sub.sessionId} view=turns turn=${turn}`,
    ].join('\n');
  }

  notifyAssistant(sub, event, text) {
    return [
      `[dsh subscription ${sub.id} fired] ${sub.sessionId} · assistant_message · turn ${event.data?.turn} step ${event.data?.step} · seq ${event.seq}`,
      `Reply: "${clip(text || '(no text)', 200)}"`,
      `Next: dsh_session_read session_id=${sub.sessionId} view=turns turn=${event.data?.turn}`,
    ].join('\n');
  }

  notifyToolError(sub, event, error) {
    const callId = event.data?.message?.toolCallId;
    const name = sub.callNames.get(callId) ?? 'tool';
    return [
      `[dsh subscription ${sub.id} fired] ${sub.sessionId} · tool_error · ${name} · seq ${event.seq}`,
      `Error: ${clip(errorSummary(error), 200)}`,
      `Next: dsh_session_read session_id=${sub.sessionId} view=expand seq=${event.seq} part=tool_result`,
    ].join('\n');
  }

  notifyBlocked(sub, kind, entry) {
    if (kind === 'question') {
      const questions = entry?.detail?.questions;
      const lines = [
        `[dsh subscription ${sub.id} fired] ${sub.sessionId} · question · waiting for a human answer`,
      ];
      if (Array.isArray(questions) && questions.length > 0) {
        questions.slice(0, 2).forEach((question, index) => {
          const header = question.header ? ` [${clip(question.header, 40)}]` : '';
          const options = Array.isArray(question.options)
            ? ` options: ${question.options.map((option) => clip(option.label, 40)).join(' / ')}`
            : '';
          lines.push(`Q${index + 1} id=${question.id}${header} "${clip(question.question, 200)}"${options}`);
        });
      } else {
        lines.push('(question details unavailable)');
      }
      const callId = entry?.detail?.callId;
      const eventId = entry?.detail?.eventId;
      lines.push(
        'The target stays blocked until answered. This caller can answer with dsh_session_answer; a human can also answer in the target UI.',
      );
      if (eventId) lines.push(`event_id: ${eventId}`);
      if (callId || eventId) {
        const selector = callId ? ` call_id=${callId}` : ` event_id=${eventId}`;
        lines.push(
          `Answer: dsh_session_answer session_id=${sub.sessionId} kind=question${selector} answers=[{"id":"<question id>","selected":["<option>"]}]`,
        );
      } else {
        lines.push(
          'call_id/event_id unavailable here; use dsh_session_read view=turns and expand the pending ask_user_question tool call.',
        );
      }
      lines.push(
        `Next after the answer: dsh_session_subscribe session_id=${sub.sessionId} events=["turn_end"]${
          sub.requestId ? ` request_id=${sub.requestId}` : ''
        }`,
      );
      return lines.join('\n');
    }
    const approval = entry?.detail ?? {};
    const reason = approval.displayReason?.en ?? approval.reason;
    const selector = approval.callId
      ? ` call_id=${approval.callId}`
      : approval.eventId
        ? ` event_id=${approval.eventId}`
        : '';
    const lines = [
      `[dsh subscription ${sub.id} fired] ${sub.sessionId} · approval · tool ${approval.toolName ?? '?'}`,
      reason ? `Requested: ${clip(reason, 200)}` : 'Requested: (details unavailable)',
      'The target stays blocked until a decision. This caller can resolve it with dsh_session_answer; a human can also approve in the target UI.',
    ];
    if (approval.eventId) lines.push(`event_id: ${approval.eventId}`);
    if (selector) {
      lines.push(
        `Answer: dsh_session_answer session_id=${sub.sessionId} kind=approval decision=allowed-once|rejected${selector}`,
      );
    } else {
      lines.push(
        'No call_id/event_id in this notification; use dsh_session_read to inspect the pending approval, and never pass the dsh_session_send request_id as call_id.',
      );
    }
    lines.push(
      'Note: request_id only correlates turn events; approval/question are session-level, so after_seq does not filter them.',
      `Next after the decision: dsh_session_subscribe session_id=${sub.sessionId} events=["turn_end"]${
        sub.requestId ? ` request_id=${sub.requestId}` : ''
      }`,
    );
    return lines.join('\n');
  }

  record(sub) {
    if (sub.dead) return false;
    if (!this.ctx.agents.get(sub.agentId)) {
      this.remove(sub.id);
      return false;
    }
    sub.fired += 1;
    if (sub.fired >= sub.maxEvents) this.remove(sub.id);
    return true;
  }

  deliver(sub, text) {
    return this.deliverTo(this.ctx.agents.get(sub.agentId), sub.wake, text);
  }

  fire(sub, text) {
    if (!this.record(sub)) return;
    if (sub.notify !== false) this.deliver(sub, text);
  }

  async sendReply(sub, kind, event) {
    const mode = sub.replyMode;
    const signal = new AbortController().signal;
    if (mode === 'steer') {
      let state;
      try {
        state = await this.ctx.sessionController.state({ sessionId: sub.sessionId }, signal);
      } catch (error) {
        return { ok: false, error: errorSummary(error) };
      }
      if (state.running !== true) {
        return {
          ok: false,
          error: 'target turn is not running; steer would not reach a next step (use reply_mode=queue if that is intended)',
        };
      }
    }
    const requestId = `dsh-ops-reply-${randomUUID()}`;
    try {
      await this.ctx.sessionController.prompt(
        {
          requestId,
          sessionId: sub.sessionId,
          mode,
          content: [{ type: 'text', text: sub.reply }],
        },
        signal,
      );
      return { ok: true, requestId, mode };
    } catch (error) {
      return { ok: false, error: errorSummary(error) };
    }
  }

  async handleMatch(sub, kind, event, text) {
    if (sub.dead) return;
    let reply = null;
    const shouldReply = Boolean(sub.reply) && (!sub.replyOnce || !sub.replied);
    if (shouldReply) {
      sub.replied = true;
      reply = await this.sendReply(sub, kind, event);
    }
    if (sub.dead) return;
    if (!this.record(sub)) return;
    let notice = text;
    if (reply) {
      notice += reply.ok
        ? `\nReply(${sub.replyMode}): delivered (request ${reply.requestId}).`
        : `\nReply(${sub.replyMode}) FAILED: ${reply.error}`;
    }
    if (sub.notify !== false) this.deliver(sub, notice);
    else if (reply && !reply.ok) this.deliver(sub, notice);
  }

  onQuestion(request, next) {
    const promise = next();
    try {
      const sessionId = request?.agent?.id;
      if (sessionId) {
        const entry = {
          kind: 'question',
          at: Date.now(),
          turn: this.lastTurn.get(sessionId)?.turn,
          detail: {
            questions: Array.isArray(request.questions) ? request.questions : [],
            callId: request.wait?.callId,
          },
          signal: request.signal,
        };
        this.setPending(sessionId, 'question', entry);
        if (this.hasSubs(sessionId, 'question')) this.confirmThenFire(sessionId, 'question', entry);
        const callId = request.wait?.callId;
        if (callId) {
          const active = this.addQuestion(sessionId, callId, request.signal);
          if (active) {
            return Promise.race([Promise.resolve(promise), active.promise]).finally(() =>
              this.finishQuestion(active.id),
            );
          }
        }
      }
    } catch (error) {
      this.warn(error);
    }
    return promise;
  }

  onApproval(request, next) {
    const promise = next();
    try {
      const sessionId = request?.agent?.id;
      if (sessionId) {
        const entry = {
          kind: 'approval',
          at: Date.now(),
          turn: this.lastTurn.get(sessionId)?.turn,
          detail: {
            toolName: request.toolName,
            reason: request.reason,
            displayReason: request.displayReason,
            callId: request.callId,
          },
          signal: request.signal,
        };
        this.setPending(sessionId, 'approval', entry);
        if (this.hasSubs(sessionId, 'approval')) {
          this.confirmThenFire(sessionId, 'approval', entry);
          const approval = this.addApproval(sessionId, request);
          return Promise.race([Promise.resolve(promise), approval.promise]).finally(() =>
            this.finishApproval(approval.id),
          );
        }
      }
    } catch (error) {
      this.warn(error);
    }
    return promise;
  }

  addApproval(sessionId, request) {
    let resolve;
    const promise = new Promise((resolver) => {
      resolve = resolver;
    });
    const approval = {
      id: `appr-${Date.now().toString(36)}-${(this.counter += 1).toString(36)}`,
      sessionId,
      callId: request?.callId,
      toolName: request?.toolName,
      at: Date.now(),
      settled: false,
      resolve,
      promise,
    };
    this.approvals.set(approval.id, approval);
    return approval;
  }

  finishApproval(id) {
    const approval = this.approvals.get(id);
    if (!approval) return;
    this.approvals.delete(id);
    approval.settled = true;
  }

  answerApproval(sessionId, decision, callId, toolName) {
    let matches = [...this.approvals.values()].filter(
      (approval) => approval.sessionId === sessionId && !approval.settled,
    );
    if (callId) matches = matches.filter((approval) => approval.callId === callId);
    if (toolName) matches = matches.filter((approval) => approval.toolName === toolName);
    if (matches.length === 0) {
      throw new Error(
        `no pending approval request for ${sessionId}${callId ? ` (callId ${callId})` : ''}; call_id must be the approval tool-call id, not the dsh_session_send request_id. The UI may have answered it, or the session is not waiting on an approval.`,
      );
    }
    if (matches.length > 1) {
      const listed = matches
        .map(
          (approval) =>
            `${approval.id} tool=${approval.toolName ?? '?'} callId=${approval.callId ?? '-'}`,
        )
        .join('; ');
      throw new Error(
        `multiple pending approvals for ${sessionId}; pass call_id or tool_name to choose one: ${listed}`,
      );
    }
    const approval = matches[0];
    approval.settled = true;
    approval.resolve(decision);
    return approval;
  }

  addQuestion(sessionId, callId, signal) {
    if (signal?.aborted) return null;
    let resolve;
    let reject;
    const promise = new Promise((resolver, rejecter) => {
      resolve = resolver;
      reject = rejecter;
    });
    const question = {
      id: `question-${Date.now().toString(36)}-${(this.counter += 1).toString(36)}`,
      sessionId,
      callId,
      at: Date.now(),
      settled: false,
      signal,
      resolve,
      reject,
      promise,
    };
    this.questions.set(question.id, question);
    if (signal) {
      signal.addEventListener('abort', () => this.finishQuestion(question.id), { once: true });
    }
    return question;
  }

  finishQuestion(id) {
    const question = this.questions.get(id);
    if (!question) return;
    this.questions.delete(id);
    question.settled = true;
  }

  answerQuestion(sessionId, callId, answers) {
    const match = [...this.questions.values()].find(
      (question) =>
        question.sessionId === sessionId &&
        question.callId === callId &&
        !question.settled &&
        !question.signal?.aborted,
    );
    if (!match) return false;
    match.settled = true;
    match.resolve({ answers });
    return true;
  }

  confirmThenFire(sessionId, kind, initialEntry) {
    let settled = false;
    const attempt = async (final) => {
      if (this.disposed || settled) return;
      if (initialEntry.signal?.aborted) {
        settled = true;
        return;
      }
      let pending = null;
      try {
        const state = await this.ctx.sessionController.state({ sessionId });
        pending = Array.isArray(state.pendingInput) ? state.pendingInput.includes(kind) : false;
      } catch {
        pending = null;
      }
      if (settled) return;
      if (pending === false) {
        if (!final) return;
        settled = true;
        return;
      }
      // 关键：只有 gateway 里真实存在的 forwarded request 才能回答。
      // pendingInput 只是采样，可能在通知送达前已被 UI 处理；没有帧就绝不
      // 发“approval · tool ?”这种无法回答的通用通知。
      const fresh = this.pendingDetails(sessionId);
      const actual = fresh[kind];
      if (!actual) {
        if (final && pending === true) {
          this.warn(
            `${kind} pendingInput for ${sessionId} has no forwarded ${kind} request; skip notification`,
          );
        }
        if (!final) return;
        settled = true;
        return;
      }
      if (actual.signal?.aborted) {
        settled = true;
        return;
      }
      const entry = {
        ...initialEntry,
        ...actual,
        detail: { ...initialEntry.detail, ...actual.detail },
      };
      if (kind === 'approval' && !entry.detail?.eventId) {
        // 只有 gateway 里真实存在的 forwarded approval 帧带 eventId。
        // 本地缓存/探测条目不能作为通知依据，否则 UI 已经处理后还会重放。
        if (final) {
          this.warn(`approval for ${sessionId} has no forwarded eventId; skip notification`);
        }
        if (!final) return;
        settled = true;
        return;
      }
      settled = true;
      this.firePending(sessionId, kind, entry);
    };
    this.later(() => void attempt(false), 30);
    this.later(() => void attempt(true), 250);
  }

  firePending(sessionId, kind, entry) {
    const subs = this.bySession.get(sessionId);
    if (!subs) return;
    const detail = entry?.detail ?? {};
    const key =
      kind === 'approval'
        ? (detail.eventId ?? detail.callId ?? (detail.toolName ? `tool:${detail.toolName}` : null))
        : (detail.callId ?? null);
    for (const sub of [...subs]) {
      if (sub.dead || !sub.kinds.has(kind)) continue;
      if (key && sub.lastBlockedKey === key) continue;
      sub.lastBlockedKey = key;
      this.fire(sub, this.notifyBlocked(sub, kind, entry));
    }
  }

  setPending(sessionId, kind, entry) {
    const slot = this.pending.get(sessionId) ?? {};
    const existing = slot[kind];
    if (existing?.signal && !entry.signal) entry.signal = existing.signal;
    slot[kind] = entry;
    this.pending.set(sessionId, slot);
    if (entry.signal) {
      entry.signal.addEventListener(
        'abort',
        () => {
          const current = this.pending.get(sessionId);
          if (current?.[kind] !== entry) return;
          delete current[kind];
          if (!current.question && !current.approval) this.pending.delete(sessionId);
        },
        { once: true },
      );
    }
    if (this.pending.size > MAX_PENDING) {
      const oldest = this.pending.keys().next().value;
      if (oldest !== undefined) this.pending.delete(oldest);
    }
  }

  remotePendingDetails(sessionId) {
    const gateway = this.ctx.get('typertGateway');
    const pendingMap = gateway?.pendingRemoteEvents;
    if (!(pendingMap instanceof Map)) return {};
    const details = {};
    for (const pending of pendingMap.values()) {
      const frame = pending?.frame;
      if (!frame || frame.agentId !== sessionId) continue;
      if (frame.event === 'user-questions/request') {
        details.question = {
          kind: 'question',
          at: Date.now(),
          detail: {
            eventId: pending.id,
            questions: Array.isArray(frame.request?.questions) ? frame.request.questions : [],
            callId: frame.request?.wait?.callId,
          },
        };
      } else if (frame.event === 'approval/request') {
        details.approval = {
          kind: 'approval',
          at: Date.now(),
          detail: {
            eventId: pending.id,
            toolName: frame.request?.toolName,
            reason: frame.request?.reason,
            displayReason: frame.request?.displayReason,
            callId: frame.request?.callId,
          },
        };
      }
    }
    return details;
  }

  answerRemote(kind, sessionId, request) {
    try {
      const gateway = this.ctx.get('typertGateway');
      const pendingMap = gateway?.pendingRemoteEvents;
      if (!(pendingMap instanceof Map)) return false;
      if (
        typeof gateway.deliverRemoteEvent !== 'function' ||
        typeof gateway.receiveRemoteEventResult !== 'function'
      ) {
        return false;
      }
      const eventName = kind === 'question' ? 'user-questions/request' : 'approval/request';
      const matches = [];
      for (const pending of pendingMap.values()) {
        const frame = pending?.frame;
        if (!frame || frame.event !== eventName || frame.agentId !== sessionId) continue;
        if (request.eventId && pending.id !== request.eventId) continue;
        if (kind === 'question') {
          if (request.callId && frame.request?.wait?.callId !== request.callId) continue;
        } else {
          // call_id 是 tool call id（call_...），不是 dsh_session_send 的 request_id。
          // 传了就必须严格匹配，不能因为帧没有 callId 就误匹配。
          if (request.callId && frame.request?.callId !== request.callId) continue;
          if (request.toolName && frame.request?.toolName !== request.toolName) continue;
        }
        matches.push(pending);
      }
      if (matches.length === 0) return false;
      if (matches.length > 1) {
        throw new Error(
          `multiple pending ${kind} requests for ${sessionId}; pass event_id, call_id or tool_name to choose one`,
        );
      }
      const pending = matches[0];
      const value = kind === 'question' ? { answers: request.answers } : request.decision;
      const client = {
        id: `dsh-ops-answer-${randomUUID()}`,
        answers: true,
        signal: new AbortController().signal,
        deliveries: new Map(),
        queue: { push() {}, end() {} },
      };
      gateway.deliverRemoteEvent(pending, client);
      gateway.receiveRemoteEventResult(client, {
        eventId: pending.id,
        outcome: { kind: 'result', value },
      });
      return pending;
    } catch (error) {
      if (typeof error?.message === 'string' && error.message.startsWith('multiple pending')) {
        throw error;
      }
      this.warn(error);
      return false;
    }
  }

  pendingDetails(sessionId) {
    const fresh = this.remotePendingDetails(sessionId);
    const slot = this.pending.get(sessionId);
    if (slot) {
      const now = Date.now();
      for (const kind of ['question', 'approval']) {
        const entry = slot[kind];
        if (!entry) continue;
        if (now - entry.at > PENDING_TTL_MS) continue;
        const remote = fresh[kind];
        if (!remote) {
          fresh[kind] = entry;
          continue;
        }
        fresh[kind] = {
          ...entry,
          ...remote,
          detail: { ...entry.detail, ...remote.detail },
        };
        if (!fresh[kind].detail?.callId && entry.detail?.callId) {
          fresh[kind].detail.callId = entry.detail.callId;
        }
      }
    }
    return fresh;
  }

  prunePending() {
    const now = Date.now();
    for (const [sessionId, slot] of this.pending) {
      let remaining = 0;
      for (const kind of ['question', 'approval']) {
        const entry = slot[kind];
        if (!entry) continue;
        if (now - entry.at > PENDING_TTL_MS) delete slot[kind];
        else remaining += 1;
      }
      if (remaining === 0) this.pending.delete(sessionId);
    }
  }

  addSubscription(sub) {
    this.subs.set(sub.id, sub);
    let byAgent = this.byAgent.get(sub.agentId);
    if (!byAgent) {
      byAgent = new Set();
      this.byAgent.set(sub.agentId, byAgent);
    }
    byAgent.add(sub.id);
    let bySession = this.bySession.get(sub.sessionId);
    if (!bySession) {
      bySession = new Set();
      this.bySession.set(sub.sessionId, bySession);
    }
    bySession.add(sub);
  }

  remove(id) {
    const sub = this.subs.get(id);
    if (!sub) return;
    sub.dead = true;
    if (sub.timer) clearTimeout(sub.timer);
    this.timers.delete(sub.timer);
    this.subs.delete(id);
    const byAgent = this.byAgent.get(sub.agentId);
    if (byAgent) {
      byAgent.delete(id);
      if (byAgent.size === 0) this.byAgent.delete(sub.agentId);
    }
    const bySession = this.bySession.get(sub.sessionId);
    if (bySession) {
      bySession.delete(sub);
      if (bySession.size === 0) this.bySession.delete(sub.sessionId);
    }
    sub.buffer = [];
  }

  dropAgent(agentId) {
    if (!agentId) return;
    const ids = this.byAgent.get(agentId);
    if (!ids) return;
    for (const id of [...ids]) this.remove(id);
  }

  setTimer(sub, timeoutMs) {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (!sub.dead) this.expire(sub);
    }, timeoutMs);
    sub.timer = timer;
    this.timers.add(timer);
  }

  expire(sub) {
    if (sub.dead) return;
    const agent = this.ctx.agents.get(sub.agentId);
    const turn = sub.turnNumber != null ? `last correlated turn: ${sub.turnNumber}` : 'no correlated turn observed';
    const text = [
      `[dsh subscription ${sub.id} expired] ${sub.sessionId} · no matching event within ${fmtDuration(sub.timeoutMs)}`,
      `events: ${[...sub.kinds].join(', ')}${sub.requestId ? ` · request: ${sub.requestId}` : ''} · notifications: ${sub.fired}/${sub.maxEvents}`,
      `The target may still be running (${turn}). Re-subscribe with a longer timeout_ms (up to 24h), or read it first.`,
      `Next: dsh_session_subscribe session_id=${sub.sessionId} events=[...]${sub.requestId ? ` request_id=${sub.requestId}` : ''} timeout_ms=...`,
      `Read: dsh_session_read session_id=${sub.sessionId} view=outline`,
    ].join('\n');
    this.remove(sub.id);
    if (!agent) return;
    try {
      const message = {
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text }],
        source: { kind: 'dsh-ops-subscription' },
      };
      if (sub.wake) agent.followup(message);
      else agent.inject(message);
    } catch (error) {
      this.warn(error);
    }
  }

  async subscribe(params, exec) {
    const callerId = exec.agent?.id;
    if (!callerId) throw new Error('Refused: subscriptions require a calling agent.');
    const sessionId = String(params.session_id);
    if (callerId === sessionId) throw new Error('Refused: a session cannot subscribe to itself.');
    if (this.archived(sessionId)) {
      throw new Error(
        `Refused: session ${sessionId} is archived; unarchive it first with dsh_session_archive action=unarchive.`,
      );
    }
    const rawEvents = Array.isArray(params.events) ? params.events : [];
    const kinds = new Set(rawEvents.map((value) => String(value)));
    if (kinds.size === 0) throw new Error('dsh_session_subscribe: events must contain at least one event kind');
    for (const kind of kinds) {
      if (!EVENT_KINDS.includes(kind)) {
        throw new Error(`dsh_session_subscribe: unknown event "${kind}" (allowed: ${EVENT_KINDS.join(', ')})`);
      }
    }
    const reply = typeof params.reply === 'string' ? params.reply.trim() : '';
    if (reply.length > 8000) throw new Error('dsh_session_subscribe: reply is too long (max 8000 chars)');
    const replyMode = params.reply_mode ?? 'steer';
    if (replyMode !== 'steer' && replyMode !== 'queue') {
      throw new Error('dsh_session_subscribe: reply_mode must be steer or queue');
    }
    const replyOnce = params.reply_once !== false;
    const notify = params.notify !== false;
    if (reply && (kinds.has('question') || kinds.has('approval'))) {
      throw new Error(
        'dsh_session_subscribe: reply cannot target question/approval; use a separate subscription without reply and answer with dsh_session_answer',
      );
    }
    if (reply && replyMode === 'steer' && kinds.has('turn_end')) {
      throw new Error(
        'dsh_session_subscribe: reply_mode=steer cannot target turn_end (the turn is already over); use reply_mode=queue',
      );
    }
    if (!reply && !notify) {
      throw new Error('dsh_session_subscribe: notify=false requires reply (otherwise there is nothing to do)');
    }
    const perAgent = this.byAgent.get(callerId)?.size ?? 0;
    if (perAgent >= this.cfg.maxSubscriptionsPerAgent) {
      const ids = [...(this.byAgent.get(callerId) ?? [])].join(', ');
      throw new Error(
        `dsh_session_subscribe: subscription limit reached for this agent (${perAgent}). Cancel one first: ${ids}`,
      );
    }
    if (this.subs.size >= this.cfg.maxSubscriptions) {
      throw new Error(
        `dsh_session_subscribe: global subscription limit reached (${this.cfg.maxSubscriptions}). Cancel one first.`,
      );
    }
    let state;
    try {
      state = await this.ctx.sessionController.state({ sessionId }, exec.signal);
    } catch (error) {
      throw new Error(`dsh_session_subscribe: ${errorSummary(error)}. Use dsh_session_list to find a session id.`);
    }

    const timeoutMs = Math.max(1000, Math.min(86400000, Number(params.timeout_ms ?? this.cfg.subscriptionTtlMs) || this.cfg.subscriptionTtlMs));
    const sub = {
      id: `sub-${Date.now().toString(36)}-${(this.counter += 1).toString(36)}`,
      agentId: callerId,
      sessionId,
      kinds,
      requestId: typeof params.request_id === 'string' ? params.request_id : undefined,
      wake: params.wake !== false,
      notify,
      reply,
      replyMode,
      replyOnce,
      replied: false,
      includeCurrent: reply ? false : params.include_current !== false,
      afterSeq: Number.isFinite(params.after_seq) ? Number(params.after_seq) : state.cursor,
      maxEvents: Math.max(1, Math.min(20, Number(params.max_events ?? 1) || 1)),
      fired: 0,
      lastBlockedKey: null,
      timeoutMs,
      deadline: Date.now() + timeoutMs,
      state: 'starting',
      buffer: [],
      seen: new Set(),
      callNames: new Map(),
      turnNumber: null,
      turnStartAt: null,
      userSeq: null,
      lastAssistantText: '',
      timer: null,
      dead: false,
    };
    this.addSubscription(sub);
    this.setTimer(sub, timeoutMs);

    try {
      if (sub.includeCurrent && (kinds.has('question') || kinds.has('approval'))) {
        const pending = this.pendingDetails(sessionId);
        for (const kind of ['question', 'approval']) {
          if (!kinds.has(kind)) continue;
          if (!state.pendingInput?.includes(kind)) continue;
          let entry = pending[kind];
          if (kind === 'question' && !entry?.detail?.callId) {
            try {
              const snapshot = await this.ctx.sessionQuery.readSession(sessionId);
              const detail = questionDetailFromEvents(snapshot.events);
              if (detail) {
                entry = {
                  ...(entry ?? { kind, at: Date.now() }),
                  turn: detail.turn,
                  detail: { ...entry?.detail, questions: detail.questions, callId: detail.callId },
                };
              }
            } catch {
              // Fall through to the detail check below.
            }
          }
          if (!entry) continue;
          if (kind === 'question' && !entry.detail?.callId) continue;
          if (kind === 'approval' && !entry.detail?.eventId) continue;
          this.firePending(sessionId, kind, entry);
          if (sub.dead) return this.subscribeOutput(sub);
        }
      }
      if (sub.requestId && TURN_KINDS.some((kind) => kinds.has(kind))) {
        const snapshot = await this.ctx.sessionQuery.readSession(sessionId);
        const resolved = resolveRequestTurn(snapshot, sub.requestId);
        if (resolved?.turn != null) {
          sub.turnNumber = resolved.turn;
          sub.turnStartAt = resolved.turnStartAt;
          sub.userSeq = resolved.userSeq;
          sub.lastAssistantText = lastAssistantTextInTurn(snapshot, resolved.turn);
          if (sub.includeCurrent) {
            for (const kind of TURN_KINDS) {
              if (!kinds.has(kind)) continue;
              const event = findCorrelatedEvent(snapshot, resolved.turn, kind, resolved.userSeq);
              if (!event) continue;
              if (kind === 'turn_end') this.fire(sub, this.notifyTurnEnd(sub, event));
              else if (kind === 'assistant_message') {
                this.fire(sub, this.notifyAssistant(sub, event, assistantTextFromEvent(event)));
              } else {
                this.fire(sub, this.notifyToolError(sub, event, toolErrorOf(event)));
              }
              if (sub.dead) return this.subscribeOutput(sub);
            }
          }
        }
      }
      if (sub.dead) return this.subscribeOutput(sub);
      sub.state = 'active';
      const buffered = sub.buffer;
      sub.buffer = [];
      buffered.sort((left, right) => left.seq - right.seq);
      for (const event of buffered) {
        if (sub.dead) break;
        this.consumeEvent(sub, event);
      }
    } catch (error) {
      this.remove(sub.id);
      throw new Error(`dsh_session_subscribe: ${errorSummary(error)}`);
    }
    return this.subscribeOutput(sub);
  }

  subscribeOutput(sub) {
    return [
      `Subscribed ${sub.id} to ${sub.sessionId}`,
      `events: ${[...sub.kinds].join(', ')}`,
      ...(sub.requestId ? [`request: ${sub.requestId} (correlated turn)`] : []),
      `expires: ${fmtDuration(sub.timeoutMs)} from now`,
      `max events: ${sub.maxEvents}`,
      ...(sub.reply ? [`reply: ${sub.replyMode} (${sub.replyOnce ? 'once' : 'every match'})`] : []),
      ...(sub.notify === false ? ['notifications: off (only reply failures/expiry are injected)'] : []),
      `delivery: ${sub.wake ? 'wake (a new turn in this session)' : 'inject (next step only; it does not start a turn)'}`,
    ].join('\n');
  }

  list(exec) {
    const callerId = exec.agent?.id;
    if (!callerId) throw new Error('Refused: subscriptions require a calling agent.');
    const ids = this.byAgent.get(callerId);
    if (!ids || ids.size === 0) return 'Active subscriptions (0)';
    const lines = [`Active subscriptions (${ids.size})`];
    for (const id of ids) {
      const sub = this.subs.get(id);
      if (!sub) continue;
      const remaining = Math.max(0, sub.deadline - Date.now());
      lines.push(
        `${sub.id}  ${sub.sessionId}  ${[...sub.kinds].join(',')}${sub.requestId ? `  request=${sub.requestId}` : ''}${sub.reply ? `  reply=${sub.replyMode}${sub.replyOnce ? '/once' : ''}` : ''}${sub.notify === false ? '  notify=off' : ''}  fired=${sub.fired}/${sub.maxEvents}  expires in ${fmtDuration(remaining)}`,
      );
    }
    return lines.join('\n');
  }

  cancel(params, exec) {
    const callerId = exec.agent?.id;
    if (!callerId) throw new Error('Refused: subscriptions require a calling agent.');
    const id = typeof params.subscription_id === 'string' ? params.subscription_id : '';
    const sub = this.subs.get(id);
    if (!sub || sub.agentId !== callerId) {
      throw new Error('Refused: no such subscription for this agent.');
    }
    this.remove(id);
    return `Cancelled ${id}.`;
  }

  archived(sessionId) {
    try {
      const value = this.ctx.workspaceRegistry.archivedSessionIds;
      return Array.isArray(value) && value.includes(sessionId);
    } catch {
      return false;
    }
  }
}
