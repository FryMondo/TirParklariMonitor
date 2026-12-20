import { GrammyError } from 'grammy';
import { Repository } from './database.js';
import { formatError, Logger } from '../src/logger.js';
import { MetricsRecorder } from '../src/metrics.js';

export type Sender = {
  sendMessage: (chat: number, text: string) => Promise<{ message_id: number }>;
  deleteMessage: (chat: number, id: number) => Promise<unknown>;
};

function telegramErrorCode(err: unknown): number | undefined {
  if (err instanceof GrammyError) return err.error_code;
  if (typeof err === 'object' && err !== null && 'error_code' in err) {
    const code = (err as { error_code?: unknown }).error_code;
    if (typeof code === 'number') return code;
  }
  return undefined;
}

export class Notifications {
  private running?: Promise<void>;
  constructor(
    private repo: Repository,
    private sender: Sender,
    private logger: Logger,
    private now: () => number = Date.now,
    private metrics?: MetricsRecorder,
  ) {}

  enqueueExpired(userId: number, text: string): void {
    this.repo.enqueueUser(userId, 'EXPIRED', text, this.now());
  }

  flush(): Promise<void> {
    if (!this.running) this.running = this.drain().finally(() => { this.running = undefined; });
    return this.running;
  }

  private async drain(): Promise<void> {
    if (this.repo.rateLimitedUntil(this.now()) > this.now()) return;
    while (true) {
      const d = this.repo.pending(this.now())[0];
      if (!d) break;
      const trackingTag = d.tracking_id ?? 'none';
      if ((d.tracking_id !== null && !this.repo.get(d.tracking_id, d.user_id)) || !this.repo.claim(d.id)) continue;
      this.logger.user(`user=${d.user_id} tracking=${trackingTag} action=notification_attempt kind=${d.kind}`);
      const old = d.kind === 'CHANGE' && d.slot_key && d.tracking_id !== null ? this.repo.lastMessage(d.tracking_id, d.chat_id, d.slot_key) : undefined;
      let sent: { message_id: number };
      // Deliveries already queued by earlier versions may still contain a visible ID.
      const text = d.text.replace(/(відстеження) #\d+/giu, '$1');
      const started = performance.now();
      this.metrics?.timing('telegram_queue_wait_ms', Math.max(0, this.now() - d.created_at), { kind: d.kind });
      try {
        sent = await this.sender.sendMessage(d.chat_id, text);
      } catch (e) {
        const code = telegramErrorCode(e);
        // Only explicit 429 is safe to retry: other failures may have happened after Telegram accepted a send.
        if (code === 429) {
          const retryAfter = e instanceof GrammyError ? e.parameters.retry_after : undefined;
          const delay = Math.max(1000, (retryAfter ?? 60) * 1000);
          this.repo.failure(d.id, delay, this.now());
          this.repo.holdTelegram(this.now() + delay);
          this.metrics?.count('telegram_deliveries_total', 1, { kind: d.kind, result: 'rate_limited' });
          this.logger.user(`user=${d.user_id} tracking=${trackingTag} action=notification_rate_limited wait_ms=${delay}`, 'warn');
          break;
        }
        if (code === 403) {
          const removed = this.repo.deactivateBlockedUser(d.user_id);
          this.metrics?.count('telegram_deliveries_total', 1, { kind: d.kind, result: 'blocked' });
          this.logger.user(`user=${d.user_id} tracking=${trackingTag} action=user_blocked_bot removed_trackings=${removed.trackings} cleared_deliveries=${removed.deliveries}`, 'warn');
          this.logger.warn('tg_bot', `Telegram 403 Forbidden for user=${d.user_id}: deactivated ${removed.trackings} tracking(s) and cleared ${removed.deliveries} delivery(ies).`);
          continue;
        }
        this.repo.failure(d.id, 0, this.now(), true);
        this.metrics?.count('telegram_deliveries_total', 1, { kind: d.kind, result: 'uncertain' });
        const errText = formatError(e);
        this.logger.user(`user=${d.user_id} tracking=${trackingTag} action=notification_uncertain error=${errText}`, 'warn');
        this.logger.warn('tg_bot', `Uncertain notification delivery status (${d.kind}): ${errText}.`);
        continue;
      } finally {
        this.metrics?.timing('telegram_send_ms', performance.now() - started, { kind: d.kind });
      }
      if (d.tracking_id !== null && !this.repo.get(d.tracking_id, d.user_id)) {
        try {
          await this.sender.deleteMessage(d.chat_id, sent.message_id);
        } catch { /* The tracking was removed while sending. */ }
        continue;
      }
      // Persist the new message before deleting the previous one, so a failed send never loses it.
      const deliveredAt = this.now();
      this.repo.delivered(d, sent.message_id, deliveredAt);
      this.metrics?.count('telegram_deliveries_total', 1, { kind: d.kind, result: 'sent' });
      if (d.kind === 'CHANGE' || d.kind === 'URGENT' || d.kind === 'OPENED') {
        this.metrics?.timing('detection_to_telegram_sent_ms', Math.max(0, deliveredAt - d.created_at), { kind: d.kind });
      }
      this.logger.user(`user=${d.user_id} tracking=${trackingTag} action=notification_sent kind=${d.kind}`);
      if (old && this.now() - old.sent_at < 48 * 3600000) {
        try {
          await this.sender.deleteMessage(d.chat_id, old.message_id);
        } catch (e) {
          this.logger.user(`user=${d.user_id} tracking=${trackingTag} action=delete_message_failed error=${formatError(e)}`, 'warn');
          if (telegramErrorCode(e) === 429) {
            const retryAfter = e instanceof GrammyError ? e.parameters.retry_after : undefined;
            this.repo.holdTelegram(this.now() + Math.max(1000, (retryAfter ?? 60) * 1000));
            break;
          }
        }
      }
    }
  }
}
